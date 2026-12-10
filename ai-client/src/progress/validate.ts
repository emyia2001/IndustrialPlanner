/**
 * 进度档案一致性校验（方向 6）。
 *
 * 只做只读检查，不自动改写配方或档案：
 * - 目标在当前进度下有没有生产配方；
 * - 保存的配方选择是否引用了已被版本或分组排除的配方；
 * - 目标/供应物品是否本身就是被排除的活动物品。
 *
 * 目的是在规划前给出明确提示，而不是让求解器静默给出一个缺料方案。
 */
import type { RegistryContract } from "@/domain/registry/registry-contract";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import type { ProgressProfile } from "./model";
import { filterRegistryByProgress } from "./filter";
import { PROGRESS_VERSION_LABEL } from "./model";

export interface ProgressIssue {
  readonly kind: "target-unproducible" | "choice-excluded" | "item-excluded";
  readonly message: string;
}

export interface ProgressValidationInput {
  readonly profile: ProgressProfile;
  readonly targets: readonly { readonly itemId: string; readonly perMinute: number }[];
  readonly supplies?: readonly { readonly itemId: string }[];
  /** 已有的配方选择（itemId → candidateId / recipeId）。 */
  readonly recipeChoices?: Readonly<Record<string, string>>;
}

/**
 * 校验一组规划输入是否与进度档案一致。
 *
 * 返回空数组表示没有发现问题；所有 message 都可以直接展示给玩家。
 */
export function validateAgainstProgress(
  base: RegistryContract,
  input: ProgressValidationInput,
): ProgressIssue[] {
  const filtered = filterRegistryByProgress(base, input.profile);
  const issues: ProgressIssue[] = [];
  const itemById = new Map(base.itemDefinitions.map((item) => [item.id, item]));
  const allowedRecipes = new Set(filtered.registry.recipeDefinitions.map((recipe) => recipe.id));
  const baseRecipeIds = new Set(base.recipeDefinitions.map((recipe) => recipe.id));

  const nameOfItem = (itemId: string): string => {
    const item = itemById.get(itemId);
    return item === undefined ? itemId : resolveRegistryDisplayName(item, "zh-CN");
  };

  for (const target of input.targets) {
    const producers = filtered.registry.recipeDefinitions.filter((recipe) =>
      recipe.outputs.some((output) => output.itemId === target.itemId));
    if (producers.length > 0) continue;
    // 区分「本来就没有配方（一级原料）」和「被进度挡掉了」。
    const baseProducers = base.recipeDefinitions.filter((recipe) =>
      recipe.outputs.some((output) => output.itemId === target.itemId));
    if (baseProducers.length === 0) {
      issues.push({
        kind: "target-unproducible",
        message: `${nameOfItem(target.itemId)} 没有生产配方，只能作为外部供应。`,
      });
    } else {
      issues.push({
        kind: "target-unproducible",
        message: `${nameOfItem(target.itemId)} 在当前进度（${PROGRESS_VERSION_LABEL[input.profile.version]}）下造不出来，`
          + `需要解锁相关设备或更高版本。`,
      });
    }
  }

  for (const supply of input.supplies ?? []) {
    if (!filtered.registry.itemDefinitions.some((item) => item.id === supply.itemId)) {
      issues.push({
        kind: "item-excluded",
        message: `外部供应 ${nameOfItem(supply.itemId)} 在当前进度下不可用。`,
      });
    }
  }

  for (const [itemId, choice] of Object.entries(input.recipeChoices ?? {})) {
    // 候选 ID 可能是 recipe:xxx / probability:xxx / module:xxx，这里只校验配方前缀。
    const recipeId = choice.startsWith("recipe:")
      ? choice.slice("recipe:".length)
      : choice.startsWith("probability:")
        ? choice.slice("probability:".length)
        : choice;
    if (!baseRecipeIds.has(recipeId)) continue;
    if (allowedRecipes.has(recipeId)) continue;
    issues.push({
      kind: "choice-excluded",
      message: `${nameOfItem(itemId)} 指定的配方在当前进度下不可用，将回退到默认选择。`,
    });
  }

  return issues;
}
