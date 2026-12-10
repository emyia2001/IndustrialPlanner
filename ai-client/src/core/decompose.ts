/**
 * 拆解再组合（方向 5）。
 *
 * EDA 的搜索成本随设备规模超线性增长。把一条大产线拆成若干子产线分别求解，
 * 再用多蓝图清单拼装，总搜索量通常明显低于整线求解。
 *
 * 这里只做「找切口」这件事：给出候选中间产物与预计收益，由界面决定是否拆。
 * 子产线本身仍是普通规划目标，可以复用同一套路线优化与排布。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import type {
  ProductionPlanningIndex,
  ProductionPlanningItemNode,
  ProductionPlanningResult,
} from "@/app/shell/production-planning/production-planning-model";

export interface CutCandidate {
  readonly itemId: string;
  readonly itemName: string;
  /** 该中间产物的每分钟需求。 */
  readonly perMinute: number;
  /** 该子树占整条产线设备面积的比例（0–1）。 */
  readonly share: number;
  /** 拆出后预计减少的搜索量（0–1，越大越值得拆）。 */
  readonly estimatedSaving: number;
  readonly rationale: string;
}

export interface DecomposeProposal {
  readonly totalArea: number;
  readonly candidates: readonly CutCandidate[];
  /** 建议的拆法说明。 */
  readonly note: string;
}

/**
 * 分析可拆切口。
 *
 * 判据：
 * - 该物品由自己的配方生产（不是外部供应）；
 * - 子树设备面积占整线 ≥ 20%（太小拆了不划算）；
 * - 不是最终目标本身；
 * - 子树之间不互相包含，避免拆出嵌套结构。
 */
export function proposeDecomposition(
  result: ProductionPlanningResult,
  registry: RegistryContract,
  index: ProductionPlanningIndex,
  options?: {
    readonly minShare?: number;
    readonly maxCuts?: number;
    /** 整线至少这么大才值得拆（格）。 */
    readonly minTotalArea?: number;
    /** 整线至少这么多台设备才值得拆。 */
    readonly minTotalDevices?: number;
  },
): DecomposeProposal {
  const minShare = options?.minShare ?? 0.2;
  const maxCuts = options?.maxCuts ?? 3;
  // 小产线的固定设施（仓库、供电、存取口）占比很高，拆开只会增加衔接成本。
  const minTotalArea = options?.minTotalArea ?? 150;
  const minTotalDevices = options?.minTotalDevices ?? 6;
  const entityById = new Map(registry.entityDefinitions.map((entity) => [entity.id, entity]));
  const recipeById = new Map(registry.recipeDefinitions.map((recipe) => [recipe.id, recipe]));

  const areaOfRecipe = (recipeId: string | null, deviceCount: number): number => {
    if (recipeId === null) return 0;
    const recipe = recipeById.get(recipeId);
    if (recipe === undefined) return 0;
    const entity = entityById.get(recipe.machineId);
    if (entity === undefined) return 0;
    return entity.footprint.width * entity.footprint.height * Math.ceil(deviceCount - 1e-9);
  };

  const totalArea = result.recipeTotals.reduce((sum, total) =>
    sum + areaOfRecipe(total.recipeId, total.candidateSourceType === "environment-range" ? 0 : total.deviceCount ?? 0), 0);
  const totalDevices = result.recipeTotals.reduce((sum, total) =>
    sum + (total.candidateSourceType === "environment-range" ? 0 : Math.ceil((total.deviceCount ?? 0) - 1e-9)), 0);

  // 整线规模不够时不拆：收益抵不上多一次存取衔接。
  if (totalArea < minTotalArea || totalDevices < minTotalDevices) {
    return {
      totalArea: Math.round(totalArea),
      candidates: [],
      note: "这条产线规模较小，整线一起排布比分段更省事。",
    };
  }

  const targetIds = new Set(result.roots.map((root) => root.itemId));
  const entries: { itemId: string; perMinute: number; area: number; depth: number }[] = [];

  const visitItem = (node: ProductionPlanningItemNode, depth: number): number => {
    const recipeArea = node.recipeNode === null
      ? 0
      : areaOfRecipe(
          node.recipeNode.recipeId,
          node.recipeNode.candidateSourceType === "environment-range" ? 0 : node.recipeNode.deviceCount ?? 0,
        );
    let subtreeArea = recipeArea;
    if (node.recipeNode !== null) {
      for (const input of node.recipeNode.inputItems) subtreeArea += visitItem(input, depth + 1);
      for (const input of node.recipeNode.deviceMinimumConsumptionItems) subtreeArea += visitItem(input, depth + 1);
    }
    // 只登记「由配方生产、且不是最终目标」的中间产物。
    if (node.recipeNode !== null && !targetIds.has(node.itemId) && node.demandPerMinute > 1e-4) {
      entries.push({ itemId: node.itemId, perMinute: node.demandPerMinute, area: subtreeArea, depth });
    }
    return subtreeArea;
  };

  for (const root of result.roots) visitItem(root, 0);

  // 去掉互相包含的候选：只保留面积最大的祖先，避免切口嵌套。
  entries.sort((left, right) => right.area - left.area);

  const itemById = new Map(registry.itemDefinitions.map((item) => [item.id, item]));
  const chosen: typeof entries = [];
  for (const entry of entries) {
    if (totalArea <= 0) break;
    const share = entry.area / totalArea;
    if (share < minShare) continue;
    if (chosen.some((existing) => existing.itemId === entry.itemId)) continue;
    chosen.push(entry);
    if (chosen.length >= maxCuts) break;
  }

  const candidates: CutCandidate[] = chosen.map((entry) => {
    const share = entry.area / totalArea;
    // 搜索量近似按面积 1.5 次方增长；拆开后两部分各自独立搜索。
    const estimatedSaving = Math.max(0, 1 - (share ** 1.5 + (1 - share) ** 1.5));
    const item = itemById.get(entry.itemId);
    const name = item === undefined ? entry.itemId : resolveRegistryDisplayName(item, "zh-CN");
    return {
      itemId: entry.itemId,
      itemName: name,
      perMinute: round(entry.perMinute, 2),
      share: round(share, 3),
      estimatedSaving: round(estimatedSaving, 3),
      rationale: `占整线设备面积 ${(share * 100).toFixed(0)}%，拆出后可独立排布，`
        + `预计搜索量下降约 ${(estimatedSaving * 100).toFixed(0)}%`,
    };
  });

  return {
    totalArea: Math.round(totalArea),
    candidates,
    note: candidates.length === 0
      ? "这条产线没有足够大的独立子树，整线一起排布即可。"
      : `建议把 ${candidates.map((candidate) => candidate.itemName).join("、")} 拆成独立子产线，分别出图后再用多蓝图清单拼装。`,
  };
}

/**
 * 生成拆解后的子目标。
 *
 * 每个切口变成一个独立规划目标；原产线把这些产物当作外部供应。
 */
export function buildSubGoals(
  candidates: readonly CutCandidate[],
): readonly { readonly name: string; readonly targets: readonly { readonly itemId: string; readonly perMinute: number }[] }[] {
  return candidates.map((candidate) => ({
    name: `${candidate.itemName} 子产线`,
    targets: [{ itemId: candidate.itemId, perMinute: candidate.perMinute }],
  }));
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}
