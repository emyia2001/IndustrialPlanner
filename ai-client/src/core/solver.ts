/**
 * 求解器包装。
 *
 * 直接复用上游纯函数 computeProductionPlan，不做任何算法改动。
 * 这里只负责三件事：
 * 1. 把规划输入规整成上游要求的形状；
 * 2. 把 ProductionPlanningResult 转成「能解释给人听」的结构（瓶颈、缺料、副产物、设备台数）；
 * 3. 把结果整理成可提交给 EDA 摆位的配置。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import {
  buildProductionPlanningIndex,
  computeProductionPlan,
  resolveProductionPlanningRecipeName,
  type ProductionPlanningIndex,
  type ProductionPlanningItemNode,
  type ProductionPlanningRecipeNode,
  type ProductionPlanningResult,
  type ProductionPlanningSourceConfig,
} from "@/app/shell/production-planning/production-planning-model";
import { buildProductionPlanningLedgerRows } from "@/app/shell/production-planning/production-planning-ledger";
import { lookupText, resolveRegistryDisplayName } from "@/shared/i18n";
import { formatPlannerCycleIssue } from "@/shared/planner-cycle";
import type { RegistryLookup } from "./catalog";

/** 规划目标：物品 + 每分钟产量。 */
export interface PlanTarget {
  readonly itemId: string;
  readonly perMinute: number;
}

/** 外部供应：玩家已有的物料，规划时优先使用而非生产。 */
export interface PlanSupply {
  readonly itemId: string;
  readonly perMinute: number;
  /** 无限供应（如已建成的水泵、虚空产出口）。 */
  readonly isInfinite?: boolean;
}

/**
 * 一次规划请求。
 *
 * 与上游 ProductionPlanningRequest 一一对应，但用普通对象而非 Map，
 * 便于 JSON 传输与 AI 生成。
 */
export interface PlanRequest {
  readonly targets: readonly PlanTarget[];
  readonly supplies?: readonly PlanSupply[];
  /** 物品 ID -> 候选 ID（`recipe:<id>` / `module:...` / `probability:<id>`）。 */
  readonly recipeChoices?: Readonly<Record<string, string>>;
  readonly sourceConfig?: Partial<ProductionPlanningSourceConfig>;
}

export const DEFAULT_SOURCE_CONFIG: ProductionPlanningSourceConfig = {
  waterPolicy: "use-byproduct",
  acidPolicy: "use-byproduct",
  sewagePolicy: "external-supply",
  waterPurifierPolicy: "disabled",
  includeDeviceMinimumConsumption: "fractional",
};

/** 一台设备的产出摘要。 */
export interface DeviceSummary {
  readonly recipeId: string | null;
  readonly recipeName: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly deviceCount: number;
  readonly cyclesPerMinute: number;
  readonly durationSeconds: number;
  readonly inputs: readonly FlowSummary[];
  /** 设备运行消耗（如转化机烧息壤），与工艺输入分开呈现。 */
  readonly deviceMinimumConsumptionInputs: readonly FlowSummary[];
  readonly outputs: readonly FlowSummary[];
}

export interface FlowSummary {
  readonly itemId: string;
  readonly name: string;
  readonly perMinute: number;
}

/** 未被满足的物料：规划里最大的问题。 */
export interface ShortageSummary {
  readonly itemId: string;
  readonly name: string;
  readonly requiredPerMinute: number;
  readonly suppliedPerMinute: number;
  readonly missingPerMinute: number;
  /** 该物料是否连一条候选配方都没有（需要外部供应）。 */
  readonly hasNoRecipe: boolean;
}

/** 副产物积压：需要处理，否则堵塞。 */
export interface SurplusSummary {
  readonly itemId: string;
  readonly name: string;
  readonly perMinute: number;
}

/** 物料循环问题。 */
export interface CycleSummary {
  readonly itemIds: readonly string[];
  readonly names: readonly string[];
  readonly path: readonly string[];
  readonly message: string;
}

/** 面向人类与 AI 的完整规划结论。 */
export interface PlanReport {
  readonly ok: boolean;
  readonly targets: readonly FlowSummary[];
  readonly devices: readonly DeviceSummary[];
  readonly totalDeviceCount: number;
  readonly shortages: readonly ShortageSummary[];
  readonly totalMissingPerMinute: number;
  readonly surpluses: readonly SurplusSummary[];
  readonly cycles: readonly CycleSummary[];
  /**
   * 总耗电（kW）。
   *
   * 上游 planner 完全不计算电力，但这是玩家最常遇到的瓶颈，
   * 因此在这里按「设备台数 × 单台功率」自行汇总。
   */
  readonly powerDemandKw: number;
  /** 直接从上游求解器拿到的原始结果，供高级用法与 EDA 转换使用。 */
  readonly raw: ProductionPlanningResult;
}

export interface SolverContext {
  readonly registry: RegistryContract;
  readonly index: ProductionPlanningIndex;
  readonly lookup: RegistryLookup;
}

/** 用受限注册表建立求解上下文；进度过滤就在这里生效。 */
export function createSolverContext(registry: RegistryContract, lookup: RegistryLookup): SolverContext {
  return {
    registry,
    lookup,
    index: buildProductionPlanningIndex(registry),
  };
}

