/**
 * HTTP 服务（v2）。
 *
 * 与 v1 的差别：不再暴露「AI 逐步调工具」的多轮对话，而是一条直线：
 *   自然语言 → 解析成 GoalSpec → 路线优化 → （可选）排布 → 解释
 *
 * 除了解析和解释这两步会调用模型，其余全部是确定性算法。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { filterRegistryByProgress, getBaseRegistry } from "../progress/filter";
import { normalizeProgressProfile, type ProgressProfile } from "../progress/model";
import { resolveRegistryDisplayName } from "@/shared/i18n";
import {
  createRegistryLookup,
  searchItems,
  summarizeCatalog,
} from "../core/catalog";
import {
  PlannerInputError,
  buildPlanReport,
  createSolverContext,
  type PlanRequest,
} from "../core/solver";
import { optimizeRoutes, type OptimizeOptions } from "../core/route-optimizer";
import { OBJECTIVE_PRESETS, type ObjectivePresetId } from "../core/objectives";
import {
  decideEdaConfiguration,
  readEdaFacts,
  type EdaMode,
} from "../core/eda-orchestrator";
import {
  blueprintFileUrl,
  enqueueBlueprint,
  findActiveJobBySignature,
  getBlueprintJob,
  jobSignature,
} from "../core/blueprint";
import { seedStats } from "../core/seed-registry";
import { proposeDecomposition } from "../core/decompose";
import { validateAgainstProgress } from "../progress/validate";
import { interpretGoal } from "../ai/interpret";
import { explainPlan } from "../ai/explain";
import type { ProviderConfig } from "../ai/provider";
import type { GoalSpec } from "../ai/spec";

const PORT = Number(process.env.AI_CLIENT_PORT ?? 5180);
const WEB_DIR = resolve(fileURLToPath(new URL("../web", import.meta.url)));

export interface ServerContext {
  readonly profile: ProgressProfile;
  readonly registry: ReturnType<typeof filterRegistryByProgress>["registry"];
  readonly lookup: ReturnType<typeof createRegistryLookup>;
  readonly solver: ReturnType<typeof createSolverContext>;
}

let cache: { signature: string; context: ServerContext } | null = null;

function resolveContext(profile: ProgressProfile): ServerContext {
  const signature = JSON.stringify(profile);
  if (cache?.signature === signature) return cache.context;
  const base = getBaseRegistry();
  const filtered = filterRegistryByProgress(base, profile);
  const lookup = createRegistryLookup(filtered.registry);
  const context: ServerContext = {
    profile,
    registry: filtered.registry,
    lookup,
    solver: createSolverContext(filtered.registry, lookup),
  };
  cache = { signature, context };
  return context;
}

export function startServer(): void {
  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      if (response.headersSent) {
        response.end();
        return;
      }
      const status = error instanceof PlannerInputError ? 400 : 500;
      sendJson(response, status, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  server.listen(PORT, () => {
    console.log(`终末地 AI 规划客户端已启动：http://127.0.0.1:${PORT}`);
  });
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (url.pathname === "/api/config" && request.method === "GET") return handleConfig(response);
  if (url.pathname === "/api/progress" && request.method === "GET") {
    const context = cacheContext();
    return sendJson(response, 200, {
      profile: context.profile,
      summary: summarizeCatalog(context.registry, context.solver.index),
      viewerBase: resolveViewerBase(),
    });
  }
  if (url.pathname === "/api/progress" && request.method === "POST") return handleSetProgress(request, response);
  if (url.pathname === "/api/catalog/search" && request.method === "POST") return handleSearch(request, response);
  if (url.pathname === "/api/plan" && request.method === "POST") return handlePlan(request, response);
  if (url.pathname === "/api/plan/decompose" && request.method === "POST") {
    return handleDecompose(request, response);
  }
  if (url.pathname.startsWith("/api/blueprint/job/") && request.method === "GET") {
    return handleBlueprintJob(url.pathname.slice("/api/blueprint/job/".length), response);
  }
  if (url.pathname.startsWith("/artifacts/")) return serveArtifact(url.pathname, response);
  if (url.pathname.startsWith("/api/")) return sendJson(response, 404, { error: "未知接口" });

  return serveStatic(url.pathname, response);
}

function cacheContext(): ServerContext {
  return cache?.context ?? resolveContext(normalizeProgressProfile(undefined));
}

async function handleConfig(response: ServerResponse): Promise<void> {
  const seeds = await seedStats().catch(() => ({ count: 0, averageArea: 0 }));
  sendJson(response, 200, {
    viewerBase: resolveViewerBase(),
    objectives: Object.values(OBJECTIVE_PRESETS).map((preset) => ({
      id: preset.id,
      label: preset.label,
      description: preset.description,
    })),
    edaModes: [
      { id: "quick", label: "快速出图", description: "接受更大面积，优先拿到可用布局" },
      { id: "balanced", label: "平衡", description: "按默认预算搜索" },
      { id: "compact", label: "紧凑省地", description: "多花时间压缩面积" },
    ],
    seeds,
  });
}

async function handleSetProgress(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const profile = normalizeProgressProfile(body.profile);
  const context = resolveContext(profile);
  sendJson(response, 200, {
    profile: context.profile,
    summary: summarizeCatalog(context.registry, context.solver.index),
    viewerBase: resolveViewerBase(),
  });
}

async function handleSearch(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));
  const query = typeof body.query === "string" ? body.query : "";
  sendJson(response, 200, {
    items: searchItems(query, context.registry, context.solver.index, 20),
  });
}

/**
 * 一站式规划。
 *
 * 解析与解释是可选增强：没给 Key 时前者走本地规则、后者走模板，
 * 路线优化与排布始终可用。
 */
