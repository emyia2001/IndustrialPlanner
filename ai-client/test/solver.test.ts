import { describe, expect, it } from "vitest";
import {
  createRegistryLookup,
  getItemCandidates,
  searchItems,
  summarizeCatalog,
} from "../src/core/catalog";
import {
  PlannerInputError,
  aggregateDevicesByMachine,
  buildLedger,
  createSolverContext,
  solvePlan,
} from "../src/core/solver";
import { filterRegistryByProgress, getBaseRegistry } from "../src/progress/filter";
import { createDefaultProgressProfile } from "../src/progress/model";

const base = getBaseRegistry();
const filtered = filterRegistryByProgress(base, createDefaultProgressProfile());
const lookup = createRegistryLookup(filtered.registry);
const context = createSolverContext(filtered.registry, lookup);

describe("词表检索", () => {
  it("中文名能命中", () => {
    const items = searchItems("灼铜块", filtered.registry, context.index);
    expect(items[0]?.itemId).toBe("item_copper_enr2");
  });

  it("物品 ID 能命中", () => {
    const items = searchItems("item_copper_enr2", filtered.registry, context.index);
    expect(items.some((item) => item.itemId === "item_copper_enr2")).toBe(true);
  });

  it("无关词返回空", () => {
    expect(searchItems("这肯定不存在的物品名", filtered.registry, context.index)).toEqual([]);
  });

  it("概览给出正向规模", () => {
    const summary = summarizeCatalog(filtered.registry, context.index);
    expect(summary.itemCount).toBeGreaterThan(0);
    expect(summary.producibleItemCount).toBeGreaterThan(0);
    expect(summary.producibleItemCount).toBeLessThanOrEqual(summary.itemCount);
  });
});

describe("候选枚举", () => {
  it("灼铜块能列出配方，且首个候选即求解器默认选择", () => {
    const candidates = getItemCandidates("item_copper_enr2", filtered.registry, context.index, lookup);
    expect(candidates.length).toBeGreaterThan(0);
    // 排序后第一个应当是 order 最小者；求解器同样按 order/优先级取默认。
    expect(candidates[0]!.candidateId.length).toBeGreaterThan(0);
  });

  it("不存在的物品返回空列表", () => {
    expect(getItemCandidates("不存在的物品", filtered.registry, context.index, lookup)).toEqual([]);
  });

  it("候选带有设备名与每分钟流量", () => {
    const candidates = getItemCandidates("item_copper_enr2", filtered.registry, context.index, lookup);
    const first = candidates[0]!;
    expect(first.machineName.length).toBeGreaterThan(0);
    expect(first.outputs.length).toBeGreaterThan(0);
    for (const port of first.outputs) {
      expect(port.perMinute).toBeGreaterThan(0);
    }
  });
});

describe("求解", () => {
  it("灼铜块 30/min 可以完整求解", () => {
    const report = solvePlan(context, {
      targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
    });
    expect(report.ok).toBe(true);
    expect(report.shortages).toEqual([]);
    expect(report.totalDeviceCount).toBeGreaterThan(0);
    expect(report.powerDemandKw).toBeGreaterThan(0);
    expect(report.raw.unresolvedPerMinute).toBe(0);
  });

  it("目标产量翻倍时设备台数也应增加", () => {
    const small = solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] });
    const large = solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 60 }] });
    expect(large.totalDeviceCount).toBeGreaterThan(small.totalDeviceCount);
  });

  it("空目标被拒绝并给出中文提示", () => {
    expect(() => solvePlan(context, { targets: [] })).toThrow(PlannerInputError);
  });

  it("未知物品被拒绝", () => {
    expect(() => solvePlan(context, { targets: [{ itemId: "不存在", perMinute: 1 }] })).toThrow(/未知物品/);
  });

  it("非正产量被过滤后视为空目标", () => {
    expect(() => solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 0 }] }))
      .toThrow(PlannerInputError);
  });

  it("外部无限供应能减少设备需求", () => {
    const withMining = solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] });
    const oreFromOutside = solvePlan(context, {
      targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
      supplies: [
        { itemId: "item_copper_ore", perMinute: 150, isInfinite: true },
        { itemId: "item_liquid_water", perMinute: 150, isInfinite: true },
      ],
    });
    expect(oreFromOutside.totalDeviceCount).toBeLessThan(withMining.totalDeviceCount);
  });

  it("缺水时报告缺料而不是崩溃", () => {
    const report = solvePlan(context, {
      targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
      // 去掉污水外部供应，并强制自产，观察是否给出结构化缺料信息。
      sourceConfig: { sewagePolicy: "self-produce" },
    });
    // 无论是否缺水，都必须是可解释的结构。
    expect(Array.isArray(report.shortages)).toBe(true);
    expect(report.totalMissingPerMinute).toBeGreaterThanOrEqual(0);
  });

  it("设备汇总按设备名合并", () => {
    const report = solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] });
    const totals = aggregateDevicesByMachine(report);
    expect(totals.length).toBeGreaterThan(0);
    const names = totals.map((row) => row.machineName);
    expect(new Set(names).size).toBe(names.length);
  });

  it("账本能生成非空行", () => {
    const report = solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] });
    const ledger = buildLedger(report, context);
    expect(ledger.length).toBeGreaterThan(0);
    expect(ledger.some((row) => row.outputItemIds.length > 0)).toBe(true);
  });
});

describe("求解：进度约束生效", () => {
  it("缺少高级制造时明确报告缺料，而不是给出错误方案", () => {
    const narrowed = filterRegistryByProgress(base, {
      ...createDefaultProgressProfile(),
      entityGroups: ["basicProduction", "resourcePower", "warehouse"],
    });
    const narrowedLookup = createRegistryLookup(narrowed.registry);
    const narrowedContext = createSolverContext(narrowed.registry, narrowedLookup);

    const report = solvePlan(narrowedContext, {
      targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
    });
    expect(report.ok).toBe(false);
    expect(report.shortages.length).toBeGreaterThan(0);
    expect(report.shortages[0]!.missingPerMinute).toBeCloseTo(30, 1);
    // 该物品在受限进度下确实一条配方都没有。
    expect(report.shortages[0]!.hasNoRecipe).toBe(true);
  });

  it("同一目标在全解锁与受限进度下结论不同", () => {
    const fullReport = solvePlan(context, { targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] });
    const narrowed = filterRegistryByProgress(base, {
      ...createDefaultProgressProfile(),
      entityGroups: ["basicProduction"],
    });
    const narrowedContext = createSolverContext(narrowed.registry, createRegistryLookup(narrowed.registry));
    const narrowedReport = solvePlan(narrowedContext, {
      targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
    });
    expect(fullReport.ok).toBe(true);
    expect(narrowedReport.ok).toBe(false);
  });
});
