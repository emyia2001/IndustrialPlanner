/**
 * 解释层（方向 4）。
 *
 * 输入是已经算好的结构化事实，输出是一段人能直接读懂的中文结论。
 * 事实永远由算法产生；模型只负责组织语言，不允许新增数字。
 *
 * 没有 API Key 时使用模板生成，信息量与结构一致，只是措辞固定。
 */
import type { ProviderConfig } from "./provider";
import { chatCompletion } from "./provider";
import type { GoalSpec } from "./spec";
import { OBJECTIVE_PRESETS, type MetricDelta, type PlanMetrics } from "../core/objectives";
import type { RouteChange } from "../core/route-optimizer";
import type { EdaDecision } from "../core/eda-orchestrator";

export interface ExplainFacts {
  readonly spec: GoalSpec;
  readonly baseline: PlanMetrics;
  readonly optimized: PlanMetrics;
  readonly delta: MetricDelta;
  readonly changes: readonly RouteChange[];
  readonly feasible: boolean;
  readonly issues: {
    readonly shortages: readonly { readonly name: string; readonly missingPerMinute: number; readonly hasNoRecipe: boolean }[];
    readonly surpluses: readonly { readonly name: string; readonly perMinute: number }[];
    readonly cycles: readonly string[];
  };
  readonly eda: EdaDecision | null;
  readonly blueprint: {
    readonly ok: boolean;
    readonly area: number | null;
    readonly attempts: number;
    readonly elapsedMs: number;
    readonly seedReused: boolean;
    readonly retryReason: string | null;
    readonly message: string;
  } | null;
}

export interface ExplainInput {
  readonly facts: ExplainFacts;
  readonly provider?: ProviderConfig | null;
  /** 物品展示名，用于把 itemId 还原成中文。 */
  readonly nameOf: (itemId: string) => string;
}

export async function explainPlan(input: ExplainInput): Promise<string> {
  const template = renderTemplate(input.facts, input.nameOf);
  if (input.provider == null) return template;

  try {
    const response = await chatCompletion(input.provider, {
      messages: [
        {
          role: "system",
          content: [
            "你是《明日方舟：终末地》集成工业的规划顾问。",
            "下面给你一份已经算好的规划事实（JSON）。请用简体中文解释给玩家。",
            "硬性要求：",
            "1. 只能使用事实里出现的数字，不得自己推算或编造。",
            "2. 先给结论，再给关键数据，最后给一条可执行建议。",
            "3. 控制在 6 句话以内，不要输出 JSON 或代码块。",
            "4. 如果 feasible 为 false，要明确说明缺什么。",
          ].join("\n"),
        },
        {
          role: "user",
          content: JSON.stringify(serializeFacts(input.facts, input.nameOf)),
        },
      ],
    });
    const text = (response.content ?? "").trim();
    // 模型返回空或明显异常时保留模板，避免给用户一片空白。
    return text.length >= 10 ? text : template;
  } catch {
    return template;
  }
}

function serializeFacts(facts: ExplainFacts, nameOf: (itemId: string) => string) {
  return {
    targets: facts.spec.targets.map((target) => ({
      item: nameOf(target.itemId),
      perMinute: target.perMinute,
    })),
    objective: OBJECTIVE_PRESETS[facts.spec.objective].label,
    supplies: facts.spec.supplies.map((supply) => ({
      item: nameOf(supply.itemId),
      perMinute: supply.perMinute,
      infinite: supply.isInfinite,
    })),
    baseline: facts.baseline,
    optimized: facts.optimized,
    changePercent: facts.delta,
    changes: facts.changes.slice(0, 6).map((change) => ({
      item: change.itemName,
      from: change.fromRecipeName,
      to: change.toRecipeName,
      isolatedPowerSavingKw: change.isolatedPowerSavingKw,
    })),
    feasible: facts.feasible,
    issues: facts.issues,
    layout: facts.blueprint === null ? null : {
      ok: facts.blueprint.ok,
      area: facts.blueprint.area,
      attempts: facts.blueprint.attempts,
      elapsedSeconds: Math.round(facts.blueprint.elapsedMs / 100) / 10,
      seedReused: facts.blueprint.seedReused,
    },
  };
}

