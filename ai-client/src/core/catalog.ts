/**
 * AI 可读词表。
 *
 * 全量注入会占用过多上下文（266 物品 + 505 配方），所以只喂「摘要 + 按需检索」：
 * - summarizeCatalog 给出规模与分组概览；
 * - searchItems / getItemCandidates 由工具在对话中按需调用。
 *
 * 所有中文名走上游 i18n，保证与游戏内一致。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import type { ItemDefinition } from "@/domain/registry/types/item-definition";
import type { EntityDefinition } from "@/domain/registry/types/entity-definition";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import { isPlanningRawResourceItem } from "@/shared/registry/planning-resources";
import {
  computeItemDefaultPerMinute,
  type ProductionPlanningIndex,
} from "@/app/shell/production-planning/production-planning-model";
import type { ProductionPlanningCandidate } from "@/app/shell/production-planning/production-planning-candidate";

/** AI 看到一个物品时需要的最小信息。 */
export interface CatalogItem {
  readonly itemId: string;
  readonly name: string;
  readonly tags: readonly string[];
  /** 一级原料（自然资源 / 农作物 / 畜产）在规划中直接作为外部输入。 */
  readonly isRawResource: boolean;
  /** 可由至少一条配方生产。 */
  readonly isProducible: boolean;
  /** 默认目标产量参考值（每分钟）；不可生产时为空。 */
  readonly defaultPerMinute: number | null;
}

/** AI 看一个生产候选时需要的信息。 */
export interface CatalogCandidate {
  readonly candidateId: string;
  readonly recipeId: string | null;
  readonly recipeName: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly durationSeconds: number;
  readonly inputs: readonly { itemId: string; name: string; perMinute: number }[];
  readonly outputs: readonly { itemId: string; name: string; perMinute: number }[];
}

export interface CatalogSummary {
  readonly itemCount: number;
  readonly producibleItemCount: number;
  readonly rawResourceCount: number;
  readonly recipeCount: number;
  readonly entityCount: number;
}

/** 物品定义与设备定义的只读查表，避免每次检索都重建 Map。 */
export interface RegistryLookup {
  readonly itemById: ReadonlyMap<string, ItemDefinition>;
  readonly entityById: ReadonlyMap<string, EntityDefinition>;
}

export function createRegistryLookup(registry: RegistryContract): RegistryLookup {
  return {
    itemById: new Map(registry.itemDefinitions.map((item) => [item.id, item])),
    entityById: new Map(registry.entityDefinitions.map((entity) => [entity.id, entity])),
  };
}

function itemName(item: ItemDefinition): string {
  return resolveRegistryDisplayName(item, "zh-CN");
}

function entityName(entity: EntityDefinition): string {
  return resolveRegistryDisplayName(entity, "zh-CN");
}

export function buildCatalogItem(
  item: ItemDefinition,
  index: ProductionPlanningIndex,
): CatalogItem {
  const producible = (index.candidatesByOutputItem.get(item.id) ?? []).length > 0;
  return {
    itemId: item.id,
    name: itemName(item),
    tags: item.tags,
    isRawResource: isPlanningRawResourceItem(item),
    isProducible: producible,
    // 不可生产的物品没有「默认产量」语义，给 null 让 AI 明确区分。
    defaultPerMinute: producible ? roundTo(computeItemDefaultPerMinute(item.id, index), 2) : null,
  };
}

function roundTo(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function summarizeCatalog(registry: RegistryContract, index: ProductionPlanningIndex): CatalogSummary {
  return {
    itemCount: registry.itemDefinitions.length,
    producibleItemCount: index.candidatesByOutputItem.size,
    rawResourceCount: registry.itemDefinitions.filter((item) => isPlanningRawResourceItem(item)).length,
    recipeCount: registry.recipeDefinitions.length,
    entityCount: registry.entityDefinitions.length,
  };
}

/**
 * 按中文名 / itemId 检索物品。
 *
 * 玩家通常只会说中文名（「灼铜块」），偶尔记得 ID；两者都要能命中。
 */
export function searchItems(
  query: string,
  registry: RegistryContract,
  index: ProductionPlanningIndex,
  limit = 12,
): CatalogItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return [];

  const scored: { item: ItemDefinition; score: number }[] = [];
  for (const item of registry.itemDefinitions) {
    const name = itemName(item).toLowerCase();
    const id = item.id.toLowerCase();
    let score = -1;

    if (name === needle) score = 100;
    else if (id === needle) score = 95;
    else if (name.includes(needle)) score = 80 - (name.length - needle.length);
    else if (id.includes(needle)) score = 60 - (id.length - needle.length);

    if (score >= 0) scored.push({ item, score });
  }

  return scored
    .sort((left, right) => right.score - left.score || left.item.displayOrder - right.item.displayOrder)
    .slice(0, limit)
    .map(({ item }) => buildCatalogItem(item, index));
}

/**
 * 列出某物品的全部生产候选。
 *
 * 这是「自动选择最优配方分支」的数据基础：AI 需要看到所有可选配方才能取舍。
 */
export function getItemCandidates(
  itemId: string,
  registry: RegistryContract,
  index: ProductionPlanningIndex,
  lookup: RegistryLookup,
): CatalogCandidate[] {
  const candidates = index.candidatesByOutputItem.get(itemId) ?? [];
  // 上游 candidatesByOutputItem 是插入序，未按默认优先级排序；
  // 这里按 order 排序，保证「第一个就是求解器默认选择」，AI 才能据此推断默认行为。
  const ordered = [...candidates].sort((left, right) => left.order - right.order || left.id.localeCompare(right.id));
  // 模块候选仅在启用模块时有效；当前客户端不启用，故不展示，避免给出无法使用的选项。
  return ordered
    .filter((candidate) => candidate.sourceType !== "custom-module" && candidate.sourceType !== "recommended-module")
    .map((candidate) => toCatalogCandidate(candidate, registry, lookup));
}

function toCatalogCandidate(
  candidate: ProductionPlanningCandidate,
  registry: RegistryContract,
  lookup: RegistryLookup,
): CatalogCandidate {
  const machineId = candidate.recipeId === null
    ? ""
    : registry.recipeDefinitions.find((recipe) => recipe.id === candidate.recipeId)?.machineId ?? "";
  const machine = lookup.entityById.get(machineId);
  const nameOf = (id: string): string => {
    const item = lookup.itemById.get(id);
    return item === undefined ? id : itemName(item);
  };
  const recipeName = candidate.recipeId === null
    ? candidate.module?.name ?? candidate.id
    : resolveRegistryDisplayName(
        registry.recipeDefinitions.find((recipe) => recipe.id === candidate.recipeId)!,
        "zh-CN",
      );

  return {
    candidateId: candidate.id,
    recipeId: candidate.recipeId,
    recipeName,
    machineId,
    machineName: machine === undefined ? "" : entityName(machine),
    durationSeconds: candidate.durationSeconds,
    inputs: candidate.inputs.map((port) => ({
      itemId: port.itemId,
      name: nameOf(port.itemId),
      perMinute: roundTo(port.perMinute, 3),
    })),
    outputs: candidate.outputs.map((port) => ({
      itemId: port.itemId,
      name: nameOf(port.itemId),
      perMinute: roundTo(port.perMinute, 3),
    })),
  };
}