async function handlePlan(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));
  const provider = readProvider(body.ai);

  const explicitTargets = readTargets(body.targets);
  let spec: GoalSpec;
  let warnings: string[] = [];

  if (explicitTargets.length > 0) {
    spec = {
      targets: explicitTargets,
      supplies: readSupplies(body.supplies),
      objective: readObjective(body.objective) ?? "balanced",
      edaMode: readEdaMode(body.edaMode) ?? "balanced",
      constraints: readConstraints(body.constraints),
      source: "explicit",
      notes: "",
    };
  } else {
    const text = typeof body.text === "string" ? body.text : "";
    if (text.trim().length === 0) throw new PlannerInputError("请提供目标物品，或用自然语言描述需求。");
    const interpreted = await interpretGoal({
      text,
      registry: context.registry,
      index: context.solver.index,
      provider,
    });
    spec = {
      ...interpreted.spec,
      // 请求里显式给的取向优先于模型解析结果。
      objective: readObjective(body.objective) ?? interpreted.spec.objective,
      edaMode: readEdaMode(body.edaMode) ?? interpreted.spec.edaMode,
    };
    warnings = [...interpreted.warnings];
  }

  if (spec.targets.length === 0) throw new PlannerInputError("没有解析出有效目标。");

  // 方向 6：进度一致性校验，只提示不改写。
  const progressIssues = validateAgainstProgress(getBaseRegistry(), {
    profile: context.profile,
    targets: spec.targets,
    supplies: spec.supplies,
    recipeChoices: {},
  });
  warnings = [...warnings, ...progressIssues.map((issue) => issue.message)];


  // 方向 1：路线优化。需要出图时排除 EDA 无法导出的环境转化路线。
  const requireEdaCompatible = body.withBlueprint === true;
  const optimizeOptions: OptimizeOptions = {
    targets: spec.targets,
    supplies: spec.supplies,
    preset: spec.objective,
    constraints: spec.constraints,
    requireEdaCompatible,
  };
  const optimized = optimizeRoutes(context.registry, context.solver.index, optimizeOptions);
  if (requireEdaCompatible && !optimized.edaCompatible) {
    warnings.push("这条产线在当前进度下只能用环境转化配方，EDA 无法导出蓝图；已保留规划结果但不排布。");
  }

  /**
   * 出图约束的代价说明。
   *
   * 环境转化路线往往更省电，但 EDA 无法导出。这里额外算一次不受限的方案，
   * 把「为了出图多花多少」明确告诉玩家，而不是让他以为优化没效果。
   */
  let edaTradeoff: { readonly powerPct: number; readonly note: string } | null = null;
  if (requireEdaCompatible) {
    const unconstrained = optimizeRoutes(context.registry, context.solver.index, {
      ...optimizeOptions,
      requireEdaCompatible: false,
    });
    if (
      unconstrained.optimized.feasible
      && optimized.optimized.feasible
      && optimized.optimized.metrics.powerKw > 1
      && unconstrained.optimized.metrics.powerKw < optimized.optimized.metrics.powerKw * 0.98
    ) {
      const extra = (optimized.optimized.metrics.powerKw / unconstrained.optimized.metrics.powerKw - 1) * 100;
      edaTradeoff = {
        powerPct: Math.round(extra * 10) / 10,
        note: `为支持出图已排除环境转化路线；若只看规划，整链还能再省 ${extra.toFixed(1)}% 功率。`,
      };
      warnings.push(edaTradeoff.note);
    }
  }

  // 用优化后的配方直接生成可读报告（缺料、副产物、循环）。
  const report = buildPlanReport(context.solver, optimized.optimized.result);
  const issues = {
    shortages: report.shortages.map((shortage) => ({
      name: shortage.name,
      missingPerMinute: shortage.missingPerMinute,
      hasNoRecipe: shortage.hasNoRecipe,
    })),
    surpluses: report.surpluses.map((surplus) => ({ name: surplus.name, perMinute: surplus.perMinute })),
    cycles: report.cycles.map((cycle) => cycle.message),
  };

  // 方向 2：给出本次排布将要使用的参数。
  const facts = readEdaFacts(optimized.optimized.result, context.registry);
  const eda = decideEdaConfiguration(facts, { mode: spec.edaMode });

  // 方向 3：排布任务入队（可选）。同签名任务会被复用。
  let blueprintJobId: string | null = null;
  if (body.withBlueprint === true && optimized.edaCompatible) {
    const planRequest: PlanRequest = {
      targets: spec.targets,
      supplies: spec.supplies.map((supply) => ({
        itemId: supply.itemId,
        perMinute: supply.perMinute,
        ...(supply.isInfinite ? { isInfinite: true } : {}),
      })),
      recipeChoices: optimized.optimized.choices,
    };
    const blueprintRequest = {
      planRequest,
      profile: context.profile,
      edaMode: spec.edaMode,
    };
    const existing = findActiveJobBySignature(jobSignature(blueprintRequest));
    blueprintJobId = (existing ?? enqueueBlueprint(blueprintRequest)).id;
  }

  // 方向 4：解释。模型可用时改写，否则用模板。
  const nameOf = (itemId: string): string => {
    const item = context.lookup.itemById.get(itemId);
    return item === undefined ? itemId : resolveRegistryDisplayName(item, "zh-CN");
  };
  const explanation = await explainPlan({
    facts: {
      spec,
      baseline: optimized.baseline.metrics,
      optimized: optimized.optimized.metrics,
      delta: optimized.delta,
      changes: optimized.changes,
      feasible: optimized.optimized.feasible,
      issues,
      eda,
      blueprint: null,
    },
    provider,
    nameOf,
  });

  // 方向 5：给出拆解建议（只提案，不在本次请求里生成子蓝图）。
  const decomposition = proposeDecomposition(
    optimized.optimized.result,
    context.registry,
    context.solver.index,
  );

  sendJson(response, 200, {
    spec,
    warnings,
    explanation,
    decomposition,
    /** 目标的中文展示名，界面不用再自己查表。 */
    resolvedTargets: spec.targets.map((target) => ({
      itemId: target.itemId,
      name: nameOf(target.itemId),
      perMinute: target.perMinute,
    })),
    optimize: {
      preset: optimized.preset,
      baseline: optimized.baseline.metrics,
      optimized: optimized.optimized.metrics,
      delta: optimized.delta,
      feasible: optimized.optimized.feasible,
      changes: optimized.changes,
      evaluations: optimized.evaluations,
      elapsedMs: Math.round(optimized.elapsedMs),
      consideredItems: optimized.consideredItems,
      improved: optimized.improved,
      edaCompatible: optimized.edaCompatible,
      // 优化后的配方选择可以直接回填上游规划器。
      recipeChoices: optimized.optimized.choices,
    },
    issues,
    eda: {
      facts: eda.facts,
      plannerOptions: eda.plannerOptions,
      batchOptions: eda.batchOptions,
      rationale: eda.rationale,
    },
    blueprintJobId,
  });
}

