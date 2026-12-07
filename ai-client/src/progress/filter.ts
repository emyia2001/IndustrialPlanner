/**
 * 把进度档案落成受限注册表。
 *
 * 关键在于「未解锁的配方在求解层就不存在」：过滤后的 RegistryContract 交给
 * buildProductionPlanningIndex 后，求解器根本看不到未解锁候选，
 * AI 也就不可能规划出玩家没有的设备。
 */
import { createRegistryFromSnapshot, createRegistryContract } from "@/registry";
import type { RegistryContract } from "@/domain/registry/registry-contract";
import type { RecipeDefinition } from "@/domain/registry/types/recipe-definition";
import type { EntityDefinition } from "@/domain/registry/types/entity-definition";
import { isRecipeAvailableByActivity } from "@/shared/registry/activity-availability";
import { resolveEffectiveActivityIds } from "@/shared/registry/activity-availability";
import { snapshotRegistry } from "@/shared/registry/registry-snapshot";
import {
  compareProgressVersions,
  resolveRecipeVersion,
  type ProgressProfile,
} from "./model";

const COMPANION_MACHINE_PREFIXES = ["log_", "power_", "belt_", "pipe_"];

/**
 * 判断某条配方是否应该在给定进度下可见。
 *
 * 规则优先级：
 * 1. 显式排除 > 显式包含；
 * 2. 版本线高于档案版本则排除；
 * 3. 限时活动内容按 includeActivityContent 与活动时间决定；
 * 4. 配方所属设备的实体分组必须已解锁。
 */
export function isRecipeUnlocked(
  recipe: RecipeDefinition,
  profile: ProgressProfile,
  entityById: ReadonlyMap<string, EntityDefinition>,
  formationRecipeIds: ReadonlySet<string> = new Set(),
): boolean {
  if (profile.excludedRecipeIds.includes(recipe.id)) return false;
  if (profile.extraRecipeIds.includes(recipe.id)) return true;
  // 阵型配方与对应设备必须成对保留，否则 createRegistryFromSnapshot 的阵型校验会失败。
  if (formationRecipeIds.has(recipe.id)) return true;

  const version = resolveRecipeVersion(recipe.tags);
  if (version !== null && compareProgressVersions(version, profile.version) > 0) {
    return false;
  }

  if (!profile.includeActivityContent) {
    const activeActivityIds = resolveEffectiveActivityIds({ selectedActivityIds: [] });
    if (!isRecipeAvailableByActivity(recipe, activeActivityIds)) return false;
  }

  // 区域附属配方的 machineId 是区域实体，真正承载它的设备在 ownerDeviceId；
  // 判断进度时必须看真实设备，否则会按一个没有 uiGroup 的区域实体误判。
  const machine = entityById.get(recipe.ownerDeviceId ?? recipe.machineId);
  if (machine === undefined) {
    // 找不到执行设备时不拦截：注册表存在跨设备配方，交给求解器判断。
    return true;
  }
  // 上游把采矿机、抽水泵归在 resourcePower，把冶炼炉归在 basicProduction；
  // 只要玩家解锁了该分组，其配方才可见。分组是「是否拥有这类设备」的代理。
  return isEntityUnlocked(machine, profile);
}

/** 设备是否可用；分组未解锁的设备连同其变体一起隐藏。 */
export function isEntityUnlocked(
  entity: EntityDefinition,
  profile: ProgressProfile,
): boolean {
  if (entity.uiGroup === "hidden" || entity.uiGroup === "cheat") {
    // 隐藏与调试实体始终由上游自身控制，不参与进度判断。
    return true;
  }
  return profile.entityGroups.includes(entity.uiGroup as never);
}

export interface FilteredRegistryResult {
  readonly registry: RegistryContract;
  readonly profile: ProgressProfile;
  readonly recipeCount: number;
  readonly totalRecipeCount: number;
  readonly entityCount: number;
  readonly totalEntityCount: number;
}

/**
 * 生成受限注册表。
 *
 * 设备过滤只影响「可放置」语义；配方过滤才是规划结果的决定因素，
 * 两者都要同步，避免出现「配方可用但设备不可见」的割裂状态。
 */
export function filterRegistryByProgress(
  base: RegistryContract,
  profile: ProgressProfile,
): FilteredRegistryResult {
  const entityById = new Map(base.entityDefinitions.map((entity) => [entity.id, entity]));

  // 阵型依赖关系：阵型 -> 设备；其设备上挂的配方必须一并保留，
  // 否则 createRegistryFromSnapshot 的 validateFormations 会因缺边而抛错。
  const formationMachineIds = new Set<string>();
  for (const formation of base.formationDefinitions) {
    for (const effect of Object.values(formation.effects)) {
      if (effect !== undefined) formationMachineIds.add(effect.machineId);
    }
  }
  const forcedEntityIds = new Set(formationMachineIds);
  const formationRecipeIds = new Set<string>(
    base.recipeDefinitions
      .filter((recipe) => forcedEntityIds.has(recipe.machineId) || recipe.periodicRangeConversion !== undefined)
      .map((recipe) => recipe.id),
  );

  const filteredRecipes = base.recipeDefinitions.filter((recipe) =>
    isRecipeUnlocked(recipe, profile, entityById, formationRecipeIds),
  );
  const recipeIds = new Set(filteredRecipes.map((recipe) => recipe.id));

  // 设备过滤：保留已解锁分组，以及被保留配方实际使用的设备。
  // 注意区域附属配方（明晦炉环境转化等）声明的 machineId 是区域实体，
  // 真正承载它的是 ownerDeviceId；两者都必须保留，否则区域范围校验失败。
  const usedMachineIds = new Set<string>();
  for (const recipe of filteredRecipes) {
    usedMachineIds.add(recipe.machineId);
    if (recipe.ownerDeviceId !== undefined) usedMachineIds.add(recipe.ownerDeviceId);
  }
  const filteredEntities = base.entityDefinitions.filter((entity) =>
    forcedEntityIds.has(entity.id)
      || usedMachineIds.has(entity.id)
      || isEntityUnlocked(entity, profile)
      || recipeIds.size === 0,
  );

  // 阵型本身只在相关设备与会话都仍在时保留；全部保留更安全，
  // 因为阵型是跨设备的全局规则，少一个就可能让剩余配方失去语义。
  const snapshot = snapshotRegistry(base);
  const registry = createRegistryFromSnapshot({
    ...snapshot,
    recipeDefinitions: filteredRecipes,
    entityDefinitions: filteredEntities,
  });

  return {
    registry,
    profile,
    recipeCount: filteredRecipes.length,
    totalRecipeCount: base.recipeDefinitions.length,
    entityCount: filteredEntities.length,
    totalEntityCount: base.entityDefinitions.length,
  };
}

let cachedBaseRegistry: RegistryContract | null = null;

/** 全量注册表只构建一次；构建成本较高且内容静态。 */
export function getBaseRegistry(): RegistryContract {
  cachedBaseRegistry ??= createRegistryContract();
  return cachedBaseRegistry;
}

/**
 * 需要与配方一起保留的配套设备（物流、供电等）。
 *
 * 上游把传送带／管道／电力设备建模为独立实体，规划结果只引用生产设备；
 * 蓝图生成阶段再补齐物流。这里只为「生成蓝图」保留它们。
 */
export function isCompanionEntity(entityId: string): boolean {
  return COMPANION_MACHINE_PREFIXES.some((prefix) => entityId.startsWith(prefix));
}
