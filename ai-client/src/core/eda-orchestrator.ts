/**
 * EDA 预算编排（方向 2）。
 *
 * 上游把摆位参数交给用户手填，默认值对大小产线一视同仁。实测灼铜块 30/min
 * 要枚举 65 种矩形尺寸、每种 1.6 万次提案，其中大量是注定失败的组合。
 *
 * 这里按「设备占地 + 用户意图」推导参数，把固定值换成按任务决策：
 * 小产线少给预算、快出图；大产线给足预算；追求紧凑时提高面积目标。
 *
 * 只产出参数，不改变上游任何搜索逻辑。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import { initialPlannerArea } from "@/blueprint-planner/search-policy";
import type { BlueprintPlannerOptions } from "@/domain/blueprint-planner";
import type { ProductionPlanningResult } from "@/app/shell/production-planning/production-planning-model";

/** 用户对出图速度与紧凑度的取向。 */
export type EdaMode = "quick" | "balanced" | "compact";

export interface EdaIntent {
  readonly mode: EdaMode;
}

export interface EdaPlanFacts {
  /** 需要落地的设备总占地（格），按整台取整。 */
  readonly deviceArea: number;
  /** 设备总台数（整台）。 */
  readonly deviceCount: number;
  /** 是否存在必须输出的副产物。 */
  readonly hasByproducts: boolean;
  /** 是否包含农业设备（需要启动料）。 */
  readonly hasPlants: boolean;
  /** 是否存在液体或气体输入输出。 */
  readonly hasFluid: boolean;
}

export interface EdaDecision {
  readonly facts: EdaPlanFacts;
  readonly plannerOptions: Partial<BlueprintPlannerOptions>;
  readonly batchOptions: {
    readonly attempts: number;
    readonly candidateSeconds: number;
    readonly verificationSeconds: number;
  };
  /** 决策依据，结构化文本，供界面与解释层直接复用。 */
  readonly rationale: readonly string[];
}

/** 从求解结果统计落位参数。 */
export function readEdaFacts(
  result: ProductionPlanningResult,
  registry: RegistryContract,
): EdaPlanFacts {
  const entityById = new Map(registry.entityDefinitions.map((entity) => [entity.id, entity]));
  const recipeById = new Map(registry.recipeDefinitions.map((recipe) => [recipe.id, recipe]));
  const itemById = new Map(registry.itemDefinitions.map((item) => [item.id, item]));

  let deviceArea = 0;
  let deviceCount = 0;
  let hasPlants = false;

  for (const total of result.recipeTotals) {
    if (total.candidateSourceType === "environment-range") continue;
    const rounded = Math.ceil((total.deviceCount ?? 0) - 1e-9);
    if (rounded <= 0) continue;
    deviceCount += rounded;
    if (total.recipeId === null) continue;
    const recipe = recipeById.get(total.recipeId);
    if (recipe === undefined) continue;
    const entity = entityById.get(recipe.machineId);
    if (entity === undefined) continue;
    deviceArea += entity.footprint.width * entity.footprint.height * rounded;
    if (entity.uiGroup === "agriculture") hasPlants = true;
  }

  const isFluid = (itemId: string): boolean => {
    const tags = itemById.get(itemId)?.tags ?? [];
    return tags.includes("liquid") || tags.includes("gas");
  };
  const hasFluid = result.recipeTotals.some((total) =>
    [...total.inputs, ...total.outputs].some((port) => isFluid(port.itemId)));

  return {
    deviceArea: Math.max(1, deviceArea),
    deviceCount: Math.max(1, deviceCount),
    hasByproducts: result.overflowItems.length > 0,
    hasPlants,
    hasFluid,
  };
}

/**
 * 从 EDA 生产方案统计落位参数。
 *
 * `readPlanningInput` 产出的 plan 已带每个配方的 deviceCount，
 * 因此不必再跑一次求解就能拿到设备规模。
 */
export function readEdaFactsFromPlan(
  plan: {
    readonly recipes: readonly {
      readonly recipeId: string;
      readonly deviceCount: number;
      readonly inputs: readonly { readonly itemId: string }[];
      readonly outputs: readonly { readonly itemId: string }[];
      readonly runningInputs: readonly { readonly itemId: string }[];
    }[];
    readonly byproductItemIds: readonly string[];
  },
  registry: RegistryContract,
): EdaPlanFacts {
  const entityById = new Map(registry.entityDefinitions.map((entity) => [entity.id, entity]));
  const recipeById = new Map(registry.recipeDefinitions.map((recipe) => [recipe.id, recipe]));
  const itemById = new Map(registry.itemDefinitions.map((item) => [item.id, item]));

  let deviceArea = 0;
  let deviceCount = 0;
  let hasPlants = false;

  for (const entry of plan.recipes) {
    const rounded = Math.ceil((entry.deviceCount ?? 0) - 1e-9);
    if (rounded <= 0) continue;
    deviceCount += rounded;
    const recipe = recipeById.get(entry.recipeId);
    if (recipe === undefined) continue;
    const entity = entityById.get(recipe.machineId);
    if (entity === undefined) continue;
    deviceArea += entity.footprint.width * entity.footprint.height * rounded;
    if (entity.uiGroup === "agriculture") hasPlants = true;
  }

  const isFluid = (itemId: string): boolean => {
    const tags = itemById.get(itemId)?.tags ?? [];
    return tags.includes("liquid") || tags.includes("gas");
  };
  const hasFluid = plan.recipes.some((entry) =>
    [...entry.inputs, ...entry.outputs, ...entry.runningInputs].some((port) => isFluid(port.itemId)));

  return {
    deviceArea: Math.max(1, deviceArea),
    deviceCount: Math.max(1, deviceCount),
    hasByproducts: plan.byproductItemIds.length > 0,
    hasPlants,
    hasFluid,
  };
}

