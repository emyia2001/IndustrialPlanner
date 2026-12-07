/**
 * 发展进度模型。
 *
 * 上游没有任何「解锁」概念，只有三类可用线索：
 * - 配方 `introduced:<版本>` 标签（1.4 / 1.6 / 1.7），代码未消费，是天然的版本进度；
 * - 实体 `uiGroup`（基础生产 / 高级制造 / 农业 / 物流 / 电力 …）；
 * - 物品 `自然资源` / `农作物` / `畜产` 等标签。
 *
 * 这里把线索收敛成一份「已解锁」白名单。未解锁的配方不会进入求解索引，
 * 因此 AI 无法规划出玩家尚未拥有的设备。
 */

/** 上游配方标签中形如 `introduced:1.6` 的版本线。 */
export const PROGRESS_VERSIONS = ["1.0", "1.4", "1.6", "1.7"] as const;
export type ProgressVersion = (typeof PROGRESS_VERSIONS)[number];

export const PROGRESS_VERSION_LABEL: Record<ProgressVersion, string> = {
  "1.0": "1.0 基础内容",
  "1.4": "1.4 新增",
  "1.6": "1.6 新增",
  "1.7": "1.7 新增",
};

/** 实体分组；与上游 EntityDefinition.uiGroup 取值一致。 */
export const PROGRESS_ENTITY_GROUPS = [
  "basicProduction",
  "advancedManufacturing",
  "agriculture",
  "resourcePower",
  "beltLogistics",
  "pipeLogistics",
  "warehouse",
] as const;
export type ProgressEntityGroup = (typeof PROGRESS_ENTITY_GROUPS)[number];

export const PROGRESS_ENTITY_GROUP_LABEL: Record<ProgressEntityGroup, string> = {
  basicProduction: "基础生产",
  advancedManufacturing: "高级制造",
  agriculture: "农业种植",
  resourcePower: "资源与电力",
  beltLogistics: "传送带物流",
  pipeLogistics: "管道物流",
  warehouse: "仓储与协议核心",
};

/**
 * 进度档案。
 *
 * 默认全部解锁（版本取最新、分组取全体），玩家按需逐项关闭。
 * 也支持反向表达：只给 `versions` 上限与少量显式排除项。
 */
export interface ProgressProfile {
  /** 已解锁到的最新版本；更高版本的配方视为未解锁。 */
  readonly version: ProgressVersion;
  /** 已解锁的实体分组；未列出的分组不参与生产。 */
  readonly entityGroups: readonly ProgressEntityGroup[];
  /** 在该版本与分组基础上额外解锁的配方 ID（用于活动配方等特例）。 */
  readonly extraRecipeIds: readonly string[];
  /** 在该版本与分组基础上额外排除的配方 ID。 */
  readonly excludedRecipeIds: readonly string[];
  /** 是否包含限时活动内容。 */
  readonly includeActivityContent: boolean;
}

/**
 * 默认档案：最新版本、全部常规分组、不含限时活动内容。
 *
 * 不含活动内容与上游工具箱默认一致（`includeInactiveActivityContent = false`）。
 */
export function createDefaultProgressProfile(): ProgressProfile {
  return {
    version: PROGRESS_VERSIONS[PROGRESS_VERSIONS.length - 1]!,
    entityGroups: [...PROGRESS_ENTITY_GROUPS],
    extraRecipeIds: [],
    excludedRecipeIds: [],
    includeActivityContent: false,
  };
}

/** 容忍外部 JSON 的残缺字段，避免旧档案直接报错。 */
export function normalizeProgressProfile(value: unknown): ProgressProfile {
  if (value === null || typeof value !== "object") {
    return createDefaultProgressProfile();
  }
  const input = value as Record<string, unknown>;

  const version = PROGRESS_VERSIONS.includes(input.version as ProgressVersion)
    ? (input.version as ProgressVersion)
    : createDefaultProgressProfile().version;

  const groups = Array.isArray(input.entityGroups)
    ? PROGRESS_ENTITY_GROUPS.filter((group) => (input.entityGroups as unknown[]).includes(group))
    : [];

  return {
    version,
    entityGroups: groups,
    extraRecipeIds: stringArray(input.extraRecipeIds),
    excludedRecipeIds: stringArray(input.excludedRecipeIds),
    includeActivityContent: input.includeActivityContent === true,
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

/** 配方标签里的版本线，例如 `introduced:1.6` -> `1.6`。 */
export function resolveRecipeVersion(tags: readonly string[]): ProgressVersion | null {
  for (const tag of tags) {
    if (!tag.startsWith("introduced:")) continue;
    const version = tag.slice("introduced:".length);
    if ((PROGRESS_VERSIONS as readonly string[]).includes(version)) {
      return version as ProgressVersion;
    }
  }
  return null;
}

export function compareProgressVersions(left: ProgressVersion, right: ProgressVersion): number {
  return PROGRESS_VERSIONS.indexOf(left) - PROGRESS_VERSIONS.indexOf(right);
}
