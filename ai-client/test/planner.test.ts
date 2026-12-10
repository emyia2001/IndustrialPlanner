import { describe, expect, it } from "vitest";
import { createRegistryContract } from "@/registry";
import {
  buildProductionPlanningIndex,
  computeProductionPlan,
  type ProductionPlanningResult,
} from "@/app/shell/production-planning/production-planning-model";
import { measurePlan, scoreMetrics, compareMetrics, isFeasible, resolveObjective } from "../src/core/objectives";
import { optimizeRoutes } from "../src/core/route-optimizer";
import { decideEdaConfiguration, adjustAfterFailure, readEdaFacts } from "../src/core/eda-orchestrator";
import { proposeDecomposition } from "../src/core/decompose";
import { validateAgainstProgress } from "../src/progress/validate";
import { filterRegistryByProgress } from "../src/progress/filter";
import { createDefaultProgressProfile } from "../src/progress/model";
import { seedSignature } from "../src/core/seed-registry";
import { interpretGoal } from "../src/ai/interpret";

const registry = createRegistryContract();
const index = buildProductionPlanningIndex(registry);
const profile = createDefaultProgressProfile();
const filtered = filterRegistryByProgress(registry, profile);

const SOURCE_CONFIG = {
  waterPolicy: "use-byproduct",
  acidPolicy: "use-byproduct",
  sewagePolicy: "external-supply",
  waterPurifierPolicy: "disabled",
  includeDeviceMinimumConsumption: "fractional",
} as const;

function solve(itemId: string, perMinute: number): ProductionPlanningResult {
  return computeProductionPlan({
    targets: [{ id: "t", itemId, perMinute }],
    supplies: [],
    infiniteItemIds: new Set(),
    recipeChoices: new Map(),
    sourceConfig: SOURCE_CONFIG,
  }, index);
}

describe("目标函数", () => {
  it("指标从求解结果正确提取", () => {
    const metrics = measurePlan(solve("item_copper_nugget", 10), registry, index);
    expect(metrics.powerKw).toBeGreaterThan(0);
    expect(metrics.deviceCount).toBeGreaterThan(0);
    expect(metrics.footprint).toBeGreaterThan(0);
    expect(isFeasible(metrics)).toBe(true);
  });

  it("不可行方案会被重罚", () => {
    const preset = resolveObjective("balanced");
    const feasible = {
      powerKw: 100, deviceCount: 5, footprint: 50, unresolvedPerMinute: 0,
      cycleCount: 0, byproductPerMinute: 0, externalPerMinute: 0,
    };
    expect(scoreMetrics({ ...feasible, unresolvedPerMinute: 10 }, feasible, preset)).toBeGreaterThan(1e5);
  });

  it("相对变化按基线归一", () => {
    const before = {
      powerKw: 100, deviceCount: 10, footprint: 100, unresolvedPerMinute: 0,
      cycleCount: 0, byproductPerMinute: 0, externalPerMinute: 0,
    };
    const delta = compareMetrics(before, { ...before, powerKw: 50 });
    expect(delta.powerPct).toBe(-50);
    expect(delta.devicePct).toBe(0);
  });
});

describe("路线优化器", () => {
  it("能找到更省的配方并保持可行", () => {
    const result = optimizeRoutes(registry, index, {
      targets: [{ itemId: "item_copper_enr", perMinute: 30 }],
      preset: "power",
    });
    expect(result.optimized.feasible).toBe(true);
    expect(result.optimized.metrics.powerKw).toBeLessThan(result.baseline.metrics.powerKw);
    expect(result.changes.length).toBeGreaterThan(0);
    expect(result.delta.powerPct).toBeLessThan(0);
    expect(result.changes[0]!.toRecipeName.length).toBeGreaterThan(0);
  });

  it("相同种子得到相同结果", () => {
    const options = {
      targets: [{ itemId: "item_copper_bright", perMinute: 30 }],
      preset: "power" as const,
      seed: 12345,
      restarts: 1,
    };
    const first = optimizeRoutes(registry, index, options);
    const second = optimizeRoutes(registry, index, options);
    expect(first.optimized.choices).toEqual(second.optimized.choices);
    expect(first.optimized.metrics.powerKw).toBe(second.optimized.metrics.powerKw);
  });

  it("无多路线的目标不会凭空改动", () => {
    const result = optimizeRoutes(registry, index, {
      targets: [{ itemId: "item_copper_nugget", perMinute: 10 }],
      preset: "power",
    });
    expect(result.changes.length).toBe(0);
    expect(result.improved).toBe(false);
  });

  it("硬约束会阻止更耗电的方案", () => {
    const baseline = optimizeRoutes(registry, index, {
      targets: [{ itemId: "item_copper_enr", perMinute: 30 }],
      preset: "power",
    });
    const constrained = optimizeRoutes(registry, index, {
      targets: [{ itemId: "item_copper_enr", perMinute: 30 }],
      preset: "power",
      constraints: { maxPowerKw: baseline.baseline.metrics.powerKw },
    });
    expect(constrained.optimized.metrics.powerKw).toBeLessThanOrEqual(
      baseline.baseline.metrics.powerKw + 0.01,
    );
  });
});

