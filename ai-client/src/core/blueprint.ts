/**
 * 蓝图生成驱动。
 *
 * 规划只回答「需要多少台设备」，蓝图才回答「摆在哪里」。
 * 后者由上游 EDA 求解器完成，是耗时操作，因此默认不触发，
 * 由玩家在界面上显式请求。
 *
 * 这里只负责把当前草稿整理成上游 readPlanningInput 认识的形状，
 * 并调用官方入口产出蓝图文件；不修改上游任何代码。
 */
import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { BlueprintDocument } from "@/domain/document/blueprint-document";
import { createRegistryContract } from "@/registry";
import { readPlanningInput } from "@/scripts/eda/planning-input";
import { runPlannerBatch } from "@/scripts/eda/planner-runner";
import { filterRegistryByProgress, getBaseRegistry } from "../progress/filter";
import type { ProgressProfile } from "../progress/model";
import type { PlanRequest } from "../core/solver";

export interface BlueprintRequest {
  readonly planRequest: PlanRequest;
  readonly profile: ProgressProfile;
  /** 单次尝试的候选预算；越大越可能找到更小面积，耗时也越长。 */
  readonly attempts?: number;
  /** 期望面积上限，命中后提前结束。 */
  readonly width?: number;
  readonly height?: number;
}

export interface BlueprintResult {
  readonly ok: boolean;
  readonly blueprint: BlueprintDocument | null;
  /** 蓝图与报告的落盘目录，便于玩家直接取用。 */
  readonly artifactPath: string | null;
  readonly attempts: number;
  readonly successes: number;
  readonly elapsedMs: number;
  readonly message: string;
}

/**
 * 生成可导入上游规划器的蓝图。
 *
 * 只使用 `factorio-dense` 引擎（与上游无头入口一致），
 * 并复用上游 readPlanningInput 做输入校验与配方展开。
 */
