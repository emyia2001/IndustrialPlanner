import { describe, expect, it } from "vitest";
import {
  filterRegistryByProgress,
  getBaseRegistry,
} from "../src/progress/filter";
import {
  PROGRESS_ENTITY_GROUPS,
  PROGRESS_VERSIONS,
  createDefaultProgressProfile,
  normalizeProgressProfile,
  resolveRecipeVersion,
} from "../src/progress/model";

const base = getBaseRegistry();

/** 全解锁档案，作为各类测试的基线。 */
const fullProfile = createDefaultProgressProfile();

describe("进度模型：版本线", () => {
  it("从配方标签解析 introduced 版本", () => {
    expect(resolveRecipeVersion(["introduced:1.7", "其他"])).toBe("1.7");
    expect(resolveRecipeVersion(["introduced:1.4"])).toBe("1.4");
    expect(resolveRecipeVersion(["普通标签"])).toBeNull();
  });

  it("忽略无法识别的版本号", () => {
    expect(resolveRecipeVersion(["introduced:9.9"])).toBeNull();
  });

  it("normalize 会丢弃非法档案并回落到默认值", () => {
    const normalized = normalizeProgressProfile({
      version: "9.9",
      entityGroups: ["basicProduction", "不存在的分组"],
      extraRecipeIds: ["a", 1, ""],
      excludedRecipeIds: null,
      includeActivityContent: "yes",
    });
    expect(normalized.version).toBe("1.7");
    expect(normalized.entityGroups).toEqual(["basicProduction"]);
    expect(normalized.extraRecipeIds).toEqual(["a"]);
    expect(normalized.excludedRecipeIds).toEqual([]);
    expect(normalized.includeActivityContent).toBe(false);
  });

  it("全部版本号都能被 normalize 接受", () => {
    for (const version of PROGRESS_VERSIONS) {
      expect(normalizeProgressProfile({ version }).version).toBe(version);
    }
  });
});

describe("进度过滤：配方可见性", () => {
  it("全解锁档案保留绝大部分配方", () => {
    const result = filterRegistryByProgress(base, fullProfile);
    // 少量 ToolboxHidden 等配方本就不会进入求解索引，这里只断言主体都在。
    expect(result.recipeCount).toBeGreaterThan(result.totalRecipeCount * 0.9);
  });

  it("限制版本会排除更高版本的配方", () => {
    const oldest = filterRegistryByProgress(base, { ...fullProfile, version: "1.0" });
    const latest = filterRegistryByProgress(base, fullProfile);
    expect(oldest.recipeCount).toBeLessThan(latest.recipeCount);
  });

  it("关闭设备分组会显著减少可用配方", () => {
    const narrowed = filterRegistryByProgress(base, {
      ...fullProfile,
      entityGroups: ["basicProduction"],
    });
    expect(narrowed.recipeCount).toBeLessThan(filterRegistryByProgress(base, fullProfile).recipeCount);
    expect(narrowed.entityCount).toBeLessThan(base.entityDefinitions.length);
  });

  it("显式排除优先于一切", () => {
    const anyRecipe = base.recipeDefinitions[0]!;
    const result = filterRegistryByProgress(base, {
      ...fullProfile,
      excludedRecipeIds: [anyRecipe.id],
    });
    expect(result.registry.recipeDefinitions.some((recipe) => recipe.id === anyRecipe.id)).toBe(false);
  });

  it("显式解锁可以绕过版本与分组限制", () => {
    // 找一条高版本配方，把进度压到 1.0 后仅显式解锁它。
    const highVersionRecipe = base.recipeDefinitions.find(
      (recipe) => resolveRecipeVersion(recipe.tags) === "1.7",
    );
    expect(highVersionRecipe).toBeDefined();
    const result = filterRegistryByProgress(base, {
      version: "1.0",
      entityGroups: [],
      extraRecipeIds: [highVersionRecipe!.id],
      excludedRecipeIds: [],
      includeActivityContent: false,
    });
    expect(result.registry.recipeDefinitions.some((recipe) => recipe.id === highVersionRecipe!.id)).toBe(true);
  });

  it("每个分组都能单独构建出可用注册表", () => {
    for (const group of PROGRESS_ENTITY_GROUPS) {
      const result = filterRegistryByProgress(base, { ...fullProfile, entityGroups: [group] });
      expect(result.registry.recipeDefinitions.length).toBeGreaterThanOrEqual(0);
      expect(result.registry.entityDefinitions.length).toBeGreaterThan(0);
    }
  });
});

describe("进度过滤：可生产性真实下降", () => {
  it("缺少高级制造时，灼铜块不再可生产", () => {
    const filtered = filterRegistryByProgress(base, {
      ...fullProfile,
      entityGroups: ["basicProduction", "resourcePower", "warehouse"],
    });
    const producers = filtered.registry.recipeDefinitions.filter((recipe) =>
      recipe.outputs.some((output) => output.itemId === "item_copper_enr2"),
    );
    expect(producers.length).toBe(0);
  });

  it("全解锁时灼铜块有生产配方", () => {
    const filtered = filterRegistryByProgress(base, fullProfile);
    const producers = filtered.registry.recipeDefinitions.filter((recipe) =>
      recipe.outputs.some((output) => output.itemId === "item_copper_enr2"),
    );
    expect(producers.length).toBeGreaterThan(0);
  });
});
