/**
 * 蓝图生成驱动。
 *
 * 规划只回答「需要多少台设备」，蓝图才回答「摆在哪里」。
 * 摆位由上游 EDA 求解器完成，是重计算，所以走异步队列。
 *
 * 本模块负责三件事，全部不改上游代码：
 * 1. 把配方选择与目标整理成上游 readPlanningInput 认识的形状；
 * 2. 按目标规模与用户意图决定搜索预算（方向 2）；
 * 3. 成功后排布种子入库，下次同目标自动复用（方向 3）。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { BlueprintDocument } from "@/domain/document/blueprint-document";
import type { RegistryContract } from "@/domain/registry/registry-contract";
import { createRegistryContract } from "@/registry";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import { readPlanningInput } from "@/scripts/eda/planning-input";
import { PlannerBatchSession, runPlannerBatch, type PlannerAttemptRecord } from "@/scripts/eda/planner-runner";
import type { PlannerSearchSeed } from "@/blueprint-planner/search-seed";
import { filterRegistryByProgress, getBaseRegistry } from "../progress/filter";
import type { ProgressProfile } from "../progress/model";
import type { PlanRequest } from "../core/solver";
import {
  adjustAfterFailure,
  decideEdaConfiguration,
  readEdaFactsFromPlan,
  type EdaDecision,
  type EdaMode,
} from "./eda-orchestrator";
import { loadSeed, rememberSeed, seedSignature } from "./seed-registry";

export interface BlueprintRequest {
  readonly planRequest: PlanRequest;
  readonly profile: ProgressProfile;
  /** 速度与紧凑度取向；省略为 balanced。 */
  readonly edaMode?: EdaMode;
  /** 是否复用已沉淀的搜索种子；默认开启。 */
  readonly useSeed?: boolean;
  /** 失败后是否自动调整参数重试一次；默认开启。 */
  readonly autoRetry?: boolean;
  /** 手动覆盖尝试次数（调试用）。 */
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
  /** 本轮实际采用的搜索参数与依据。 */
  readonly decision: EdaDecision | null;
  /** 是否复用了历史种子。 */
  readonly seedReused: boolean;
  /** 失败重试时给出的调整说明。 */
  readonly retryReason: string | null;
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

  // 先按进度过滤一次，提前拦下当前进度造不出来的目标。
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
    // 进度不可行的目标提前拒绝，避免产出玩家造不出的蓝图。
    const impossible = request.planRequest.targets.filter(
      (target) => !filtered.registry.recipeDefinitions.some((recipe) =>
        recipe.outputs.some((output) => output.itemId === target.itemId)),
    );
    if (impossible.length > 0 && filtered.registry.recipeDefinitions.length > 0) {
      return failureResult(
        `当前进度下无法生产：${impossible.map((target) => target.itemId).join("、")}`,
        0,
      );
    }

    // 方案名会进入上游的 requestKey 指纹。用时间戳会导致每次请求指纹都不同，
    // 种子永远匹配不上，因此这里按目标生成稳定名称。
    const planName = buildStablePlanName(request, filtered.registry);
    planningRequest = readPlanningInput(createRegistryContract(), {
      plannerState: persistedState,
      sourceBaseId: "wuling_protocol_core",
      name: planName,
    });
  } catch (error) {
    return failureResult(error instanceof Error ? error.message : String(error), performance.now() - startedAt);
  }

  // 方向 2：按设备规模与取向决定搜索预算。
  const facts = readEdaFactsFromPlan(planningRequest.plan, createRegistryContract());
  let decision = decideEdaConfiguration(facts, { mode: request.edaMode ?? "balanced" });
  if (request.attempts !== undefined) {
    decision = {
      ...decision,
      batchOptions: { ...decision.batchOptions, attempts: Math.max(1, Math.floor(request.attempts)) },
    };
  }

  // 方向 3：同目标命中历史种子时直接热启动。
  const signature = seedSignature({
    targets: request.planRequest.targets,
    recipeChoices: request.planRequest.recipeChoices,
    sourceBaseId: planningRequest.plan.sourceBaseId,
  });
  let seed: PlannerSearchSeed | undefined;
  let seedReused = false;
  if (request.useSeed !== false) {
    const stored = await loadSeed(signature);
    if (stored !== null) {
      seed = stored.seed as PlannerSearchSeed;
      seedReused = true;
    }
  }

  const runOnce = async (input: {
    readonly decision: EdaDecision;
    readonly seed: PlannerSearchSeed | undefined;
  }) => runPlannerBatch(
    planningRequest,
    {
      engineKind: "factorio-dense",
      attempts: input.decision.batchOptions.attempts,
      candidateSeconds: input.decision.batchOptions.candidateSeconds,
      verificationSeconds: input.decision.batchOptions.verificationSeconds,
      ...(input.seed === undefined ? {} : { seed: input.seed }),
      ...(request.width !== undefined && request.height !== undefined
        ? { width: request.width, height: request.height }
        : {}),
    },
  );

  /**
   * 分块执行，一旦达标就停。
   *
   * 整批跑完意味着小产线也要烧完全部尝试次数（实测 60 次要 67 秒）。
   * 改成每 4 次一批，拿到通过验收的布局就收工；紧凑模式则要求面积也达标。
   */
  const runChunked = async (input: {
    readonly decision: EdaDecision;
    readonly seed: PlannerSearchSeed | undefined;
  }): Promise<{
    readonly attempts: number;
    readonly successes: number;
    readonly elapsedMs: number;
    readonly records: readonly PlannerAttemptRecord[];
  }> => {
    const options = {
      engineKind: "factorio-dense" as const,
      attempts: 1,
      candidateSeconds: input.decision.batchOptions.candidateSeconds,
      verificationSeconds: input.decision.batchOptions.verificationSeconds,
      ...(input.seed === undefined ? {} : { seed: input.seed }),
      ...(request.width !== undefined && request.height !== undefined
        ? { width: request.width, height: request.height }
        : {}),
    };
    const totalAttempts = input.decision.batchOptions.attempts;
    const areaTarget = input.decision.plannerOptions.stopAreaBelow;
    const startedAt = performance.now();
    const records: PlannerAttemptRecord[] = [];
    let successes = 0;
    const session = new PlannerBatchSession();
    try {
      for (let done = 0; done < totalAttempts; done += CHUNK_SIZE) {
        const chunk = Math.min(CHUNK_SIZE, totalAttempts - done);
        const outcome = await runPlannerBatch(
          planningRequest,
          { ...options, attempts: chunk, startVariant: done },
          session,
        );
        for (const record of outcome.records) {
          records.push(record);
          if (record.outcome === "success") successes += 1;
        }
        const bestArea = records
          .filter((record) => record.outcome === "success")
          .reduce<number | null>((best, record) => {
            if (record.area === undefined) return best;
            return best === null || record.area < best ? record.area : best;
          }, null);
        if (successes > 0 && (areaTarget === undefined || (bestArea !== null && bestArea < areaTarget))) break;
      }
    } finally {
      await session.dispose();
    }

    return {
      attempts: records.length,
      successes,
      elapsedMs: performance.now() - startedAt,
      records,
    };
  };

  let outcome: Awaited<ReturnType<typeof runChunked>>;
  let usedSeed = seed;
  try {
    outcome = await runChunked({ decision, seed });
  } catch (error) {
    // 种子与当前请求不匹配时上游会直接抛错；退回冷启动重跑，不让用户看到失败。
    if (usedSeed !== undefined) {
      usedSeed = undefined;
      seedReused = false;
      outcome = await runChunked({ decision, seed: undefined });
    } else {
      return failureResult(error instanceof Error ? error.message : String(error), performance.now() - startedAt);
    }
  }

  // 方向 2 的失败调整：未找到解或预算耗尽时自动放宽参数再试一次。
  let retryReason: string | null = null;
  if (outcome.successes === 0 && request.autoRetry !== false) {
    const adjusted = adjustAfterFailure(decision, {
      kind: outcome.records.every((record) => record.outcome === "timeout") ? "timeout" : "no-solution",
      attempts: outcome.attempts,
      successes: outcome.successes,
    });
    retryReason = adjusted.reason;
    decision = adjusted.decision;
    outcome = await runChunked({ decision, seed: usedSeed }).catch(() => outcome);
  }

  const firstSuccess = outcome.records.find((record) => record.outcome === "success");
  const artifactPath = firstSuccess?.artifactPath ?? null;

  let blueprint: BlueprintDocument | null = null;
  if (artifactPath !== null) {
    try {
      blueprint = JSON.parse(await readFile(resolve(artifactPath, "blueprint.json"), "utf8")) as BlueprintDocument;
    } catch {
      blueprint = null;
    }
    // 方向 3：成功成果的种子入库，供同目标下次复用。
    try {
      await rememberSeed({
        signature,
        artifactPath,
        area: firstSuccess?.area ?? 0,
        summary: `${facts.deviceCount} 台设备，面积 ${firstSuccess?.area ?? "?"} 格`,
      });
    } catch {
      // 种子入库失败不影响本次结果。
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
    decision,
    seedReused,
    retryReason,
  };
}