/**
 * 求解并生成报告。
 *
 * 未知物品会被提前拒绝并给出中文提示，而不是让上游抛英文异常。
 */
export function solvePlan(context: SolverContext, request: PlanRequest): PlanReport {
  const targets = request.targets
    .filter((target) => target.itemId.length > 0 && target.perMinute > 0)
    .map((target, index) => ({
      id: `target-${index}`,
      itemId: target.itemId,
      perMinute: target.perMinute,
    }));

  if (targets.length === 0) {
    throw new PlannerInputError("至少需要一个有效目标（物品 + 每分钟产量）。");
  }

  for (const target of targets) {
    if (!context.lookup.itemById.has(target.itemId)) {
      throw new PlannerInputError(`未知物品：${target.itemId}`);
    }
  }

  const unknownSupply = (request.supplies ?? []).find((supply) => !context.lookup.itemById.has(supply.itemId));
  if (unknownSupply !== undefined) {
    throw new PlannerInputError(`未知外部供应物品：${unknownSupply.itemId}`);
  }

  const supplies = (request.supplies ?? []).map((supply, index) => ({
    id: `supply-${index}`,
    itemId: supply.itemId,
    perMinute: supply.perMinute,
    ...(supply.isInfinite === true ? { isInfinite: true } : {}),
  }));

  const infiniteItemIds = new Set(
    (request.supplies ?? [])
      .filter((supply) => supply.isInfinite === true)
      .map((supply) => supply.itemId),
  );

  // 上游求解器不读取 sewagePolicy：它只把「外部供应」语义留给调用方实现，
  // 即把污水加入无限物料集合。这里必须补齐，否则选择 external-supply 会静默失效。
  const sourceConfig = { ...DEFAULT_SOURCE_CONFIG, ...request.sourceConfig };
  if (sourceConfig.sewagePolicy === "external-supply") {
    infiniteItemIds.add("item_liquid_sewage");
  }

  const result = computeProductionPlan({
    targets,
    supplies,
    infiniteItemIds,
    recipeChoices: new Map(Object.entries(request.recipeChoices ?? {})),
    sourceConfig,
  }, context.index);

  return buildPlanReport(context, result);
}

export function buildPlanReport(context: SolverContext, result: ProductionPlanningResult): PlanReport {
  const nameOf = (itemId: string): string => {
    const item = context.lookup.itemById.get(itemId);
    return item === undefined ? itemId : resolveRegistryDisplayName(item, "zh-CN");
  };
  const machineNameOf = (machineId: string): string => {
    const entity = context.lookup.entityById.get(machineId);
    return entity === undefined ? machineId : resolveRegistryDisplayName(entity, "zh-CN");
  };
  const recipeNameOf = (recipeId: string | null): string => {
    if (recipeId === null) return "";
    const recipe = context.registry.recipeDefinitions.find((entry) => entry.id === recipeId);
    if (recipe === undefined) return recipeId;
    // 只有 101/358 条配方有中文名 key，直接读取会退化成原始 ID。
    // 上游的组合命名（设备名 · 产物名）在缺名时仍可读，因此优先用它。
    return resolveProductionPlanningRecipeName(recipe, context.index, (key) => lookupText("zh-CN", key) ?? key);
  };

  const devices: DeviceSummary[] = result.recipeTotals.map((total) => {
    const recipe = total.recipeId === null
      ? undefined
      : context.registry.recipeDefinitions.find((entry) => entry.id === total.recipeId);
    // 环境转化候选没有实体设备台数（candidateSourceType 为 environment-range）。
    const deviceCount = total.candidateSourceType === "environment-range" ? 0 : total.deviceCount;
    return {
      recipeId: total.recipeId,
      recipeName: total.module?.name ?? recipeNameOf(total.recipeId),
      machineId: recipe?.machineId ?? "",
      machineName: recipe === undefined ? "" : machineNameOf(recipe.machineId),
      deviceCount,
      cyclesPerMinute: total.cyclesPerMinute,
      durationSeconds: total.durationSeconds,
      // total.inputs 已包含设备运行消耗；单独拆出工艺输入与运行消耗，
      // 否则界面会把同一份物料展示两遍，让玩家误以为消耗翻倍。
      inputs: total.inputs.map((port) => ({
        itemId: port.itemId,
        name: nameOf(port.itemId),
        perMinute: roundTo(port.perMinute, 3),
      })),
      deviceMinimumConsumptionInputs: total.deviceMinimumConsumptionInputs.map((port) => ({
        itemId: port.itemId,
        name: nameOf(port.itemId),
        perMinute: roundTo(port.perMinute, 3),
      })),
      outputs: total.outputs.map((port) => ({
        itemId: port.itemId,
        name: nameOf(port.itemId),
        perMinute: roundTo(port.perMinute, 3),
      })),
    };
  });

  const shortages: ShortageSummary[] = result.itemTotals
    .filter((total) => total.unresolvedPerMinute > EPSILON)
    .map((total) => ({
      itemId: total.itemId,
      name: nameOf(total.itemId),
      requiredPerMinute: roundTo(total.demandPerMinute, 3),
      suppliedPerMinute: roundTo(total.suppliedPerMinute, 3),
      missingPerMinute: roundTo(total.unresolvedPerMinute, 3),
      hasNoRecipe: (context.index.candidatesByOutputItem.get(total.itemId) ?? []).length === 0,
    }))
    .sort((left, right) => right.missingPerMinute - left.missingPerMinute);

  const surpluses: SurplusSummary[] = result.overflowItems.map((port) => ({
    itemId: port.itemId,
    name: nameOf(port.itemId),
    perMinute: roundTo(port.perMinute, 3),
  }));

  const cycles: CycleSummary[] = result.cycleIssues.map((issue) => ({
    itemIds: [...issue.itemIds],
    names: issue.itemIds.map(nameOf),
    path: [...issue.path],
    message: formatPlannerCycleIssue(issue, nameOf),
  }));

  const totalDeviceCount = devices.reduce((sum, device) => sum + device.deviceCount, 0);

  // 电力按设备功率累加；小数台数按比例折算，与设备台数的语义保持一致。
  const powerDemandKw = roundTo(devices.reduce((sum, device) => {
    const entity = context.lookup.entityById.get(device.machineId);
    if (entity === undefined || entity.requiresPower !== true) return sum;
    return sum + entity.powerDemand * device.deviceCount;
  }, 0), 2);

  return {
    ok: shortages.length === 0 && cycles.length === 0,
    targets: result.roots.map((root) => ({
      itemId: root.itemId,
      name: nameOf(root.itemId),
      perMinute: roundTo(Math.max(0, root.demandPerMinute - root.unresolvedPerMinute), 3),
    })),
    devices,
    totalDeviceCount: roundTo(totalDeviceCount, 3),
    shortages,
    totalMissingPerMinute: roundTo(
      shortages.reduce((sum, shortage) => sum + shortage.missingPerMinute, 0),
      3,
    ),
    surpluses,
    cycles,
    powerDemandKw,
    raw: result,
  };
}

