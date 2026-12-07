/**
 * AI 可调用的工具集合。
 *
 * 设计原则：AI 不直接写 JSON 全量交给求解器，而是像人一样逐步操作——
 * 先查物品、再看候选配方、然后设目标、最后求解看结果。
 * 这样每一步都能被校验和纠正，比一次性生成大 JSON 稳定得多。
 */
import { z } from "zod";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import type { ToolSchema } from "./provider";
import type { CatalogCandidate, CatalogItem, CatalogSummary } from "../core/catalog";
import { getItemCandidates, searchItems, summarizeCatalog } from "../core/catalog";
import type { PlanReport, PlanRequest, SolverContext } from "../core/solver";
import { aggregateDevicesByMachine, solvePlan } from "../core/solver";
import { PROGRESS_ENTITY_GROUP_LABEL, PROGRESS_VERSION_LABEL, type ProgressProfile } from "../progress/model";

/** 一次会话内累积的规划草稿。 */
export interface PlanningDraft {
  targets: { itemId: string; perMinute: number }[];
  supplies: { itemId: string; perMinute: number; isInfinite?: boolean }[];
  recipeChoices: Record<string, string>;
}

export function createEmptyDraft(): PlanningDraft {
  return { targets: [], supplies: [], recipeChoices: {} };
}

export interface ToolRuntime {
  readonly context: SolverContext;
  readonly draft: PlanningDraft;
  readonly profile: ProgressProfile;
  /** 最近一次求解结果，供 explain 工具读取。 */
  lastReport: PlanReport | null;
}

export interface ToolOutcome {
  /** 回给模型的文本。 */
  readonly text: string;
  /** 需要推给界面的结构化事件（可选）。 */
  readonly event?: ToolUiEvent;
}

export type ToolUiEvent =
  | { readonly type: "report"; readonly report: SerializedReport }
  | { readonly type: "draft"; readonly draft: PlanningDraft };

export interface ToolDefinition {
  readonly schema: ToolSchema;
  readonly run: (runtime: ToolRuntime, rawArguments: string) => ToolOutcome;
}

/** 报告序列化：去掉 raw 树，只留可读字段，避免模型被巨量节点淹没。 */
export interface SerializedReport {
  readonly ok: boolean;
  readonly targets: { itemId: string; name: string; perMinute: number }[];
  readonly devices: {
    recipeName: string;
    machineName: string;
    deviceCount: number;
    inputs: { name: string; perMinute: number }[];
    deviceMinimumConsumptionInputs: { name: string; perMinute: number }[];
    outputs: { name: string; perMinute: number }[];
  }[];
  readonly machineTotals: { machineName: string; deviceCount: number }[];
  readonly totalDeviceCount: number;
  readonly powerDemandKw: number;
  readonly shortages: {
    itemId: string;
    name: string;
    requiredPerMinute: number;
    suppliedPerMinute: number;
    missingPerMinute: number;
    hasNoRecipe: boolean;
  }[];
  readonly surpluses: { itemId: string; name: string; perMinute: number }[];
  readonly cycles: { names: string[]; message: string }[];
}

export function serializeReport(report: PlanReport): SerializedReport {
  return {
    ok: report.ok,
    targets: report.targets.map((target) => ({ ...target })),
    devices: report.devices.map((device) => ({
      recipeName: device.recipeName,
      machineName: device.machineName,
      deviceCount: device.deviceCount,
      inputs: device.inputs.map((port) => ({ name: port.name, perMinute: port.perMinute })),
      deviceMinimumConsumptionInputs: device.deviceMinimumConsumptionInputs.map((port) => ({
        name: port.name,
        perMinute: port.perMinute,
      })),
      outputs: device.outputs.map((port) => ({ name: port.name, perMinute: port.perMinute })),
    })),
    machineTotals: aggregateDevicesByMachine(report),
    totalDeviceCount: report.totalDeviceCount,
    powerDemandKw: report.powerDemandKw,
    shortages: report.shortages.map((shortage) => ({ ...shortage })),
    surpluses: report.surpluses.map((surplus) => ({ ...surplus })),
    cycles: report.cycles.map((cycle) => ({ names: [...cycle.names], message: cycle.message })),
  };
}