function handleBlueprintJob(jobId: string, response: ServerResponse): void {
  const job = getBlueprintJob(jobId);
  if (job === null) {
    sendJson(response, 404, { error: "任务不存在或已过期。" });
    return;
  }
  const result = job.result;
  sendJson(response, 200, {
    jobId: job.id,
    status: job.status,
    ok: result?.ok ?? false,
    message: result?.message ?? job.error ?? (job.status === "pending" ? "排队中…" : "计算中…"),
    artifactPath: result?.artifactPath ?? null,
    blueprintUrl: result?.artifactPath ? blueprintFileUrl(resolve(result.artifactPath, "blueprint.json")) : null,
    attempts: result?.attempts ?? 0,
    successes: result?.successes ?? 0,
    elapsedMs: result ? Math.round(result.elapsedMs) : 0,
    seedReused: result?.seedReused ?? false,
    retryReason: result?.retryReason ?? null,
    rationale: result?.decision?.rationale ?? [],
    blueprintSummary: result?.blueprint === null || result?.blueprint === undefined
      ? null
      : {
          blueprintId: result.blueprint.blueprintId,
          name: result.blueprint.name,
          entityCount: result.blueprint.entityOrder.length,
        },
  });
}

// ── 输入解析 ──

function readProvider(value: unknown): ProviderConfig | null {
  if (value === null || typeof value !== "object") return null;
  const input = value as Record<string, unknown>;
  const baseUrl = typeof input.baseUrl === "string" ? input.baseUrl.trim() : "";
  const apiKey = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
  const model = typeof input.model === "string" ? input.model.trim() : "";
  if (baseUrl.length === 0 || apiKey.length === 0 || model.length === 0) return null;
  return { baseUrl, apiKey, model };
}