/** 模板版本：不依赖模型，信息完整。 */
export function renderTemplate(facts: ExplainFacts, nameOf: (itemId: string) => string): string {
  const lines: string[] = [];
  const preset = OBJECTIVE_PRESETS[facts.spec.objective];

  const targetText = facts.spec.targets
    .map((target) => `${nameOf(target.itemId)} ${target.perMinute}/min`)
    .join("、");
  lines.push(`目标：${targetText}（${preset.label}）。`);

  const b = facts.baseline;
  const o = facts.optimized;
  lines.push(
    `默认路线整链 ${fmt(b.powerKw)} kW、${fmt(b.deviceCount)} 台设备、占地 ${fmt(b.footprint)} 格；`
    + `按${preset.label}优化后为 ${fmt(o.powerKw)} kW、${fmt(o.deviceCount)} 台、占地 ${fmt(o.footprint)} 格。`,
  );

  const changes: string[] = [];
  if (Math.abs(facts.delta.powerPct) >= 1) changes.push(`功率 ${signed(facts.delta.powerPct)}%`);
  if (Math.abs(facts.delta.devicePct) >= 1) changes.push(`台数 ${signed(facts.delta.devicePct)}%`);
  if (Math.abs(facts.delta.footprintPct) >= 1) changes.push(`占地 ${signed(facts.delta.footprintPct)}%`);
  if (changes.length > 0) lines.push(`相对默认：${changes.join("，")}。`);

  if (facts.changes.length > 0) {
    const top = facts.changes
      .filter((change) => change.isolatedPowerSavingKw > 0.5)
      .slice(0, 3)
      .map((change) => `${change.itemName} 改用「${change.toRecipeName}」（单独省 ${fmt(change.isolatedPowerSavingKw)} kW）`);
    if (top.length > 0) lines.push(`关键改动：${top.join("；")}。`);
  } else {
    lines.push("默认路线已经是当前目标下的较优选择，没有找到更省的替代配方。");
  }

  if (!facts.feasible) {
    const shortages = facts.issues.shortages.slice(0, 4)
      .map((shortage) => `${shortage.name} 缺 ${fmt(shortage.missingPerMinute)}/min${shortage.hasNoRecipe ? "（无配方）" : ""}`);
    lines.push(`注意：当前进度下方案不可行，${shortages.join("；") || "存在缺料"}。`);
  }

  if (facts.issues.surpluses.length > 0) {
    const surplusText = facts.issues.surpluses
      .slice(0, 3)
      .map((surplus) => `${surplus.name} ${fmt(surplus.perMinute)}/min`)
      .join("、");
    lines.push(`副产物：${surplusText}，需要仓库存放或销毁途径。`);
  }

  if (facts.issues.cycles.length > 0) {
    lines.push(`存在物料循环问题：${facts.issues.cycles.slice(0, 2).join("；")}。`);
  }

  if (facts.blueprint !== null) {
    if (facts.blueprint.ok) {
      const seed = facts.blueprint.seedReused ? "，复用了历史搜索种子" : "";
      lines.push(
        `布局已排出：面积 ${facts.blueprint.area ?? "?"} 格，尝试 ${facts.blueprint.attempts} 次，`
        + `用时 ${(facts.blueprint.elapsedMs / 1000).toFixed(1)} 秒${seed}。`,
      );
    } else if (facts.blueprint.retryReason !== null) {
      lines.push(`布局未通过验收，已自动调整后重试：${facts.blueprint.retryReason}。`);
    } else {
      lines.push(`布局未通过验收：${facts.blueprint.message}`);
    }
  }

  if (facts.eda !== null && facts.eda.rationale.length > 0 && (facts.blueprint === null || !facts.blueprint.ok)) {
    lines.push(`排布参数：${facts.eda.rationale.join("；")}。`);
  }

  return lines.join("\n");
}

function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

function signed(value: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(1)}`;
}
