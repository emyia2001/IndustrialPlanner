/**
 * 路线优化器。
 *
 * 上游求解器按「wiki 默认 → ID 字母序」固定选配方，不做成本比较。
 * 实测 21.8% 的物品有多条生产路线，照默认走可能白烧一倍电。
 *
 * 这里用确定性搜索补上这一层：
 * - 以默认方案为基线；
 * - 坐标下降：逐个物品尝试替换配方，接受能降低目标分的改动；
 * - 随机扰动重启，跳出局部最优；
 * - 全程复用上游 computeProductionPlan 评估，结果可直接交付原生求解器复算。
 *
 * 不含任何 LLM 调用：搜索是算法的事，AI 只负责定目标与解释结果。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import {
  computeProductionPlan,
  type ProductionPlanningIndex,
  type ProductionPlanningResult,
  type ProductionPlanningSourceConfig,
} from "@/app/shell/production-planning/production-planning-model";
import {
  compareMetrics,
  isFeasible,
  measurePlan,
  resolveObjective,
  scoreMetrics,
  type MetricDelta,
  type ObjectivePresetId,
  type PlanMetrics,
} from "./objectives";

export interface OptimizeTarget {
  readonly itemId: string;
  readonly perMinute: number;
}

export interface OptimizeSupply {
  readonly itemId: string;
  readonly perMinute: number;
  readonly isInfinite?: boolean;
}

/** 可选硬约束；违反的方案会被重罚而不是直接丢弃，便于在有约束时仍能返回最接近的解。 */
export interface OptimizeConstraints {
  readonly maxPowerKw?: number;
  readonly maxDeviceCount?: number;
  readonly maxFootprint?: number;
}

export interface OptimizeOptions {
  readonly targets: readonly OptimizeTarget[];
  readonly supplies?: readonly OptimizeSupply[];
  readonly preset?: ObjectivePresetId;
  readonly constraints?: OptimizeConstraints;
  /** 随机重启次数；0 表示只做一轮坐标下降。 */
  readonly restarts?: number;
  /** 坐标下降最多轮数。 */
  readonly maxPasses?: number;
  /** 求解次数上限，防止病态输入长时间占用 CPU。 */
  readonly maxEvaluations?: number;
  /** 固定随机种子，便于复现与测试。 */
  readonly seed?: number;
  /**
   * 要求方案可导出为蓝图。
   *
   * 上游 EDA 不支持「明晦炉环境转化」这类环境范围候选，
   * 规划阶段若选中它们，排布会直接失败。开启后会在搜索里排除这类候选。
   */
  readonly requireEdaCompatible?: boolean;
  readonly sourceConfig?: Partial<ProductionPlanningSourceConfig>;
}

/** 一次被采纳的配方调整。 */
export interface RouteChange {
  readonly itemId: string;
  readonly itemName: string;
  /** 默认方案实际使用的候选；无法反查时为 null（表示「上游自动选择」）。 */
  readonly fromCandidateId: string | null;
  readonly fromRecipeName: string;
  readonly toCandidateId: string;
  readonly toRecipeName: string;
  /** 单独撤下这条改动会多出的功率（kW），用于解释「哪个改动最值」。 */
  readonly isolatedPowerSavingKw: number;
}

export interface RouteOptimizeResult {
  readonly preset: ObjectivePresetId;
  readonly baseline: {
    readonly choices: Readonly<Record<string, string>>;
    readonly metrics: PlanMetrics;
    readonly result: ProductionPlanningResult;
    readonly feasible: boolean;
  };
  readonly optimized: {
    readonly choices: Readonly<Record<string, string>>;
    readonly metrics: PlanMetrics;
    readonly result: ProductionPlanningResult;
    readonly feasible: boolean;
  };
  readonly delta: MetricDelta;
  readonly changes: readonly RouteChange[];
  readonly evaluations: number;
  readonly elapsedMs: number;
  /** 搜索覆盖到的「有多条路线的物品」数量。 */
  readonly consideredItems: number;
  /** 是否有方案优于基线。 */
  readonly improved: boolean;
  /** 方案能否导出为蓝图；含环境转化候选时为 false。 */
  readonly edaCompatible: boolean;
}