function readTargets(value: unknown): GoalSpec["targets"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const itemId = typeof row.itemId === "string" ? row.itemId : "";
    const perMinute = Number(row.perMinute);
    if (itemId.length === 0 || !Number.isFinite(perMinute) || perMinute <= 0) return [];
    return [{ itemId, perMinute }];
  });
}

function readSupplies(value: unknown): GoalSpec["supplies"] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((entry) => {
    if (entry === null || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;
    const itemId = typeof row.itemId === "string" ? row.itemId : "";
    const perMinute = Number(row.perMinute);
    if (itemId.length === 0 || !Number.isFinite(perMinute) || perMinute < 0) return [];
    return [{ itemId, perMinute, isInfinite: row.isInfinite === true }];
  });
}

function readObjective(value: unknown): ObjectivePresetId | undefined {
  return typeof value === "string" && value in OBJECTIVE_PRESETS
    ? (value as ObjectivePresetId)
    : undefined;
}

function readEdaMode(value: unknown): EdaMode | undefined {
  return value === "quick" || value === "balanced" || value === "compact" ? value : undefined;
}

function readConstraints(value: unknown): GoalSpec["constraints"] {
  if (value === null || typeof value !== "object") return {};
  const input = value as Record<string, unknown>;
  const positive = (key: string): number | undefined => {
    const parsed = Number(input[key]);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
  };
  return {
    ...(positive("maxPowerKw") === undefined ? {} : { maxPowerKw: positive("maxPowerKw")! }),
    ...(positive("maxDeviceCount") === undefined ? {} : { maxDeviceCount: positive("maxDeviceCount")! }),
    ...(positive("maxFootprint") === undefined ? {} : { maxFootprint: positive("maxFootprint")! }),
  };
}

// ── 静态资源 ──

async function serveArtifact(pathname: string, response: ServerResponse): Promise<void> {
  const relative = decodeURIComponent(pathname.slice("/artifacts/".length));
  const root = resolve(".temp/eda/success");
  const target = resolve(root, relative);
  if (!target.startsWith(root)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  try {
    const content = await readFile(target);
    response.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
    });
    response.end(content);
  } catch {
    response.writeHead(404, { "access-control-allow-origin": "*" });
    response.end("not found");
  }
}

