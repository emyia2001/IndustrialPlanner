/**
 * HTTP 服务。
 *
 * 只做三件事：托管静态界面、暴露规划 API、代理 AI 对话。
 * 用 node:http 手写路由，避免引入额外框架依赖。
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  filterRegistryByProgress,
  getBaseRegistry,
} from "../progress/filter";
import { normalizeProgressProfile, type ProgressProfile } from "../progress/model";
import {
  createRegistryLookup,
  getItemCandidates,
  searchItems,
  summarizeCatalog,
} from "../core/catalog";
import {
  PlannerInputError,
  createSolverContext,
  solvePlan,
  aggregateDevicesByMachine,
  type PlanRequest,
} from "../core/solver";
import { createEmptyDraft, type PlanningDraft } from "../ai/tools";
import { generateBlueprint } from "../core/blueprint";
import { runAgentTurn, trimHistory } from "../ai/orchestrator";
import { ProviderError, type ChatMessage, type ProviderConfig } from "../ai/provider";
import { buildSuggestedPrompts } from "../ai/prompts";

const PORT = Number(process.env.AI_CLIENT_PORT ?? 5180);
const WEB_DIR = resolve(fileURLToPath(new URL("../web", import.meta.url)));

export interface ServerContext {
  readonly profile: ProgressProfile;
  readonly registry: ReturnType<typeof filterRegistryByProgress>["registry"];
  readonly lookup: ReturnType<typeof createRegistryLookup>;
  readonly solver: ReturnType<typeof createSolverContext>;
}

/**
 * 进度变更会重建受限注册表。
 *
 * 注册表构建有成本，所以按「进度档案签名」缓存，同一档案重复请求不重建。
 */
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
      sendJson(response, status, {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  });

  server.listen(PORT, () => {
    console.log(`终末地 AI 规划客户端已启动：http://127.0.0.1:${PORT}`);
  });
}

async function handleRequest(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", `http://${request.headers.host ?? "localhost"}`);

  if (url.pathname === "/api/progress" && request.method === "GET") {
    return handleGetProgress(response);
  }
  if (url.pathname === "/api/progress" && request.method === "POST") {
    return handleSetProgress(request, response);
  }
  if (url.pathname === "/api/catalog/summary" && request.method === "POST") {
    return handleSummary(request, response);
  }
  if (url.pathname === "/api/catalog/search" && request.method === "POST") {
    return handleSearch(request, response);
  }
  if (url.pathname === "/api/catalog/candidates" && request.method === "POST") {
    return handleCandidates(request, response);
  }
  if (url.pathname === "/api/solve" && request.method === "POST") {
    return handleSolve(request, response);
  }
  if (url.pathname === "/api/blueprint" && request.method === "POST") {
    return handleBlueprint(request, response);
  }
  if (url.pathname === "/api/chat" && request.method === "POST") {
    return handleChat(request, response);
  }
  if (url.pathname.startsWith("/api/")) {
    return sendJson(response, 404, { error: "未知接口" });
  }

  return serveStatic(url.pathname, response);
}

function handleGetProgress(response: ServerResponse): void {
  const context = resolveContext(normalizeProgressProfile(undefined));
  sendJson(response, 200, {
    profile: context.profile,
    summary: summarizeCatalog(context.registry, context.solver.index),
  });
}

async function handleSetProgress(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const profile = normalizeProgressProfile(body.profile);
  const context = resolveContext(profile);
  sendJson(response, 200, {
    profile: context.profile,
    summary: summarizeCatalog(context.registry, context.solver.index),
    suggestions: buildSuggestedPrompts({
      profile: context.profile,
      summary: summarizeCatalog(context.registry, context.solver.index),
    }),
  });
}

async function handleSummary(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));
  sendJson(response, 200, {
    summary: summarizeCatalog(context.registry, context.solver.index),
    profile: context.profile,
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

async function handleCandidates(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));
  const itemId = typeof body.itemId === "string" ? body.itemId : "";
  sendJson(response, 200, {
    candidates: getItemCandidates(itemId, context.registry, context.solver.index, context.lookup),
  });
}

async function handleSolve(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));
  const planRequest = readPlanRequest(body.request);
  const report = solvePlan(context.solver, planRequest);
  sendJson(response, 200, {
    ok: report.ok,
    targets: report.targets,
    devices: report.devices,
    machineTotals: aggregateDevicesByMachine(report),
    totalDeviceCount: report.totalDeviceCount,
    powerDemandKw: report.powerDemandKw,
    shortages: report.shortages,
    surpluses: report.surpluses,
    cycles: report.cycles,
  });
}

/**
 * 生成可放置蓝图。
 *
 * EDA 摆位是重计算（几十秒到数分钟），因此只在玩家显式点击时触发，
 * 且服务端串行处理，避免同时跑多个求解把机器打满。
 */