/** 递归列出产线树，供界面展示或 AI 分析层级关系。 */
export function flattenPlanTree(result: ProductionPlanningResult): PlanTreeNode[] {
  const rows: PlanTreeNode[] = [];
  const visitItem = (node: ProductionPlanningItemNode, depth: number) => {
    rows.push({
      depth,
      kind: "item",
      itemId: node.itemId,
      demandPerMinute: roundTo(node.demandPerMinute, 3),
      unresolvedPerMinute: roundTo(node.unresolvedPerMinute, 3),
      recipeId: node.recipeNode?.recipeId ?? null,
    });
    if (node.recipeNode !== null) visitRecipe(node.recipeNode, depth + 1);
  };
  const visitRecipe = (node: ProductionPlanningRecipeNode, depth: number) => {
    rows.push({
      depth,
      kind: "recipe",
      itemId: node.targetItemId,
      demandPerMinute: null,
      unresolvedPerMinute: null,
      recipeId: node.recipeId,
    });
    for (const input of node.inputItems) visitItem(input, depth + 1);
    for (const input of node.deviceMinimumConsumptionItems) visitItem(input, depth + 1);
  };
  for (const root of result.roots) visitItem(root, 0);
  return rows;
}

export interface PlanTreeNode {
  readonly depth: number;
  readonly kind: "item" | "recipe";
  readonly itemId: string;
  readonly demandPerMinute: number | null;
  readonly unresolvedPerMinute: number | null;
  readonly recipeId: string | null;
}

/** 设备清单汇总，按设备名合并同名设备。 */
export function aggregateDevicesByMachine(report: PlanReport): { machineName: string; deviceCount: number }[] {
  const totals = new Map<string, number>();
  for (const device of report.devices) {
    if (device.deviceCount <= 0) continue;
    const key = device.machineName || "（模块）";
    totals.set(key, (totals.get(key) ?? 0) + device.deviceCount);
  }
  return [...totals]
    .map(([machineName, deviceCount]) => ({ machineName, deviceCount: roundTo(deviceCount, 2) }))
    .sort((left, right) => right.deviceCount - left.deviceCount);
}

/** 账本行：按配方汇总的输入输出，比树更适合做「瓶颈」判断。 */
export function buildLedger(report: PlanReport, context: SolverContext) {
  const nameOf = (itemId: string): string => {
    const item = context.lookup.itemById.get(itemId);
    return item === undefined ? itemId : resolveRegistryDisplayName(item, "zh-CN");
  };
  return buildProductionPlanningLedgerRows(report.raw).map((row) => ({
    recipeId: row.recipeId,
    targetItemId: row.targetItemId,
    targetName: nameOf(row.targetItemId),
    inputItemIds: [...row.inputItemIds],
    outputItemIds: [...row.outputItemIds],
    isByproduct: row.isByproduct,
  }));
}

/** 输入非法时抛出，便于 HTTP 层返回 400 而不是 500。 */
export class PlannerInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerInputError";
  }
}

const EPSILON = 1e-4;

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