export async function generateBlueprint(request: BlueprintRequest): Promise<BlueprintResult> {
  const startedAt = performance.now();
  const profile = request.profile;

  // readPlanningInput 会自己构建 index；这里先算一次以提前暴露进度不可行的目标。
  const filtered = filterRegistryByProgress(getBaseRegistry(), profile);
  const persistedState = {
    targets: request.planRequest.targets.map((target, index) => ({
      id: `target-${index}`,
      itemId: target.itemId,
      perMinute: target.perMinute,
    })),
    supplies: (request.planRequest.supplies ?? []).map((supply, index) => ({
      id: `supply-${index}`,
      itemId: supply.itemId,
      perMinute: supply.perMinute,
      ...(supply.isInfinite === true ? { isInfinite: true } : {}),
    })),
    displayMode: "item" as const,
    viewMode: "item" as const,
    useModules: false,
    recipeChoices: request.planRequest.recipeChoices ?? {},
    recipeChoicesDemandSignature: null,
    sourceConfig: {
      waterPolicy: "use-byproduct" as const,
      acidPolicy: "use-byproduct" as const,
      sewagePolicy: "external-supply" as const,
      waterPurifierPolicy: "disabled" as const,
      includeDeviceMinimumConsumption: "ceil" as const,
    },
    session: {
      activeScreen: "input" as const,
      flowViewport: { x: 0, y: 0, scale: 1 },
      treeScrollTop: 0,
      processExpandedItems: [],
      processViewport: { x: 0, y: 0, scale: 1 },
    },
  };

  let planningRequest;
  try {
    // 用「受限进度」对应的注册表语义生成 plan：
    // 上游 readPlanningInput 会用全量注册表重建索引，
    // 因此这里必须先把进度不可行的目标拦下来，避免产出玩家造不出的蓝图。
    const impossible = request.planRequest.targets.filter(
      (target) => (filtered.registry.recipeDefinitions.some((recipe) =>
        recipe.outputs.some((output) => output.itemId === target.itemId))) === false,
    );
    if (impossible.length > 0 && filtered.registry.recipeDefinitions.length > 0) {
      return {
        ok: false,
        blueprint: null,
        artifactPath: null,
        attempts: 0,
        successes: 0,
        elapsedMs: 0,
        message: `当前进度下无法生产：${impossible.map((target) => target.itemId).join("、")}`,
      };
    }

    planningRequest = readPlanningInput(createRegistryContract(), {
      plannerState: persistedState,
      sourceBaseId: "wuling_protocol_core",
      name: `AI 规划-${Date.now()}`,
    });
  } catch (error) {
    return {
      ok: false,
      blueprint: null,
      artifactPath: null,
      attempts: 0,
      successes: 0,
      elapsedMs: performance.now() - startedAt,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const attempts = Math.max(1, Math.min(200, Math.floor(request.attempts ?? 20)));
  const outcome = await runPlannerBatch(
    planningRequest,
    {
      engineKind: "factorio-dense",
      attempts,
      ...(request.width !== undefined && request.height !== undefined
        ? { width: request.width, height: request.height }
        : {}),
      // 单次候选限时，避免一次请求跑太久。
      candidateSeconds: 20,
      verificationSeconds: 60,
    },
  );

  const firstSuccess = outcome.records.find((record) => record.outcome === "success");
  const artifactPath = firstSuccess?.artifactPath ?? null;

  let blueprint: BlueprintDocument | null = null;
  if (artifactPath !== null) {
    try {
      const { readFile } = await import("node:fs/promises");
      blueprint = JSON.parse(await readFile(resolve(artifactPath, "blueprint.json"), "utf8")) as BlueprintDocument;
    } catch {
      // 蓝图读取失败不影响已经落盘的产物，只把结论降级。
      blueprint = null;
    }
  }

  return {
    ok: outcome.successes > 0,
    blueprint,
    artifactPath,
    attempts: outcome.attempts,
    successes: outcome.successes,
    elapsedMs: outcome.elapsedMs,
    message: outcome.successes > 0
      ? `已生成蓝图，面积 ${firstSuccess?.area ?? "?"} 格，共尝试 ${outcome.attempts} 次。`
      : `本次 ${outcome.attempts} 次尝试均未通过验收，可适当放宽面积或增大尝试次数。`,
  };
}

/**
 * 把蓝图写到用户指定目录。
 *
 * 上游把产物放在 `.temp/eda`，那里会被清理；
 * 玩家要长期保存时需要显式导出到自己的目录。
 */
export async function exportBlueprintTo(
  blueprint: BlueprintDocument,
  targetDirectory: string,
  name: string,
): Promise<string> {
  const directory = resolve(targetDirectory);
  await mkdir(directory, { recursive: true });
  const safeName = name.replace(/[^\p{L}\p{N}_.-]+/gu, "-");
  const path = resolve(directory, `${safeName}.json`);
  await writeFile(path, JSON.stringify(blueprint, null, 2), "utf8");
  return path;
}

// ── 异步任务：让界面在生成期间仍可对话 ──

export type BlueprintJobStatus = "pending" | "running" | "done" | "failed";

export interface BlueprintJob {
  readonly id: string;
  readonly createdAt: number;
  readonly request: BlueprintRequest;
  /** 由队列推进；只读视图对外暴露。 */
  status: BlueprintJobStatus;
  result: BlueprintResult | null;
  error: string | null;
}

/**
 * 单线程串行队列。
 *
 * EDA 摆位会吃满 CPU，并发跑只会互相拖慢，因此固定一次只算一个；
 * 排队中的任务按先进先出处理，界面可以立刻拿到任务 ID 去轮询进度。
 */
const jobs = new Map<string, BlueprintJob>();
const queue: string[] = [];
let workerRunning = false;
const MAX_RETAINED_JOBS = 20;

export function enqueueBlueprint(blueprintRequest: BlueprintRequest): BlueprintJob {
  const job: BlueprintJob = {
    id: `bp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    status: "pending",
    createdAt: Date.now(),
    request: blueprintRequest,
    result: null,
    error: null,
  };
  jobs.set(job.id, job);
  queue.push(job.id);
  pruneJobs();
  void drainQueue();
  return job;
}

export function getBlueprintJob(id: string): BlueprintJob | null {
  return jobs.get(id) ?? null;
}

/** 同一份规划不要重复排队：按「目标签名」去重，返回已有任务。 */
export function findActiveJobBySignature(signature: string): BlueprintJob | null {
  for (const job of jobs.values()) {
    if (job.status !== "pending" && job.status !== "running") continue;
    if (jobSignature(job.request) === signature) return job;
  }
  return null;
}

export function jobSignature(blueprintRequest: BlueprintRequest): string {
  return JSON.stringify({
    targets: blueprintRequest.planRequest.targets,
    supplies: blueprintRequest.planRequest.supplies ?? [],
    recipeChoices: blueprintRequest.planRequest.recipeChoices ?? {},
    profile: blueprintRequest.profile,
  });
}

async function drainQueue(): Promise<void> {
  if (workerRunning) return;
  workerRunning = true;
  try {
    while (queue.length > 0) {
      const id = queue.shift()!;
      const job = jobs.get(id);
      if (job === undefined) continue;
      job.status = "running";
      try {
        job.result = await generateBlueprint(job.request);
        job.status = job.result.ok ? "done" : "failed";
        if (!job.result.ok) job.error = job.result.message;
      } catch (error) {
        job.status = "failed";
        job.error = error instanceof Error ? error.message : String(error);
      }
    }
  } finally {
    workerRunning = false;
  }
}

/** 只保留最近若干任务，避免长时间运行后内存膨胀。 */
function pruneJobs(): void {
  if (jobs.size <= MAX_RETAINED_JOBS) return;
  const finished = [...jobs.values()]
    .filter((job) => job.status === "done" || job.status === "failed")
    .sort((left, right) => left.createdAt - right.createdAt);
  for (const job of finished.slice(0, jobs.size - MAX_RETAINED_JOBS)) {
    jobs.delete(job.id);
  }
}

/** 供界面查询蓝图文件的绝对路径与可访问 URL。 */
export function blueprintFileUrl(artifactPath: string): string {
  // artifactPath 形如 <cwd>/.temp/eda/success/<dir>/blueprint.json，
  // 服务端以 /artifacts/<dir>/blueprint.json 暴露。
  const marker = `${resolve(".temp/eda/success")}/`;
  const index = artifactPath.indexOf(marker);
  if (index < 0) return "";
  const rest = artifactPath.slice(index + marker.length);
  return `/artifacts/${rest.split("/").map(encodeURIComponent).join("/")}`;
}