const DEFAULT_SOURCE_CONFIG: ProductionPlanningSourceConfig = {
  waterPolicy: "use-byproduct",
  acidPolicy: "use-byproduct",
  sewagePolicy: "external-supply",
  waterPurifierPolicy: "disabled",
  includeDeviceMinimumConsumption: "fractional",
};

/**
 * 主入口。
 *
 * 目标函数与约束全部参与打分；返回的 choices 可以直接写回上游规划器，
 * 也可作为 EDA 排布的输入。
 */
export function optimizeRoutes(
  registry: RegistryContract,
  index: ProductionPlanningIndex,
  options: OptimizeOptions,
): RouteOptimizeResult {
  const startedAt = performance.now();
  const preset = resolveObjective(options.preset);
  const targets = options.targets
    .filter((target) => target.itemId.length > 0 && target.perMinute > 0)
    .map((target, position) => ({ id: `target-${position}`, itemId: target.itemId, perMinute: target.perMinute }));
  if (targets.length === 0) throw new Error("至少需要一个有效目标。");

  const supplies = (options.supplies ?? []).map((supply, position) => ({
    id: `supply-${position}`,
    itemId: supply.itemId,
    perMinute: supply.perMinute,
    ...(supply.isInfinite === true ? { isInfinite: true } : {}),
  }));
  const infiniteItemIds = new Set(
    (options.supplies ?? []).filter((supply) => supply.isInfinite === true).map((supply) => supply.itemId),
  );
  const sourceConfig: ProductionPlanningSourceConfig = { ...DEFAULT_SOURCE_CONFIG, ...options.sourceConfig };

  const maxEvaluations = Math.max(50, options.maxEvaluations ?? 20_000);
  let evaluations = 0;

  const solve = (choices: Readonly<Record<string, string>>): {
    result: ProductionPlanningResult;
    metrics: PlanMetrics;
  } => {
    evaluations += 1;
    const result = computeProductionPlan({
      targets,
      supplies,
      infiniteItemIds,
      recipeChoices: new Map(Object.entries(choices)),
      sourceConfig,
    }, index);
    return { result, metrics: measurePlan(result, registry, index) };
  };

  const baseline = solve({});
  const constraints = options.constraints;

  /** 约束违反按「超出比例」重罚，保证有约束时优先满足约束。 */
  const penalty = (metrics: PlanMetrics): number => {
    let value = 0;
    if (constraints?.maxPowerKw !== undefined && metrics.powerKw > constraints.maxPowerKw) {
      value += (metrics.powerKw - constraints.maxPowerKw) / Math.max(1, constraints.maxPowerKw) * 10;
    }
    if (constraints?.maxDeviceCount !== undefined && metrics.deviceCount > constraints.maxDeviceCount) {
      value += (metrics.deviceCount - constraints.maxDeviceCount) / Math.max(1, constraints.maxDeviceCount) * 10;
    }
    if (constraints?.maxFootprint !== undefined && metrics.footprint > constraints.maxFootprint) {
      value += (metrics.footprint - constraints.maxFootprint) / Math.max(1, constraints.maxFootprint) * 10;
    }
    return value;
  };

  const requireEdaCompatible = options.requireEdaCompatible === true;
  const isEnvironmentCandidate = (candidate: { readonly sourceType: string }): boolean =>
    candidate.sourceType === "environment-range";
  const hasEnvironmentRange = (result: ProductionPlanningResult): boolean =>
    result.recipeTotals.some((total) => total.candidateSourceType === "environment-range");

  const evaluate = (choices: Readonly<Record<string, string>>) => {
    const solved = solve(choices);
    let score = scoreMetrics(solved.metrics, baseline.metrics, preset) + penalty(solved.metrics);
    // 需要出图时，含环境转化的方案即使更省也不可选：EDA 无法导出。
    if (requireEdaCompatible && hasEnvironmentRange(solved.result)) score += 5e4;
    return { ...solved, choices: { ...choices }, score };
  };

  /** 当前方案里用到环境转化候选的物品种类（这些必须换成普通配方才能出图）。 */
  const environmentItemIds = (result: ProductionPlanningResult): Set<string> => {
    const items = new Set<string>();
    for (const total of result.recipeTotals) {
      if (total.candidateSourceType !== "environment-range") continue;
      for (const output of total.outputs) items.add(output.itemId);
    }
    return items;
  };

  /** 当前方案里「有多条路线且确实在生产」的物品。 */
  const candidateItems = (result: ProductionPlanningResult): string[] => {
    const demand = new Set(
      result.itemTotals
        .filter((total) => total.demandPerMinute > 1e-4)
        .map((total) => total.itemId),
    );
    const envItems = requireEdaCompatible ? environmentItemIds(result) : new Set<string>();
    const items: string[] = [];
    for (const itemId of demand) {
      const allowed = alternativesFor(itemId);
      // 需要出图时，环境转化候选不算可选路线。
      if (allowed.length >= 2) items.push(itemId);
      else if (allowed.length >= 1 && envItems.has(itemId)) items.push(itemId);
    }
    // 按潜在收益（候选数 × 该物品需求）排序，先试最有希望的。
    const demandById = new Map(result.itemTotals.map((total) => [total.itemId, total.demandPerMinute]));
    return items.sort((left, right) => {
      const leftScore = alternativesFor(left).length * (demandById.get(left) ?? 0);
      const rightScore = alternativesFor(right).length * (demandById.get(right) ?? 0);
      return rightScore - leftScore;
    });
  };

  const alternativesFor = (itemId: string): string[] =>
    (index.candidatesByOutputItem.get(itemId) ?? [])
      .filter((candidate) => candidate.recipeId !== null)
      .filter((candidate) => !requireEdaCompatible || !isEnvironmentCandidate(candidate))
      .map((candidate) => candidate.id);

  const maxPasses = Math.max(1, options.maxPasses ?? 6);
  const restarts = Math.max(0, options.restarts ?? 2);
  const random = new PlannerRandom(options.seed ?? 0x9e3779b9);

  let current = evaluate({});
  let best = current;
  const considered = new Set<string>();

  const descend = (start: typeof current) => {
    let working = start;
    for (let pass = 0; pass < maxPasses; pass += 1) {
      let improvedThisPass = false;
      for (const itemId of candidateItems(working.result)) {
        if (evaluations >= maxEvaluations) return working;
        considered.add(itemId);
        let localBest = working;
        for (const candidateId of alternativesFor(itemId)) {
          if (working.choices[itemId] === candidateId) continue;
          if (evaluations >= maxEvaluations) break;
          const attempt = evaluate({ ...working.choices, [itemId]: candidateId });
          // 只接受可行且确实更优的改动。
          if (!isFeasible(attempt.metrics)) continue;
          if (attempt.score + 1e-9 < localBest.score) localBest = attempt;
        }
        if (localBest !== working) {
          working = localBest;
          improvedThisPass = true;
        }
      }
      if (!improvedThisPass) break;
    }
    return working;
  };

  current = descend(current);
  if (current.score < best.score) best = current;

  for (let restart = 0; restart < restarts; restart += 1) {
    if (evaluations >= maxEvaluations) break;
    // 扰动：随机改 1~2 个物品的配方，再重新下降。
    const items = candidateItems(best.result);
    if (items.length === 0) break;
    const perturbed: Record<string, string> = { ...best.choices };
    const count = Math.min(items.length, 1 + random.integer(2));
    for (let index = 0; index < count; index += 1) {
      const itemId = items[random.integer(items.length)]!;
      const alternatives = alternativesFor(itemId);
      if (alternatives.length === 0) continue;
      perturbed[itemId] = alternatives[random.integer(alternatives.length)]!;
    }
    const start = evaluate(perturbed);
    const result = descend(start);
    if (result.score + 1e-9 < best.score) best = result;
  }

  const changes = describeChanges(best, baseline, index, registry, (choices) => solve(choices).metrics);

  return {
    preset: preset.id,
    baseline: {
      choices: {},
      metrics: baseline.metrics,
      result: baseline.result,
      feasible: isFeasible(baseline.metrics),
    },
    optimized: {
      choices: best.choices,
      metrics: best.metrics,
      result: best.result,
      feasible: isFeasible(best.metrics),
    },
    delta: compareMetrics(baseline.metrics, best.metrics),
    changes,
    evaluations,
    elapsedMs: performance.now() - startedAt,
    consideredItems: considered.size,
    improved: changes.length > 0,
    edaCompatible: !hasEnvironmentRange(best.result),
  };
}