async function serveStatic(pathname: string, response: ServerResponse): Promise<void> {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = resolve(join(WEB_DIR, normalize(relative)));
  if (!target.startsWith(WEB_DIR)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  try {
    const content = await readFile(target);
    response.writeHead(200, {
      "content-type": contentType(target),
      "cache-control": "no-cache, no-store, must-revalidate",
    });
    response.end(content);
  } catch {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("未找到页面");
  }
}

function contentType(path: string): string {
  switch (extname(path)) {
    case ".html": return "text/html; charset=utf-8";
    case ".js": return "text/javascript; charset=utf-8";
    case ".css": return "text/css; charset=utf-8";
    case ".json": return "application/json; charset=utf-8";
    case ".svg": return "image/svg+xml";
    default: return "application/octet-stream";
  }
}

function sendJson(response: ServerResponse, status: number, payload: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(JSON.stringify(payload));
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > 2 * 1024 * 1024) throw new PlannerInputError("请求体过大。");
    chunks.push(buffer);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  if (text.length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") throw new Error("不是对象");
    return parsed as Record<string, unknown>;
  } catch {
    throw new PlannerInputError("请求体不是合法 JSON。");
  }
}

/**
 * 蓝图查看器地址。
 *
 * 上游 embed 只允许「HTTPS」或「双向 loopback HTTP」两种蓝图地址
 * （见 src/app/embed/blueprint-source.ts 的 resolveEmbedFileUrl）。
 */
/**
 * 拆解再组合（方向 5）。
 *
 * 先按整线优化求出一条完整方案，再找出可独立的大子树，
 * 每个子树作为独立目标重新优化并排布。返回每个部分的任务 ID，
 * 由界面分别预览，玩家再按需把它们摆到同一基地。
 */
async function handleDecompose(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));

  const explicitTargets = readTargets(body.targets);
  if (explicitTargets.length === 0) throw new PlannerInputError("拆解需要明确的目标物品。");
  const objective = readObjective(body.objective) ?? "balanced";
  const edaMode = readEdaMode(body.edaMode) ?? "balanced";

  const full = optimizeRoutes(context.registry, context.solver.index, {
    targets: explicitTargets,
    supplies: readSupplies(body.supplies),
    preset: objective,
    requireEdaCompatible: true,
  });
  if (!full.edaCompatible) {
    sendJson(response, 200, {
      note: "当前方案包含 EDA 不支持导出的环境转化路线，无法拆解出图。",
      parts: [],
    });
    return;
  }
  const proposal = proposeDecomposition(full.optimized.result, context.registry, context.solver.index);
  if (proposal.candidates.length === 0) {
    sendJson(response, 200, { note: proposal.note, parts: [] });
    return;
  }

  const parts = proposal.candidates.map((candidate) => {
    // 子产线同样先优化路线，再交给排布队列。
    const sub = optimizeRoutes(context.registry, context.solver.index, {
      targets: [{ itemId: candidate.itemId, perMinute: candidate.perMinute }],
      preset: objective,
      requireEdaCompatible: true,
    });
    const blueprintRequest = {
      planRequest: {
        targets: [{ itemId: candidate.itemId, perMinute: candidate.perMinute }],
        recipeChoices: sub.optimized.choices,
      },
      profile: context.profile,
      edaMode,
    };
    const existing = findActiveJobBySignature(jobSignature(blueprintRequest));
    const job = existing ?? enqueueBlueprint(blueprintRequest);
    return {
      itemId: candidate.itemId,
      itemName: candidate.itemName,
      perMinute: candidate.perMinute,
      share: candidate.share,
      estimatedSaving: candidate.estimatedSaving,
      jobId: job.id,
    };
  });

  sendJson(response, 202, {
    note: proposal.note,
    totalArea: proposal.totalArea,
    parts,
  });
}

function resolveViewerBase(): string {
  const fromEnv = process.env.PLANNER_VIEWER_BASE?.trim();
  if (fromEnv !== undefined && fromEnv.length > 0) return fromEnv;
  return LOCAL_PLANNER_VIEWER ?? "https://endfield.amiyabot.com/";
}

let LOCAL_PLANNER_VIEWER: string | null = null;

export function setLocalPlannerViewer(base: string | null): void {
  LOCAL_PLANNER_VIEWER = base;
}
