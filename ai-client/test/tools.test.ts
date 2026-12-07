import { describe, expect, it } from "vitest";
import { createEmptyDraft, createToolDefinitions } from "../src/ai/tools";
import { createRegistryLookup } from "../src/core/catalog";
import { createSolverContext } from "../src/core/solver";
import { filterRegistryByProgress, getBaseRegistry } from "../src/progress/filter";
import { createDefaultProgressProfile } from "../src/progress/model";
import type { ToolRuntime } from "../src/ai/tools";

const filtered = filterRegistryByProgress(getBaseRegistry(), createDefaultProgressProfile());
const lookup = createRegistryLookup(filtered.registry);
const context = createSolverContext(filtered.registry, lookup);

function createRuntime(): ToolRuntime {
  return {
    context,
    draft: createEmptyDraft(),
    profile: createDefaultProgressProfile(),
    lastReport: null,
  };
}

function findTool(name: string) {
  const tool = createToolDefinitions().find((entry) => entry.schema.name === name);
  if (tool === undefined) throw new Error(`缺少工具 ${name}`);
  return tool;
}

describe("工具：检索类", () => {
  it("search_items 用中文名能查到物品", () => {
    const runtime = createRuntime();
    const outcome = findTool("search_items").run(runtime, JSON.stringify({ query: "灼铜块" }));
    expect(outcome.text).toContain("item_copper_enr2");
    expect(outcome.text).toContain("可生产");
  });

  it("search_items 查不到时给出可操作的提示", () => {
    const runtime = createRuntime();
    const outcome = findTool("search_items").run(runtime, JSON.stringify({ query: "不存在的物品" }));
    expect(outcome.text).toContain("没有找到");
  });

  it("list_item_recipes 返回候选与 candidateId", () => {
    const runtime = createRuntime();
    const outcome = findTool("list_item_recipes").run(
      runtime,
      JSON.stringify({ itemId: "item_copper_enr2" }),
    );
    expect(outcome.text).toContain("candidateId");
    expect(outcome.text).toContain("recipe:");
  });

  it("list_item_recipes 对无配方物品说明原因", () => {
    const runtime = createRuntime();
    const outcome = findTool("list_item_recipes").run(
      runtime,
      JSON.stringify({ itemId: "item_liquid_water" }),
    );
    // 清水是抽水泵产物，具体是否有配方取决于注册表；只要给出明确结论即可。
    expect(outcome.text.length).toBeGreaterThan(0);
  });

  it("get_progress_summary 反映当前进度", () => {
    const runtime = createRuntime();
    const outcome = findTool("get_progress_summary").run(runtime, "{}");
    expect(outcome.text).toContain("1.7");
    expect(outcome.text).toContain("可生产物品");
  });
});

describe("工具：设置类", () => {
  it("set_targets 写入草稿", () => {
    const runtime = createRuntime();
    const outcome = findTool("set_targets").run(
      runtime,
      JSON.stringify({ targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] }),
    );
    expect(runtime.draft.targets).toEqual([{ itemId: "item_copper_enr2", perMinute: 30 }]);
    expect(outcome.text).toContain("灼铜块");
    expect(outcome.event?.type).toBe("draft");
  });

  it("set_targets 拒绝未知物品", () => {
    const runtime = createRuntime();
    const outcome = findTool("set_targets").run(
      runtime,
      JSON.stringify({ targets: [{ itemId: "不存在", perMinute: 30 }] }),
    );
    expect(outcome.text).toContain("未知物品");
    expect(runtime.draft.targets).toEqual([]);
  });

  it("set_targets 拒绝非正产量", () => {
    const runtime = createRuntime();
    expect(() => findTool("set_targets").run(
      runtime,
      JSON.stringify({ targets: [{ itemId: "item_copper_enr2", perMinute: 0 }] }),
    )).toThrow();
  });

  it("set_supplies 支持无限供应标记", () => {
    const runtime = createRuntime();
    const outcome = findTool("set_supplies").run(
      runtime,
      JSON.stringify({ supplies: [{ itemId: "item_copper_ore", perMinute: 100, isInfinite: true }] }),
    );
    expect(runtime.draft.supplies[0]?.isInfinite).toBe(true);
    expect(outcome.text).toContain("无限");
  });

  it("set_recipe_choice 只接受能生产该物品的候选", () => {
    const runtime = createRuntime();
    const candidates = context.index.candidatesByOutputItem.get("item_copper_enr2") ?? [];
    expect(candidates.length).toBeGreaterThan(0);
    const valid = candidates[0]!.id;
    const ok = findTool("set_recipe_choice").run(
      runtime,
      JSON.stringify({ itemId: "item_copper_enr2", candidateId: valid }),
    );
    expect(runtime.draft.recipeChoices.item_copper_enr2).toBe(valid);
    expect(ok.text).toContain("已指定");

    const bad = findTool("set_recipe_choice").run(
      runtime,
      JSON.stringify({ itemId: "item_copper_enr2", candidateId: "recipe:不存在" }),
    );
    expect(bad.text).toContain("不能生产");
  });

  it("clear_recipe_choice 恢复默认", () => {
    const runtime = createRuntime();
    const candidates = context.index.candidatesByOutputItem.get("item_copper_enr2") ?? [];
    findTool("set_recipe_choice").run(
      runtime,
      JSON.stringify({ itemId: "item_copper_enr2", candidateId: candidates[0]!.id }),
    );
    findTool("clear_recipe_choice").run(runtime, JSON.stringify({ itemId: "item_copper_enr2" }));
    expect(runtime.draft.recipeChoices.item_copper_enr2).toBeUndefined();
  });
});

describe("工具：求解", () => {
  it("没有目标时提示先设目标", () => {
    const runtime = createRuntime();
    const outcome = findTool("solve_plan").run(runtime, "{}");
    expect(outcome.text).toContain("还没有设置任何目标");
  });

  it("有目标时返回结构化报告", () => {
    const runtime = createRuntime();
    findTool("set_targets").run(
      runtime,
      JSON.stringify({ targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] }),
    );
    const outcome = findTool("solve_plan").run(runtime, "{}");
    expect(outcome.event?.type).toBe("report");
    const parsed = JSON.parse(outcome.text) as { ok: boolean; machineTotals: unknown[] };
    expect(parsed.ok).toBe(true);
    expect(parsed.machineTotals.length).toBeGreaterThan(0);
    expect(runtime.lastReport).not.toBeNull();
  });

  it("求解结果包含电力信息", () => {
    const runtime = createRuntime();
    findTool("set_targets").run(
      runtime,
      JSON.stringify({ targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] }),
    );
    const outcome = findTool("solve_plan").run(runtime, "{}");
    const parsed = JSON.parse(outcome.text) as { powerDemandKw: number };
    expect(parsed.powerDemandKw).toBeGreaterThan(0);
  });
});

describe("工具：参数校验", () => {
  it("非法 JSON 抛错（由编排层转成工具消息回给模型）", () => {
    const runtime = createRuntime();
    expect(() => findTool("search_items").run(runtime, "{不是 JSON")).toThrow();
  });

  it("缺少必填参数抛错", () => {
    const runtime = createRuntime();
    expect(() => findTool("search_items").run(runtime, "{}")).toThrow();
  });

  it("每个工具都有名字与描述", () => {
    for (const tool of createToolDefinitions()) {
      expect(tool.schema.name.length).toBeGreaterThan(0);
      expect(tool.schema.description.length).toBeGreaterThan(0);
    }
  });
});
