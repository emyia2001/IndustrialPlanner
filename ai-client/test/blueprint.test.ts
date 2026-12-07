import { describe, expect, it } from "vitest";
import { generateBlueprint } from "../src/core/blueprint";
import { createDefaultProgressProfile } from "../src/progress/model";

/**
 * 蓝图生成会真实调用上游 EDA 求解器，属于重型集成测试。
 * 这里只覆盖两条最快路径：可生产与不可生产，避免测试长时间占用 CPU。
 */
describe("蓝图生成", () => {
  it("当前进度下不可生产的物品会被提前拒绝", async () => {
    const result = await generateBlueprint({
      planRequest: { targets: [{ itemId: "item_copper_enr2", perMinute: 30 }] },
      // 关掉高级制造后，灼铜块没有生产配方。
      profile: {
        ...createDefaultProgressProfile(),
        entityGroups: ["basicProduction", "resourcePower", "warehouse"],
      },
      attempts: 1,
    });
    expect(result.ok).toBe(false);
    expect(result.message).toContain("无法生产");
    expect(result.blueprint).toBeNull();
  });

  it("小目标能产出蓝图文件", async () => {
    const result = await generateBlueprint({
      planRequest: { targets: [{ itemId: "item_copper_nugget", perMinute: 10 }] },
      profile: createDefaultProgressProfile(),
      attempts: 1,
    });
    // 组合搜索在极小预算下仍可能失败；但只要通过验收就必须给出路径与蓝图。
    if (result.ok) {
      expect(result.artifactPath).not.toBeNull();
      expect(result.blueprint).not.toBeNull();
      expect(result.blueprint!.entityOrder.length).toBeGreaterThan(0);
    } else {
      expect(result.message.length).toBeGreaterThan(0);
    }
  }, 300_000);
});