describe("EDA 预算编排", () => {
  const facts = { deviceArea: 400, deviceCount: 40, hasByproducts: true, hasPlants: false, hasFluid: true };

  it("快速模式放面积、减尝试", () => {
    const quick = decideEdaConfiguration(facts, { mode: "quick" });
    const compact = decideEdaConfiguration(facts, { mode: "compact" });
    expect(quick.plannerOptions.initialArea!).toBeGreaterThan(facts.deviceArea);
    expect(quick.batchOptions.attempts).toBeLessThan(compact.batchOptions.attempts);
  });

  it("紧凑模式设置面积目标", () => {
    expect(decideEdaConfiguration(facts, { mode: "compact" }).plannerOptions.stopAreaBelow).toBeDefined();
  });

  it("小产线不设不可达的面积目标", () => {
    const small = { deviceArea: 12, deviceCount: 2, hasByproducts: false, hasPlants: false, hasFluid: false };
    expect(decideEdaConfiguration(small, { mode: "compact" }).plannerOptions.stopAreaBelow).toBeUndefined();
  });

  it("副产物存在时按输出处理", () => {
    expect(decideEdaConfiguration(facts, { mode: "balanced" }).plannerOptions.byproducts).toBe("output");
  });

  it("失败调整能放宽面积", () => {
    const decision = decideEdaConfiguration(facts, { mode: "balanced" });
    const adjusted = adjustAfterFailure(decision, { kind: "no-solution", attempts: 10, successes: 0 });
    expect(adjusted.decision.plannerOptions.initialArea!).toBeGreaterThan(decision.plannerOptions.initialArea!);
    expect(adjusted.reason).toContain("起始面积");
  });

  it("能从求解结果读出设备规模", () => {
    const read = readEdaFacts(solve("item_copper_nugget", 10), registry);
    expect(read.deviceArea).toBeGreaterThan(0);
    expect(read.deviceCount).toBeGreaterThan(0);
  });
});

describe("拆解建议", () => {
  it("小产线不建议拆解", () => {
    const proposal = proposeDecomposition(solve("item_copper_nugget", 10), registry, index);
    expect(proposal.candidates.length).toBe(0);
    expect(proposal.note.length).toBeGreaterThan(0);
  });

  it("大产线能给出子产线候选", () => {
    const proposal = proposeDecomposition(solve("item_copper_enr", 30), registry, index, { minShare: 0.05 });
    expect(proposal.totalArea).toBeGreaterThan(0);
    for (const candidate of proposal.candidates) {
      expect(candidate.share).toBeGreaterThan(0);
      expect(candidate.estimatedSaving).toBeGreaterThanOrEqual(0);
    }
  });
});

describe("进度一致性校验", () => {
  it("全解锁下没有提示", () => {
    expect(validateAgainstProgress(registry, {
      profile,
      targets: [{ itemId: "item_copper_nugget", perMinute: 10 }],
    })).toEqual([]);
  });

  it("关掉高级制造后提示目标造不出来", () => {
    const narrowed = {
      ...profile,
      entityGroups: ["basicProduction", "resourcePower", "warehouse"] as never[],
    };
    const issues = validateAgainstProgress(registry, {
      profile: narrowed,
      targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
    });
    expect(issues.some((issue) => issue.kind === "target-unproducible")).toBe(true);
    expect(issues[0]!.message).toContain("当前进度");
  });
});

describe("种子签名", () => {
  it("目标顺序不影响签名", () => {
    const a = seedSignature({ targets: [{ itemId: "a", perMinute: 10 }, { itemId: "b", perMinute: 5 }] });
    const b = seedSignature({ targets: [{ itemId: "b", perMinute: 5 }, { itemId: "a", perMinute: 10 }] });
    expect(a).toBe(b);
  });

  it("配方选择变化会改变签名", () => {
    const a = seedSignature({ targets: [{ itemId: "a", perMinute: 10 }] });
    const b = seedSignature({ targets: [{ itemId: "a", perMinute: 10 }], recipeChoices: { a: "recipe:x" } });
    expect(a).not.toBe(b);
  });
});

describe("本地规则解析", () => {
  it("识别「每分钟 30 个」写法", async () => {
    const outcome = await interpretGoal({
      text: "帮我规划每分钟30个赫铜块",
      registry: filtered.registry,
      index,
      provider: null,
    });
    expect(outcome.spec.source).toBe("fallback");
    expect(outcome.spec.targets[0]?.itemId).toBe("item_copper_enr");
    expect(outcome.spec.targets[0]?.perMinute).toBe(30);
  });

  it("识别省电取向", async () => {
    const outcome = await interpretGoal({
      text: "每分钟10个赤铜块，尽量省电",
      registry: filtered.registry,
      index,
      provider: null,
    });
    expect(outcome.spec.objective).toBe("power");
  });

  it("识别紧凑取向", async () => {
    const outcome = await interpretGoal({
      text: "每分钟10个赤铜块，紧凑一点",
      registry: filtered.registry,
      index,
      provider: null,
    });
    expect(outcome.spec.edaMode).toBe("compact");
  });

  it("无法识别时抛出可读提示", async () => {
    await expect(interpretGoal({
      text: "随便来点",
      registry: filtered.registry,
      index,
      provider: null,
    })).rejects.toThrow(/没能从这句话里识别/);
  });
});
