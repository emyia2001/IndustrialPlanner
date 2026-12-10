/**
 * 规划目标函数。
 *
 * 上游求解器按固定优先级选配方，不做成本优化。这里定义一套可量化的目标，
 * 供路线优化器在多条生产路线之间比较取舍。
 *
 * 所有指标都从上游求解结果派生，不引入新的数据源。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import type { ProductionPlanningIndex } from "@/app/shell/production-planning/production-planning-model";

/** 一次规划的量化指标。 */
export interface PlanMetrics {
  /** 整链耗电（kW）。 */
  readonly powerKw: number;
  /** 设备总台数（含小数）。 */
  readonly deviceCount: number;
  /** 设备总占地（格）。 */
  readonly footprint: number;
  /** 未被满足的物料总量（每分钟）。 */
  readonly unresolvedPerMinute: number;
  /** 非法物料循环数量。 */
  readonly cycleCount: number;
  /** 副产物积压总量（每分钟）。 */
  readonly byproductPerMinute: number;
  /** 外部一级原料的总消耗（每分钟）。 */
  readonly externalPerMinute: number;
}

export type ObjectivePresetId = "balanced" | "power" | "footprint" | "devices" | "materials";

export interface ObjectiveWeights {
  readonly power: number;
  readonly devices: number;
  readonly footprint: number;
  readonly byproduct: number;
  readonly external: number;
}

export interface ObjectivePreset {
  readonly id: ObjectivePresetId;
  readonly label: string;
  readonly description: string;
  readonly weights: ObjectiveWeights;
}

/**
 * 预设目标。
 *
 * 权重只用于比较相对改善，不追求单位统一；评估时会按基线归一化。
 * balanced 让玩家在耗电、设备、占地之间取得可用平衡，而不是极端偏向某一项。
 */
export const OBJECTIVE_PRESETS: Record<ObjectivePresetId, ObjectivePreset> = {
  balanced: {
    id: "balanced",
    label: "综合平衡",
    description: "耗电、设备台数与占地按比例取舍",
    weights: { power: 1, devices: 0.8, footprint: 0.6, byproduct: 0.4, external: 0.4 },
  },
  power: {
    id: "power",
    label: "省电优先",
    description: "尽量降低整链耗电，允许设备变多",
    weights: { power: 5, devices: 0.2, footprint: 0.2, byproduct: 0.3, external: 0.5 },
  },
  footprint: {
    id: "footprint",
    label: "省地优先",
    description: "尽量压缩占地，适合基地空间紧张",
    weights: { power: 0.5, devices: 0.4, footprint: 5, byproduct: 0.3, external: 0.3 },
  },
  devices: {
    id: "devices",
    label: "少设备优先",
    description: "减少设备总数，降低建造与布线负担",
    weights: { power: 0.6, devices: 5, footprint: 0.6, byproduct: 0.3, external: 0.3 },
  },
  materials: {
    id: "materials",
    label: "省原料优先",
    description: "减少外部一级原料消耗，适合原料紧张",
    weights: { power: 0.6, devices: 0.4, footprint: 0.3, byproduct: 0.4, external: 5 },
  },
};

export function resolveObjective(preset: ObjectivePresetId | undefined): ObjectivePreset {
  return OBJECTIVE_PRESETS[preset ?? "balanced"] ?? OBJECTIVE_PRESETS.balanced;
}

/**
 * 从求解结果提取指标。
 *
 * deviceCount 对区域环境转化候选不存在（它没有实体台数），按 0 计。
 */