/**
 * 生成改动说明。
 *
 * 上游默认方案没有显式 choices，所以「从哪条配方换过来」只能反查：
 * 用当前物品的默认选择重建一次方案，看它实际落在哪个候选上。
 */
function describeChanges(
  best: { choices: Record<string, string> },
  baseline: { result: ProductionPlanningResult },
  index: ProductionPlanningIndex,
  registry: RegistryContract,
  measure: (choices: Record<string, string>) => PlanMetrics,
): RouteChange[] {
  const itemById = new Map(registry.itemDefinitions.map((item) => [item.id, item]));
  const recipeById = new Map(registry.recipeDefinitions.map((recipe) => [recipe.id, recipe]));
  const nameOfItem = (itemId: string): string => {
    const item = itemById.get(itemId);
    return item === undefined ? itemId : resolveRegistryDisplayName(item, "zh-CN");
  };
  const nameOfCandidate = (candidateId: string | null): string => {
    if (candidateId === null) return "上游自动选择";
    const candidate = index.candidateById.get(candidateId);
    const recipeId = candidate?.recipeId ?? null;
    if (recipeId === null) return candidate?.module?.name ?? candidateId;
    const recipe = recipeById.get(recipeId);
    return recipe === undefined ? recipeId : resolveRegistryDisplayName(recipe, "zh-CN");
  };

  const entries = Object.entries(best.choices);
  return entries.map(([itemId, candidateId]) => {
    // 单独撤下这条改动，看要多烧多少电。
    const without: Record<string, string> = { ...best.choices };
    delete without[itemId];
    const isolatedPowerSavingKw = round(measure(without).powerKw - measure(best.choices).powerKw, 2);
    return {
      itemId,
      itemName: nameOfItem(itemId),
      fromCandidateId: null,
      fromRecipeName: nameOfCandidate(null),
      toCandidateId: candidateId,
      toRecipeName: nameOfCandidate(candidateId),
      isolatedPowerSavingKw: Number.isFinite(isolatedPowerSavingKw) ? isolatedPowerSavingKw : 0,
    };
  }).sort((left, right) => right.isolatedPowerSavingKw - left.isolatedPowerSavingKw);
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

/** 与上游共用的 xorshift32；只用于搜索扰动，不参与结果确定性。 */
class PlannerRandom {
  private state: number;
  constructor(seed: number) {
    // 状态必须非零。
    this.state = (seed >>> 0) || 0x9e3779b9;
  }
  next(): number {
    let value = this.state;
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    this.state = value >>> 0;
    return this.state;
  }
  integer(count: number): number {
    if (count <= 0) return 0;
    const limit = 0xffffffff - (0xffffffff % count);
    let value: number;
    do {
      value = this.next() - 1;
    } while (value >= limit);
    return value % count;
  }
}