let blueprintBusy = false;

async function handleBlueprint(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (blueprintBusy) {
    sendJson(response, 409, { error: "已有一个蓝图正在生成，请等待它完成。" });
    return;
  }
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));
  const planRequest = readPlanRequest(body.request);
  const attempts = typeof body.attempts === "number" ? body.attempts : undefined;

  blueprintBusy = true;
  try {
    const result = await generateBlueprint({
      planRequest,
      profile: context.profile,
      attempts,
    });
    sendJson(response, 200, {
      ok: result.ok,
      message: result.message,
      artifactPath: result.artifactPath,
      attempts: result.attempts,
      successes: result.successes,
      elapsedMs: Math.round(result.elapsedMs),
      // 蓝图体积可达数 MB，这里只回传摘要，完整文件从 artifactPath 取。
      blueprintSummary: result.blueprint === null
        ? null
        : {
            blueprintId: result.blueprint.blueprintId,
            name: result.blueprint.name,
            entityCount: result.blueprint.entityOrder.length,
          },
    });
  } finally {
    blueprintBusy = false;
  }
}

/**
 * 对话接口。
 *
 * 密钥只在请求里传递，不写入磁盘、不打印日志。
 * 对话历史由前端维护并回传，服务端保持无状态，便于多人各自使用自己的 Key。
 */async function handleChat(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readJson(request);
  const context = resolveContext(normalizeProgressProfile(body.profile));

  const provider: ProviderConfig = {
    baseUrl: requireString(body.baseUrl, "AI 服务地址"),
    apiKey: requireString(body.apiKey, "API Key"),
    model: requireString(body.model, "模型名称"),
  };

  const question = requireString(body.question, "问题");
  const history = Array.isArray(body.history) ? (body.history as ChatMessage[]) : [];
  const draft = readDraft(body.draft);

  const result = await runAgentTurn(
    { provider, context: context.solver, profile: context.profile },
    { question, history: trimHistory(history), draft },
  );

  sendJson(response, 200, {
    answer: result.answer,
    draft: result.draft,
    events: result.uiEvents,
    toolCalls: result.toolCalls,
    transcript: result.transcript,
  });
}

function readPlanRequest(value: unknown): PlanRequest {
  if (value === null || typeof value !== "object") {
    throw new PlannerInputError("规划请求必须是对象。");
  }
  const input = value as Record<string, unknown>;
  const targets = Array.isArray(input.targets)
    ? input.targets.flatMap((entry) => {
        if (entry === null || typeof entry !== "object") return [];
        const target = entry as Record<string, unknown>;
        if (typeof target.itemId !== "string" || typeof target.perMinute !== "number") return [];
        return [{ itemId: target.itemId, perMinute: target.perMinute }];
      })
    : [];
  const supplies = Array.isArray(input.supplies)
    ? input.supplies.flatMap((entry) => {
        if (entry === null || typeof entry !== "object") return [];
        const supply = entry as Record<string, unknown>;
        if (typeof supply.itemId !== "string" || typeof supply.perMinute !== "number") return [];
        return [{
          itemId: supply.itemId,
          perMinute: supply.perMinute,
          ...(supply.isInfinite === true ? { isInfinite: true } : {}),
        }];
      })
    : [];
  const recipeChoices = input.recipeChoices !== null && typeof input.recipeChoices === "object"
    ? Object.fromEntries(
        Object.entries(input.recipeChoices as Record<string, unknown>)
          .filter((entry): entry is [string, string] => typeof entry[1] === "string"),
      )
    : {};
  return { targets, supplies, recipeChoices };
}

function readDraft(value: unknown): PlanningDraft {
  if (value === null || typeof value !== "object") return createEmptyDraft();
  const input = value as Record<string, unknown>;
  const draft = createEmptyDraft();
  const parsed = readPlanRequest(input);
  draft.targets = parsed.targets.map((target) => ({ ...target }));
  draft.supplies = parsed.supplies?.map((supply) => ({ ...supply })) ?? [];
  draft.recipeChoices = { ...(parsed.recipeChoices ?? {}) };
  return draft;
}

async function serveStatic(pathname: string, response: ServerResponse): Promise<void> {
  const relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const target = resolve(join(WEB_DIR, normalize(relative)));
  // 防目录穿越：解析后必须仍在 web 目录内。
  if (!target.startsWith(WEB_DIR)) {
    response.writeHead(403);
    response.end("Forbidden");
    return;
  }
  try {
    const content = await readFile(target);
    response.writeHead(200, { "content-type": contentType(target) });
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
  const body = JSON.stringify(payload);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  response.end(body);
}

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    // 对话历史可能较长，给到 2MB 上限。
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

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new PlannerInputError(`缺少${label}。`);
  }
  return value.trim();
}

export { ProviderError };