export function measurePlan(
  result: {
    readonly recipeTotals: readonly {
      readonly recipeId: string | null;
      readonly candidateSourceType: string;
      readonly deviceCount?: number;
      readonly outputs: readonly { readonly itemId: string; readonly perMinute: number }[];
    }[];
    readonly itemTotals: readonly {
      readonly itemId: string;
      readonly demandPerMinute: number;
      readonly unresolvedPerMinute: number;
    }[];
    readonly overflowItems: readonly { readonly perMinute: number }[];
    readonly cycleIssues: readonly unknown[];
    readonly unresolvedPerMinute: number;
  },
  registry: RegistryContract,
  index: ProductionPlanningIndex,
): PlanMetrics {
  const entityById = new Map(registry.entityDefinitions.map((entity) => [entity.id, entity]));
  const recipeById = new Map(registry.recipeDefinitions.map((recipe) => [recipe.id, recipe]));

  let powerKw = 0;
  let deviceCount = 0;
  let footprint = 0;

  for (const total of result.recipeTotals) {
    if (total.candidateSourceType === "environment-range") continue;
    const count = total.deviceCount ?? 0;
    deviceCount += count;
    if (total.recipeId === null) continue;
    const recipe = recipeById.get(total.recipeId);
    if (recipe === undefined) continue;
    const entity = entityById.get(recipe.machineId);
    if (entity === undefined) continue;
    powerKw += (entity.powerDemand ?? 0) * count;
    footprint += entity.footprint.width * entity.footprint.height * count;
  }

  let externalPerMinute = 0;
  for (const total of result.itemTotals) {
    if (!index.rawResourceItemIds.has(total.itemId)) continue;
    if (total.demandPerMinute <= 0) continue;
    externalPerMinute += total.demandPerMinute;
  }

  return {
    powerKw: round(powerKw, 2),
    deviceCount: round(deviceCount, 3),
    footprint: round(footprint, 2),
    unresolvedPerMinute: round(result.unresolvedPerMinute, 3),
    cycleCount: result.cycleIssues.length,
    byproductPerMinute: round(
      result.overflowItems.reduce((sum, port) => sum + port.perMinute, 0),
      3,
    ),
    externalPerMinute: round(externalPerMinute, 3),
  };
}

/**
 * 打分。
 *
 * 以基线指标做归一化，让不同量纲的指标可加；同时让「改进了多少百分比」
 * 直接对应分数变化，便于向用户解释。
 *
 * 不可行方案（缺料或循环）直接给一个远高于任何可行方案的惩罚分。
 */
export function scoreMetrics(
  metrics: PlanMetrics,
  baseline: PlanMetrics,
  preset: ObjectivePreset,
): number {
  if (metrics.unresolvedPerMinute > 0.01 || metrics.cycleCount > 0) {
    return 1e6 + metrics.unresolvedPerMinute * 1000 + metrics.cycleCount * 100;
  }
  const ratio = (value: number, base: number): number => (base <= 1e-9 ? 0 : value / base);
  const weights = preset.weights;
  return (
    weights.power * ratio(metrics.powerKw, baseline.powerKw)
    + weights.devices * ratio(metrics.deviceCount, baseline.deviceCount)
    + weights.footprint * ratio(metrics.footprint, baseline.footprint)
    + weights.byproduct * ratio(metrics.byproductPerMinute, baseline.byproductPerMinute)
    + weights.external * ratio(metrics.externalPerMinute, baseline.externalPerMinute)
  );
}

/** 可行方案：无缺料、无非法循环。 */
export function isFeasible(metrics: PlanMetrics): boolean {
  return metrics.unresolvedPerMinute <= 0.01 && metrics.cycleCount === 0;
}

/** 两个方案的指标对比（相对基线，正数表示变差）。 */
export interface MetricDelta {
  readonly powerPct: number;
  readonly devicePct: number;
  readonly footprintPct: number;
  readonly byproductPct: number;
  readonly externalPct: number;
}

export function compareMetrics(baseline: PlanMetrics, next: PlanMetrics): MetricDelta {
  const pct = (before: number, after: number): number => (
    before <= 1e-9 ? 0 : round((after - before) / before * 100, 1)
  );
  return {
    powerPct: pct(baseline.powerKw, next.powerKw),
    devicePct: pct(baseline.deviceCount, next.deviceCount),
    footprintPct: pct(baseline.footprint, next.footprint),
    byproductPct: pct(baseline.byproductPerMinute, next.byproductPerMinute),
    externalPct: pct(baseline.externalPerMinute, next.externalPerMinute),
  };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