const targetsSchema = z.array(
  z.object({
    itemId: z.string().min(1),
    perMinute: z.number().positive().max(1_000_000),
  }),
).min(1).max(8);

const suppliesSchema = z.array(
  z.object({
    itemId: z.string().min(1),
    perMinute: z.number().nonnegative().max(1_000_000),
    isInfinite: z.boolean().optional(),
  }),
).max(12);

/**
 * 工具定义。
 *
 * 所有参数都用 zod 校验；失败时把错误原文回给模型让它自己纠正，
 * 这比在服务端静默兜底更容易收敛到正确结果。
 */
export function createToolDefinitions(): ToolDefinition[] {
  return [
    {
      schema: {
        name: "search_items",
        description: "按中文名或物品 ID 搜索可规划的物品，返回物品 ID、中文名、是否可生产、默认产量。规划前必须先用它确认 itemId。",
        parameters: {
          type: "object",
          properties: {
            query: { type: "string", description: "中文名或物品 ID 的片段，例如「灼铜块」「copper」" },
          },
          required: ["query"],
        },
      },
      run: (runtime, raw) => {
        const { query } = z.object({ query: z.string().min(1) }).parse(JSON.parse(raw));
        const items: CatalogItem[] = searchItems(query, runtime.context.registry, runtime.context.index);
        if (items.length === 0) {
          return { text: `没有找到与「${query}」匹配的物品。可以换个词再试，或确认该物品是否在当前进度下可用。` };
        }
        return {
          text: items
            .map((item) => {
              const flags = [
                item.isProducible ? "可生产" : "不可生产",
                item.isRawResource ? "一级原料" : "",
                item.defaultPerMinute === null ? "" : `默认约 ${item.defaultPerMinute}/min`,
              ].filter(Boolean).join("，");
              return `- ${item.name}（${item.itemId}）：${flags}`;
            })
            .join("\n"),
        };
      },
    },
    {
      schema: {
        name: "list_item_recipes",
        description: "列出某个物品的全部生产候选配方（含设备、耗时、输入、输出）。需要比较不同生产路线时使用。",
        parameters: {
          type: "object",
          properties: {
            itemId: { type: "string", description: "物品 ID" },
          },
          required: ["itemId"],
        },
      },
      run: (runtime, raw) => {
        const { itemId } = z.object({ itemId: z.string().min(1) }).parse(JSON.parse(raw));
        const candidates: CatalogCandidate[] = getItemCandidates(
          itemId,
          runtime.context.registry,
          runtime.context.index,
          runtime.context.lookup,
        );
        if (candidates.length === 0) {
          const item = runtime.context.lookup.itemById.get(itemId);
          return {
            text: item === undefined
              ? `未知物品：${itemId}`
              : `${resolveRegistryDisplayName(item, "zh-CN")}（${itemId}）在当前进度下没有任何生产配方，只能作为外部供应或一级原料。`,
          };
        }
        return {
          text: candidates
            .map((candidate) => {
              const inputs = candidate.inputs.length === 0
                ? "无输入"
                : candidate.inputs.map((port) => `${port.name} ${port.perMinute}/min`).join("、");
              const outputs = candidate.outputs.map((port) => `${port.name} ${port.perMinute}/min`).join("、");
              return `- ${candidate.recipeName}（设备：${candidate.machineName || "模块"}，${candidate.durationSeconds} 秒/次）\n  输入：${inputs}\n  输出：${outputs}\n  candidateId：${candidate.candidateId}`;
            })
            .join("\n"),
        };
      },
    },
    {
      schema: {
        name: "set_targets",
        description: "设置规划目标（要产出的物品与每分钟产量）。会覆盖之前的全部目标。",
        parameters: {
          type: "object",
          properties: {
            targets: {
              type: "array",
              description: "目标列表",
              items: {
                type: "object",
                properties: {
                  itemId: { type: "string" },
                  perMinute: { type: "number", description: "每分钟产量" },
                },
                required: ["itemId", "perMinute"],
              },
            },
          },
          required: ["targets"],
        },
      },
      run: (runtime, raw) => {
        const { targets } = z.object({ targets: targetsSchema }).parse(JSON.parse(raw));
        for (const target of targets) {
          if (!runtime.context.lookup.itemById.has(target.itemId)) {
            return { text: `未知物品：${target.itemId}。请先用 search_items 确认。` };
          }
        }
        runtime.draft.targets = targets.map((target) => ({ ...target }));
        return {
          text: `已设置 ${targets.length} 个目标：${targets.map((target) => `${nameOf(runtime, target.itemId)} ${target.perMinute}/min`).join("、")}`,
          event: { type: "draft", draft: cloneDraft(runtime.draft) },
        };
      },
    },
    {
      schema: {
        name: "set_supplies",
        description: "设置外部供应（玩家已有、不需要自己生产的物料）。会覆盖之前的全部供应设置。",
        parameters: {
          type: "object",
          properties: {
            supplies: {
              type: "array",
              description: "供应列表；isInfinite 表示无限供应（已建成的水泵、虚空出口等）",
              items: {
                type: "object",
                properties: {
                  itemId: { type: "string" },
                  perMinute: { type: "number" },
                  isInfinite: { type: "boolean" },
                },
                required: ["itemId", "perMinute"],
              },
            },
          },
          required: ["supplies"],
        },
      },
      run: (runtime, raw) => {
        const { supplies } = z.object({ supplies: suppliesSchema }).parse(JSON.parse(raw));
        for (const supply of supplies) {
          if (!runtime.context.lookup.itemById.has(supply.itemId)) {
            return { text: `未知物品：${supply.itemId}。请先用 search_items 确认。` };
          }
        }
        runtime.draft.supplies = supplies.map((supply) => ({ ...supply }));
        const summary = supplies.length === 0
          ? "已清空外部供应。"
          : `已设置外部供应：${supplies.map((supply) => `${nameOf(runtime, supply.itemId)} ${supply.perMinute}/min${supply.isInfinite ? "（无限）" : ""}`).join("、")}`;
        return { text: summary, event: { type: "draft", draft: cloneDraft(runtime.draft) } };
      },
    },
    {
      schema: {
        name: "set_recipe_choice",
        description: "为某个物品指定生产配方（覆盖默认选择）。用 list_item_recipes 拿到 candidateId 后调用。",
        parameters: {
          type: "object",
          properties: {
            itemId: { type: "string", description: "要指定配方的物品种类" },
            candidateId: { type: "string", description: "候选 ID，形如 recipe:xxx / probability:xxx" },
          },
          required: ["itemId", "candidateId"],
        },
      },
      run: (runtime, raw) => {
        const { itemId, candidateId } = z.object({
          itemId: z.string().min(1),
          candidateId: z.string().min(1),
        }).parse(JSON.parse(raw));
        const candidates = runtime.context.index.candidatesByOutputItem.get(itemId) ?? [];
        if (!candidates.some((candidate) => candidate.id === candidateId)) {
          return {
            text: `候选 ${candidateId} 不能生产 ${itemId}。可选：${candidates.map((candidate) => candidate.id).join("、") || "无"}。`,
          };
        }
        runtime.draft.recipeChoices[itemId] = candidateId;
        return {
          text: `已指定 ${nameOf(runtime, itemId)} 使用配方 ${candidateId}。`,
          event: { type: "draft", draft: cloneDraft(runtime.draft) },
        };
      },
    },
    {
      schema: {
        name: "clear_recipe_choice",
        description: "恢复某个物品的默认配方选择。",
        parameters: {
          type: "object",
          properties: { itemId: { type: "string" } },
          required: ["itemId"],
        },
      },
      run: (runtime, raw) => {
        const { itemId } = z.object({ itemId: z.string().min(1) }).parse(JSON.parse(raw));
        const existed = itemId in runtime.draft.recipeChoices;
        delete runtime.draft.recipeChoices[itemId];
        return {
          text: existed ? `已恢复 ${nameOf(runtime, itemId)} 的默认配方。` : `${nameOf(runtime, itemId)} 本来就用默认配方。`,
          event: { type: "draft", draft: cloneDraft(runtime.draft) },
        };
      },
    },
    {
      schema: {
        name: "solve_plan",
        description: "按当前目标、供应与配方选择求解完整产线，返回设备台数、缺料与副产物。这是核心工具，改完参数后必须调用它看结果。",
        parameters: { type: "object", properties: {} },
      },
      run: (runtime) => {
        if (runtime.draft.targets.length === 0) {
          return { text: "还没有设置任何目标。请先用 set_targets 指定要产出的物品。" };
        }
        const request: PlanRequest = {
          targets: runtime.draft.targets,
          supplies: runtime.draft.supplies,
          recipeChoices: runtime.draft.recipeChoices,
        };
        const report = solvePlan(runtime.context, request);
        runtime.lastReport = report;
        const serialized = serializeReport(report);
        return {
          text: JSON.stringify(serialized, null, 2),
          event: { type: "report", report: serialized },
        };
      },
    },
    {
      schema: {
        name: "get_progress_summary",
        description: "查看当前发展进度：已解锁版本、已解锁设备分组，以及由此被排除的内容规模。",
        parameters: { type: "object", properties: {} },
      },
      run: (runtime) => {
        const summary: CatalogSummary = summarizeCatalog(runtime.context.registry, runtime.context.index);
        return {
          text: [
            `版本：${PROGRESS_VERSION_LABEL[runtime.profile.version]}`,
            `已解锁设备分组：${runtime.profile.entityGroups.map((group) => PROGRESS_ENTITY_GROUP_LABEL[group]).join("、") || "无"}`,
            `当前可见：${summary.producibleItemCount} 种可生产物品，${summary.recipeCount} 条配方，${summary.entityCount} 台设备`,
            runtime.profile.includeActivityContent ? "已包含限时活动内容" : "未包含限时活动内容",
          ].join("\n"),
        };
      },
    },
    {
      schema: {
        name: "analyze_bottlenecks",
        description: "对最近一次求解结果做瓶颈分析：设备台数分布、缺料根因、副产物压力与耗电。需要先调用 solve_plan。",
        parameters: { type: "object", properties: {} },
      },
      run: (runtime) => {
        const report = runtime.lastReport;
        if (report === null) {
          return { text: "还没有求解结果。请先调用 solve_plan。" };
        }
        const lines: string[] = [];
        lines.push(report.ok ? "结论：当前方案可以满足全部目标。" : "结论：当前方案无法满足全部目标。");

        const machineTotals = aggregateDevicesByMachine(report);
        if (machineTotals.length > 0) {
          lines.push(`设备：共 ${report.totalDeviceCount} 台，耗电约 ${report.powerDemandKw} kW。`);
          for (const row of machineTotals.slice(0, 8)) {
            lines.push(`- ${row.machineName}：${row.deviceCount} 台`);
          }
        }

        if (report.shortages.length > 0) {
          lines.push("缺料：");
          for (const row of report.shortages.slice(0, 8)) {
            lines.push(
              `- ${row.name}：缺 ${row.missingPerMinute}/min（需求 ${row.requiredPerMinute}，已有 ${row.suppliedPerMinute}）`
              + (row.hasNoRecipe ? "；当前进度下没有生产配方，只能外部供应" : "；上游产能不足"),
            );
          }
        }

        if (report.surpluses.length > 0) {
          lines.push("副产物积压：");
          for (const row of report.surpluses.slice(0, 8)) {
            lines.push(`- ${row.name}：${row.perMinute}/min，需要有仓库或销毁途径`);
          }
        }

        if (report.cycles.length > 0) {
          lines.push("物料循环问题：");
          for (const cycle of report.cycles.slice(0, 4)) {
            lines.push(`- ${cycle.message}`);
          }
        }

        return { text: lines.join("\n") };
      },
    },
  ];
}

function nameOf(runtime: ToolRuntime, itemId: string): string {
  const item = runtime.context.lookup.itemById.get(itemId);
  return item === undefined ? itemId : resolveRegistryDisplayName(item, "zh-CN");
}

function cloneDraft(draft: PlanningDraft): PlanningDraft {
  return {
    targets: draft.targets.map((target) => ({ ...target })),
    supplies: draft.supplies.map((supply) => ({ ...supply })),
    recipeChoices: { ...draft.recipeChoices },
  };
}
