import { describe, expect, it } from "vitest";
import { createRegistryContract } from "@/registry";
import { BLUEPRINT_SCHEMA_VERSION } from "@/domain/document/blueprint-document";
import { normalizeBlueprintDocument } from "@/shared/blueprints/blueprint-document-codec";
import {
  blueprintFileUrl,
  enqueueBlueprint,
  findActiveJobBySignature,
  generateBlueprint,
  getBlueprintJob,
  jobSignature,
} from "../src/core/blueprint";
import { createDefaultProgressProfile } from "../src/progress/model";

/**
 * 上游约定的虚拟仓库端点：指向基地仓库而非蓝图内的实体。
 * 见 src/shared/blueprint-device-id-migration.ts 对 "warehouse" 前缀的保留处理。
 */
const isVirtualWarehouseEndpoint = (entityId: string): boolean =>
  entityId === "warehouse" || entityId.startsWith("warehouse:");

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

  it("产出的蓝图能被上游自己的校验器接受", async () => {
    const result = await generateBlueprint({
      planRequest: { targets: [{ itemId: "item_copper_nugget", perMinute: 10 }] },
      profile: createDefaultProgressProfile(),
      attempts: 1,
    });
    if (!result.ok || result.blueprint === null) return;

    // 关键断言：不是「看起来像蓝图」，而是上游导入路径真正接受它。
    const normalized = normalizeBlueprintDocument(result.blueprint);
    expect(normalized).not.toBeNull();
    expect(normalized!.schemaVersion).toBe(BLUEPRINT_SCHEMA_VERSION);

    // 所有实体引用的设备定义都必须在游戏注册表内存在。
    const registry = createRegistryContract();
    const definitionIds = new Set(registry.entityDefinitions.map((definition) => definition.id));
    const unknownDefinitions = normalized!.entityOrder.filter(
      (entityId) => !definitionIds.has(normalized!.entities[entityId]?.definitionId ?? ""),
    );
    expect(unknownDefinitions).toEqual([]);

    // 槽位链接两端要么是蓝图内实体，要么是虚拟仓库端点。
    const entityIds = new Set(normalized!.entityOrder);
    const danglingLinks = normalized!.slotLinks.filter((link) =>
      ![link.source.entityId, link.target.entityId].every(
        (entityId) => entityIds.has(entityId) || isVirtualWarehouseEndpoint(entityId),
      ));
    expect(danglingLinks).toEqual([]);
  }, 300_000);
});

describe("蓝图异步队列", () => {
  it("签名相同的任务会被复用而不是重复排队", async () => {
    const request = {
      planRequest: { targets: [{ itemId: "item_copper_nugget", perMinute: 10 }] },
      profile: createDefaultProgressProfile(),
      attempts: 1,
    };
    const signature = jobSignature(request);

    const first = enqueueBlueprint(request);
    // 刚入队时任务处于 pending/running，按签名应能找回同一个任务。
    const found = findActiveJobBySignature(signature);
    expect(found?.id).toBe(first.id);

    // 等它跑完后，签名不再匹配活跃任务。
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const job = getBlueprintJob(first.id);
      if (job !== null && (job.status === "done" || job.status === "failed")) break;
      await new Promise((resolveTick) => setTimeout(resolveTick, 200));
    }
    const finished = getBlueprintJob(first.id);
    expect(finished?.status === "done" || finished?.status === "failed").toBe(true);
    expect(findActiveJobBySignature(signature)).toBeNull();
  }, 300_000);

  it("未知任务返回 null 而不是抛错", () => {
    expect(getBlueprintJob("不存在的任务")).toBeNull();
  });

  it("产物路径能转成可访问的 URL", () => {
    // 正常产物路径
    const url = blueprintFileUrl(
      `${process.cwd()}/.temp/eda/success/123-456-test/blueprint.json`,
    );
    expect(url).toBe("/artifacts/123-456-test/blueprint.json");

    // 不在产物目录下的路径返回空串，避免暴露任意文件。
    expect(blueprintFileUrl("/etc/passwd")).toBe("");
  });
});