/**
 * 生成稳定方案名。
 *
 * 同一组目标必须得到同一个名字，否则上游 requestKey 每次都变，
 * 搜索种子无法复用。名称同时作为蓝图展示名，所以用中文物品名。
 */
function buildStablePlanName(request: BlueprintRequest, registry: RegistryContract): string {
  const itemById = new Map(registry.itemDefinitions.map((item) => [item.id, item]));
  const parts = request.planRequest.targets
    .map((target) => {
      const item = itemById.get(target.itemId);
      const name = item === undefined ? target.itemId : resolveRegistryDisplayName(item, "zh-CN");
      return `${name} ${target.perMinute}/min`;
    })
    .sort();
  return `AI 规划 ${parts.join(" + ")}`;
}

function failureResult(message: string, elapsedMs: number): BlueprintResult {  return {
    ok: false,
    blueprint: null,
    artifactPath: null,
    attempts: 0,
    successes: 0,
    elapsedMs,
    message,
    decision: null,
    seedReused: false,
    retryReason: null,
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

/**
 * 分块执行粒度。
 *
 * 设成 1：每次尝试后都检查是否已达标。中等产线单次尝试可能要一分多钟，
 * 若按 4 次一批，首解成功也要白等另外三次（实测多花 250 秒）。
 */
const CHUNK_SIZE = 1;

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
    edaMode: blueprintRequest.edaMode ?? "balanced",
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