/**
 * 生成摆位参数。
 *
 * 面积策略：
 * - quick 用上游公式的 0.8 倍起步，接受更大面积换取速度；
 * - balanced 用上游公式；
 * - compact 用 1.5 倍起步并要求面积压到设备占地的 2.2 倍以内。
 */
export function decideEdaConfiguration(facts: EdaPlanFacts, intent: EdaIntent): EdaDecision {
  const base = initialPlannerArea(facts.deviceArea);
  const rationale: string[] = [];
  let initialArea: number;
  let stopAreaBelow: number | undefined;
  let attempts: number;

  if (intent.mode === "quick") {
    // 面积给得比默认更宽，首解更容易出现；不设面积目标。
    initialArea = Math.min(4900, Math.ceil(base * 1.2));
    attempts = scaleAttempts(facts, 8);
    rationale.push(`快速出图：起始面积放大到 ${initialArea} 格，接受更大布局`);
    rationale.push(`尝试次数降到 ${attempts} 次，优先在短时间内拿到可用解`);
  } else if (intent.mode === "compact" && facts.deviceCount >= 8) {
    initialArea = Math.min(4900, Math.ceil(base * 0.9));
    stopAreaBelow = Math.ceil(facts.deviceArea * 2.2);
    attempts = scaleAttempts(facts, 40);
    rationale.push(`紧凑优先：起始面积 ${initialArea} 格，命中 ${stopAreaBelow} 格以下即停止`);
    rationale.push(`尝试次数提高到 ${attempts} 次，给搜索更多缩边机会`);
  } else if (intent.mode === "compact") {
    // 小产线的固定设施（仓库、存取口、供电）占比很高，面积目标不可达，
    // 强行追求只会空耗预算；这里按平衡处理并说明原因。
    initialArea = Math.min(4900, base);
    attempts = scaleAttempts(facts, 12);
    rationale.push(`小产线固定设施占比过高，不设面积目标；起始面积 ${initialArea} 格`);
  } else {
    initialArea = Math.min(4900, base);
    attempts = scaleAttempts(facts, 20);
    rationale.push(`平衡模式：起始面积 ${initialArea} 格，尝试 ${attempts} 次`);
  }

  // 副产物必须输出，否则会在蓝图内堵塞。
  const byproducts = facts.hasByproducts ? "output" : "destroy";
  if (facts.hasByproducts) rationale.push("检测到副产物：按输出处理，避免蓝图内堵塞");

  // 农业线需要启动料，用预填方式起机。
  const plantStartup = facts.hasPlants ? "preload" : "warehouse";
  if (facts.hasPlants) rationale.push("包含农业设备：用预填启动，避免首轮缺种");

  const plannerOptions: Partial<BlueprintPlannerOptions> = {
    initialArea,
    ...(stopAreaBelow === undefined ? {} : { stopAreaBelow }),
    solidOutput: "stash",
    solidSupply: "warehouse",
    fluidSupply: "conduit",
    warehousePortPlacement: "continuous",
    warehouseBus: "straight",
    byproducts,
    plantStartup,
    evaluationsPerRound: scaleRoundBudget(facts),
    concurrency: Math.max(1, Math.min(8, (availableCores() ?? 4) - 1)),
  };

  return {
    facts,
    plannerOptions,
    batchOptions: {
      attempts,
      candidateSeconds: intent.mode === "quick" ? 12 : intent.mode === "compact" ? 25 : 18,
      verificationSeconds: 60,
    },
    rationale,
  };
}

/** 台数越多给越多尝试，但设上限，避免大线单次请求跑太久。 */
function scaleAttempts(facts: EdaPlanFacts, base: number): number {
  return Math.max(4, Math.min(120, Math.round(base * Math.max(1, facts.deviceCount / 25))));
}

/** 单轮提案预算随设备规模增长，与上游 plannerAttemptBudget 同量级。 */
function scaleRoundBudget(facts: EdaPlanFacts): number {
  return Math.min(2_000_000, Math.max(50_000, Math.ceil(facts.deviceArea / 150 * 50_000)));
}

function availableCores(): number | undefined {
  const os = globalThis.process as { availableParallelism?: () => number } | undefined;
  if (os?.availableParallelism === undefined) return undefined;
  try {
    return os.availableParallelism();
  } catch {
    return undefined;
  }
}

/**
 * 上一次排布失败后的参数调整建议。
 *
 * 失败通常只有两类原因：面积上限给太小，或预算不足。
 * 这里给出下一轮的参数，而不是让用户自己猜。
 */
export function adjustAfterFailure(
  previous: EdaDecision,
  failure: { readonly kind: "no-solution" | "timeout"; readonly attempts: number; readonly successes: number },
): { readonly decision: EdaDecision; readonly reason: string } {
  const next: EdaDecision = {
    ...previous,
    plannerOptions: { ...previous.plannerOptions },
    batchOptions: { ...previous.batchOptions },
    rationale: previous.rationale,
  };

  if (failure.kind === "no-solution") {
    const current = previous.plannerOptions.initialArea ?? previous.facts.deviceArea * 3;
    const widened = Math.min(4900, Math.ceil(current * 1.25));
    return {
      decision: {
        ...next,
        plannerOptions: { ...next.plannerOptions, initialArea: widened },
      },
      reason: `上轮未找到可行布局，起始面积从 ${current} 放宽到 ${widened} 格`,
    };
  }

  const attempts = Math.min(200, previous.batchOptions.attempts * 2);
  return {
    decision: {
      ...next,
      batchOptions: { ...next.batchOptions, attempts },
    },
    reason: `上轮预算耗尽，尝试次数从 ${previous.batchOptions.attempts} 提高到 ${attempts} 次`,
  };
}
