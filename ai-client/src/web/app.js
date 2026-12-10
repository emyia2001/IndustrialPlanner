/**
 * 前端交互（v2）。
 *
 * 流程只有一条：填目标 → 跑规划 → 看对比 → 看布局。
 * 所有计算在服务端完成，这里只负责收集参数与渲染结果。
 */

const VERSIONS = ["1.0", "1.4", "1.6", "1.7"];
const VERSION_LABELS = { "1.0": "1.0 基础内容", "1.4": "1.4 新增", "1.6": "1.6 新增", "1.7": "1.7 新增" };
const GROUPS = [
  ["basicProduction", "基础生产"],
  ["advancedManufacturing", "高级制造"],
  ["agriculture", "农业种植"],
  ["resourcePower", "资源与电力"],
  ["beltLogistics", "传送带物流"],
  ["pipeLogistics", "管道物流"],
  ["warehouse", "仓储与协议核心"],
];
const PROVIDERS = [
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "moonshot", name: "Moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  { id: "ollama", name: "Ollama 本地", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5" },
  { id: "none", name: "不使用 AI", baseUrl: "", model: "" },
];

const state = {
  profile: {
    version: "1.7",
    entityGroups: GROUPS.map(([id]) => id),
    extraRecipeIds: [],
    excludedRecipeIds: [],
    includeActivityContent: false,
  },
  config: null,
  lastPlan: null,
  jobId: null,
  polling: false,
  viewer: { frame: null, ready: false, running: false, origin: null, handler: null },
};

const el = {
  versionSelect: document.getElementById("version-select"),
  groupList: document.getElementById("group-list"),
  includeActivity: document.getElementById("include-activity"),
  availableSummary: document.getElementById("available-summary"),
  providerSelect: document.getElementById("provider-select"),
  baseUrl: document.getElementById("base-url"),
  model: document.getElementById("model"),
  apiKey: document.getElementById("api-key"),
  goalText: document.getElementById("goal-text"),
  objectiveSelect: document.getElementById("objective-select"),
  edaSelect: document.getElementById("eda-select"),
  withBlueprint: document.getElementById("with-blueprint"),
  planForm: document.getElementById("plan-form"),
  planButton: document.getElementById("plan-button"),
  explainBox: document.getElementById("explain-box"),
  explainText: document.getElementById("explain-text"),
  warnBox: document.getElementById("warn-box"),
  edaBox: document.getElementById("eda-box"),
  edaRationale: document.getElementById("eda-rationale"),
  decomposeBox: document.getElementById("decompose-box"),
  decomposeNote: document.getElementById("decompose-note"),
  decomposeButton: document.getElementById("decompose-button"),
  decomposeParts: document.getElementById("decompose-parts"),
  compareContent: document.getElementById("compare-content"),
  blueprintSection: document.getElementById("blueprint-section"),
  blueprintStatus: document.getElementById("blueprint-status"),
  blueprintFrameWrap: document.getElementById("blueprint-frame-wrap"),
  blueprintHint: document.getElementById("blueprint-hint"),
  blueprintToggle: document.getElementById("blueprint-toggle"),
  blueprintExpand: document.getElementById("blueprint-expand"),
  blueprintRegenerate: document.getElementById("blueprint-regenerate"),
  headerStatus: document.getElementById("header-status"),
};

const EMBED_CHANNEL = "industrial-planner:blueprint";
const STORAGE_KEY = "ip-ai-plan-settings-v2";

/** 查看器地址由服务端下发，避免前端与后端两处漂移。 */
let plannerViewerBase = "https://endfield.amiyabot.com/";

// ── 初始化 ──

async function init() {
  el.versionSelect.innerHTML = VERSIONS
    .map((version) => `<option value="${version}">${VERSION_LABELS[version]}</option>`)
    .join("");
  el.versionSelect.value = state.profile.version;
  el.versionSelect.addEventListener("change", () => {
    state.profile.version = el.versionSelect.value;
    void refreshProgress();
  });

  el.groupList.innerHTML = GROUPS
    .map(([id, label]) => `<label class="checkbox-row"><input type="checkbox" data-group="${id}" checked /><span>${label}</span></label>`)
    .join("");
  el.groupList.addEventListener("change", () => {
    state.profile.entityGroups = [...el.groupList.querySelectorAll("input[data-group]:checked")]
      .map((input) => input.dataset.group);
    void refreshProgress();
  });

  el.includeActivity.addEventListener("change", () => {
    state.profile.includeActivityContent = el.includeActivity.checked;
    void refreshProgress();
  });

  el.providerSelect.innerHTML = PROVIDERS
    .map((provider) => `<option value="${provider.id}">${provider.name}</option>`)
    .join("");
  el.providerSelect.addEventListener("change", () => {
    const preset = PROVIDERS.find((provider) => provider.id === el.providerSelect.value);
    if (preset !== undefined) {
      el.baseUrl.value = preset.baseUrl;
      el.model.value = preset.model;
      saveSettings();
    }
  });
  for (const node of [el.baseUrl, el.model, el.apiKey]) node.addEventListener("change", saveSettings);

  el.planForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void runPlan();
  });

  el.blueprintToggle.addEventListener("click", () => {
    sendViewerAction(state.viewer.running ? "pause" : "start");
  });
  el.blueprintExpand.addEventListener("click", () => {
    const expanded = el.blueprintSection.classList.toggle("expanded");
    el.blueprintExpand.textContent = expanded ? "还原" : "放大";
  });
  el.blueprintRegenerate.addEventListener("click", () => {
    if (state.lastPlan !== null) void requestBlueprint(state.lastPlan);
  });
  el.decomposeButton.addEventListener("click", () => {
    void runDecompose();
  });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!el.blueprintSection.classList.contains("expanded")) return;
    el.blueprintSection.classList.remove("expanded");
    el.blueprintExpand.textContent = "放大";
  });

  restoreSettings();
  await loadConfig();
  await refreshProgress();
}

async function loadConfig() {
  try {
    const response = await fetch("/api/config");
    const config = await response.json();
    state.config = config;
    if (typeof config.viewerBase === "string") plannerViewerBase = config.viewerBase;

    el.objectiveSelect.innerHTML = [
      '<option value="auto">跟随文字</option>',
      ...(config.objectives ?? []).map((item) => `<option value="${item.id}">${escapeHtml(item.label)}</option>`),
    ].join("");
    el.edaSelect.innerHTML = [
      '<option value="auto">跟随文字</option>',
      ...(config.edaModes ?? []).map((item) => `<option value="${item.id}">${escapeHtml(item.label)}</option>`),
    ].join("");
    if (state.config?.seeds?.count > 0) {
      el.headerStatus.textContent = `已沉淀 ${state.config.seeds.count} 个搜索种子`;
    }
  } catch {
    el.headerStatus.textContent = "配置加载失败";
  }
}

async function refreshProgress() {
  try {
    const response = await fetch("/api/progress", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: state.profile }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "刷新失败");
    const summary = payload.summary;
    el.availableSummary.innerHTML = `
      <div class="summary-row"><span>可生产物品</span><strong>${summary.producibleItemCount}</strong></div>
      <div class="summary-row"><span>可用配方</span><strong>${summary.recipeCount}</strong></div>
      <div class="summary-row"><span>可用设备</span><strong>${summary.entityCount}</strong></div>
    `;
    if (typeof payload.viewerBase === "string") plannerViewerBase = payload.viewerBase;
    el.headerStatus.textContent = "就绪";
    saveSettings();
  } catch (error) {
    el.headerStatus.textContent = `进度加载失败：${error.message}`;
  }
}

// ── 规划 ──

async function runPlan() {
  const text = el.goalText.value.trim();
  if (text.length === 0) {
    el.goalText.focus();
    return;
  }

  el.planButton.disabled = true;
  el.headerStatus.textContent = "正在规划…";
  el.explainBox.hidden = true;
  el.warnBox.hidden = true;
  el.edaBox.hidden = true;
  el.compareContent.innerHTML = '<p class="hint">计算中…</p>';

  try {
    const response = await fetch("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: state.profile,
        text,
        // auto 表示交给文字解析，不要用下拉框默认值覆盖用户的表述。
        objective: el.objectiveSelect.value === "auto" ? undefined : el.objectiveSelect.value,
        edaMode: el.edaSelect.value === "auto" ? undefined : el.edaSelect.value,
        withBlueprint: el.withBlueprint.checked,
        ai: readProvider(),
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "规划失败");

    state.lastPlan = payload;
    renderPlan(payload);
    if (payload.blueprintJobId != null) {
      el.blueprintSection.hidden = false;
      el.blueprintStatus.textContent = "排队中…";
      el.blueprintHint.textContent = "";
      void pollBlueprint(payload.blueprintJobId);
    } else {
      el.blueprintSection.hidden = true;
    }
    el.headerStatus.textContent = "就绪";
  } catch (error) {
    el.compareContent.innerHTML = `<p class="warn-text">规划失败：${escapeHtml(error.message)}</p>`;
    el.headerStatus.textContent = "规划失败";
  } finally {
    el.planButton.disabled = false;
  }
}

function readProvider() {
  const baseUrl = el.baseUrl.value.trim();
  const apiKey = el.apiKey.value.trim();
  const model = el.model.value.trim();
  if (baseUrl.length === 0 || apiKey.length === 0 || model.length === 0) return null;
  return { baseUrl, apiKey, model };
}

function renderPlan(payload) {
  el.explainBox.hidden = false;
  el.explainText.textContent = payload.explanation ?? "";

  const warnings = payload.warnings ?? [];
  if (warnings.length > 0) {
    el.warnBox.hidden = false;
    el.warnBox.innerHTML = warnings.map((warning) => `<div>· ${escapeHtml(warning)}</div>`).join("");
  } else {
    el.warnBox.hidden = true;
  }

  const rationale = payload.eda?.rationale ?? [];
  if (rationale.length > 0) {
    el.edaBox.hidden = false;
    el.edaRationale.innerHTML = rationale.map((line) => `<li>${escapeHtml(line)}</li>`).join("");
  } else {
    el.edaBox.hidden = true;
  }

  const decomposition = payload.decomposition;
  if (decomposition != null && Array.isArray(decomposition.candidates) && decomposition.candidates.length > 0) {
    el.decomposeBox.hidden = false;
    el.decomposeNote.textContent = decomposition.note ?? "";
    el.decomposeParts.replaceChildren();
    el.decomposeButton.disabled = false;
  } else {
    el.decomposeBox.hidden = true;
  }

  renderCompare(payload);
}

/** 拆解：请求服务端为每个子产线创建排布任务，然后逐个轮询预览。 */
async function runDecompose() {
  if (state.lastPlan === null) return;
  const plan = state.lastPlan;
  el.decomposeButton.disabled = true;
  el.decomposeParts.innerHTML = '<p class="hint">正在拆解并排队…</p>';
  try {
    const response = await fetch("/api/plan/decompose", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: state.profile,
        targets: plan.spec.targets,
        supplies: plan.spec.supplies,
        objective: plan.spec.objective,
        edaMode: plan.spec.edaMode,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "拆解失败");
    const parts = payload.parts ?? [];
    if (parts.length === 0) {
      el.decomposeParts.innerHTML = `<p class="hint">${escapeHtml(payload.note ?? "没有可拆的部分")}</p>`;
      el.decomposeButton.disabled = false;
      return;
    }
    el.decomposeParts.innerHTML = "";
    for (const part of parts) {
      const row = document.createElement("div");
      row.className = "decompose-part";
      row.innerHTML = `
        <div class="decompose-part-head">
          <strong>${escapeHtml(part.itemName)}</strong>
          <span class="muted">${fmt(part.perMinute)}/min · 预计省 ${(part.estimatedSaving * 100).toFixed(0)}% 搜索</span>
          <span class="part-status">排队中…</span>
        </div>
        <div class="part-body"></div>
      `;
      el.decomposeParts.append(row);
      void pollPart(row, part.jobId);
    }
  } catch (error) {
    el.decomposeParts.innerHTML = `<p class="warn-text">${escapeHtml(error.message)}</p>`;
    el.decomposeButton.disabled = false;
  }
}

async function pollPart(row, jobId) {
  const status = row.querySelector(".part-status");
  const body = row.querySelector(".part-body");
  for (let attempt = 0; attempt < 600; attempt += 1) {
    let payload;
    try {
      payload = await (await fetch(`/api/blueprint/job/${encodeURIComponent(jobId)}`)).json();
    } catch {
      status.textContent = "查询失败";
      return;
    }
    if (payload.status === "done" && payload.blueprintUrl) {
      status.textContent = `${payload.blueprintSummary?.entityCount ?? "?"} 实体 · ${(payload.elapsedMs / 1000).toFixed(1)} 秒`;
      const frame = document.createElement("iframe");
      frame.className = "part-frame";
      frame.title = "子产线预览";
      frame.src = buildEmbedUrl(payload.blueprintUrl);
      body.replaceChildren(frame);
      return;
    }
    if (payload.status === "failed") {
      status.textContent = "未通过验收";
      return;
    }
    status.textContent = payload.status === "pending" ? "排队中…" : "排布中…";
    await new Promise((resolveTick) => setTimeout(resolveTick, 1200));
  }
  status.textContent = "超时";
}

/** 构造只读 embed 地址，不做消息控制，供子产线预览使用。 */
function buildEmbedUrl(blueprintUrl) {
  const absolute = new URL(blueprintUrl, location.href).href;
  const src = new URL(plannerViewerBase);
  src.searchParams.set("embed", "blueprint");
  src.searchParams.set("blueprintUrl", absolute);
  src.searchParams.set("showBase", "0");
  src.searchParams.set("view", "blueprint");
  src.searchParams.set("autoplay", "0");
  src.searchParams.set("animations", "0");
  return src.href;
}

function renderCompare(payload) {
  const { optimize, spec, issues } = payload;
  const baseline = optimize.baseline;
  const optimized = optimize.optimized;
  const delta = optimize.delta;

  // 服务端已把 itemId 解析成中文名，这里优先用它。
  const displayTargets = Array.isArray(payload.resolvedTargets) && payload.resolvedTargets.length > 0
    ? payload.resolvedTargets
    : spec.targets;
  const targetText = displayTargets
    .map((target) => `${escapeHtml(target.name ?? target.itemId)} ${target.perMinute}/min`)
    .join("、");

  const rows = [
    ["耗电", `${fmt(baseline.powerKw)} kW`, `${fmt(optimized.powerKw)} kW`, delta.powerPct],
    ["设备台数", fmt(baseline.deviceCount), fmt(optimized.deviceCount), delta.devicePct],
    ["占地", `${fmt(baseline.footprint)} 格`, `${fmt(optimized.footprint)} 格`, delta.footprintPct],
    ["副产物", `${fmt(baseline.byproductPerMinute)}/min`, `${fmt(optimized.byproductPerMinute)}/min`, delta.byproductPct],
    ["外料消耗", `${fmt(baseline.externalPerMinute)}/min`, `${fmt(optimized.externalPerMinute)}/min`, delta.externalPct],
  ];

  const sections = [];
  sections.push(`
    <section class="result-block">
      <h3>目标</h3>
      <p class="target-line">${targetText}</p>
    </section>
  `);

  sections.push(`
    <section class="result-block">
      <h3>默认 → 优化</h3>
      <table class="data-table">
        <thead><tr><th>指标</th><th>默认</th><th>优化后</th><th>变化</th></tr></thead>
        <tbody>
          ${rows.map(([label, before, after, pct]) => `
            <tr>
              <td>${label}</td>
              <td>${before}</td>
              <td>${after}</td>
              <td class="${typeof pct === "number" && pct < 0 ? "good" : typeof pct === "number" && pct > 0 ? "bad" : ""}">
                ${typeof pct === "number" ? `${pct > 0 ? "+" : ""}${pct.toFixed(1)}%` : "—"}
              </td>
            </tr>
          `).join("")}
        </tbody>
      </table>
    </section>
  `);

  if (Array.isArray(optimize.changes) && optimize.changes.length > 0) {
    sections.push(`
      <section class="result-block">
        <h3>配方改动 <span class="muted">${optimize.changes.length} 项</span></h3>
        <ul class="plain-list">
          ${optimize.changes.slice(0, 8).map((change) => `
            <li>
              <strong>${escapeHtml(change.itemName)}</strong>
              → ${escapeHtml(change.toRecipeName)}
              ${change.isolatedPowerSavingKw > 0.5 ? `<span class="muted">（单独省 ${fmt(change.isolatedPowerSavingKw)} kW）</span>` : ""}
            </li>
          `).join("")}
        </ul>
      </section>
    `);
  } else {
    sections.push(`
      <section class="result-block">
        <h3>配方改动</h3>
        <p class="hint">默认路线已是当前目标下的较优选择，没有可替换的更省配方。</p>
      </section>
    `);
  }

  if (issues.shortages.length > 0) {
    sections.push(`
      <section class="result-block result-warn">
        <h3>缺料</h3>
        <ul class="plain-list">
          ${issues.shortages.slice(0, 6).map((row) => `
            <li>${escapeHtml(row.name)} 缺 ${fmt(row.missingPerMinute)}/min${row.hasNoRecipe ? "（当前进度无配方）" : ""}</li>
          `).join("")}
        </ul>
      </section>
    `);
  }

  if (issues.surpluses.length > 0) {
    sections.push(`
      <section class="result-block">
        <h3>副产物</h3>
        <ul class="plain-list">
          ${issues.surpluses.slice(0, 6).map((row) => `<li>${escapeHtml(row.name)} ${fmt(row.perMinute)}/min</li>`).join("")}
        </ul>
      </section>
    `);
  }

  if (issues.cycles.length > 0) {
    sections.push(`
      <section class="result-block result-error">
        <h3>物料循环</h3>
        <ul class="plain-list">${issues.cycles.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>
      </section>
    `);
  }

  sections.push(`
    <section class="result-block">
      <h3>搜索信息</h3>
      <p class="hint">
        评估 ${optimize.evaluations} 次，用时 ${optimize.elapsedMs} ms；
        覆盖 ${optimize.consideredItems} 个多路线物品。
      </p>
    </section>
  `);

  el.compareContent.innerHTML = sections.join("");
}

// ── 蓝图 ──

async function requestBlueprint(planPayload) {
  el.blueprintSection.hidden = false;
  el.blueprintStatus.textContent = "排队中…";
  el.blueprintHint.textContent = "";
  try {
    const response = await fetch("/api/plan", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: state.profile,
        targets: planPayload.spec.targets,
        supplies: planPayload.spec.supplies,
        objective: planPayload.spec.objective,
        edaMode: planPayload.spec.edaMode,
        withBlueprint: true,
        ai: null,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "排布失败");
    if (payload.blueprintJobId != null) void pollBlueprint(payload.blueprintJobId);
  } catch (error) {
    el.blueprintStatus.textContent = "排布失败";
    el.blueprintHint.textContent = error.message;
  }
}

async function pollBlueprint(jobId) {
  if (state.polling) return;
  state.polling = true;
  state.jobId = jobId;
  try {
    for (let attempt = 0; attempt < 400; attempt += 1) {
      const response = await fetch(`/api/blueprint/job/${encodeURIComponent(jobId)}`);
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error ?? "查询失败");

      if (payload.status === "pending") {
        el.blueprintStatus.textContent = "排队中…";
      } else if (payload.status === "running") {
        el.blueprintStatus.textContent = "正在摆位布线…";
      } else if (payload.status === "done" && payload.blueprintUrl) {
        const seed = payload.seedReused ? " · 复用种子" : "";
        el.blueprintStatus.textContent =
          `${payload.blueprintSummary?.entityCount ?? "?"} 实体 · ${(payload.elapsedMs / 1000).toFixed(1)} 秒${seed}`;
        el.blueprintHint.textContent = (payload.rationale ?? []).join("；");
        createViewer(payload.blueprintUrl);
        return;
      } else if (payload.status === "failed") {
        el.blueprintStatus.textContent = "未能排布";
        el.blueprintHint.textContent = [payload.message, payload.retryReason].filter(Boolean).join("；");
        return;
      }
      await new Promise((resolveTick) => setTimeout(resolveTick, 1500));
    }
    el.blueprintStatus.textContent = "超时";
    el.blueprintHint.textContent = "生成时间过长，可稍后重试。";
  } catch (error) {
    el.blueprintStatus.textContent = "排布失败";
    el.blueprintHint.textContent = error.message;
  } finally {
    state.polling = false;
  }
}

/** 上游 embed 只接受 HTTPS 或「双向 loopback」。 */
function createViewer(blueprintUrl) {
  const absolute = new URL(blueprintUrl, location.href).href;
  const viewerOrigin = new URL(plannerViewerBase);
  const isLoopback = (hostname) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
  const bothLoopback = viewerOrigin.protocol === "http:" && isLoopback(viewerOrigin.hostname)
    && absolute.startsWith("http://") && isLoopback(new URL(absolute).hostname);
  const httpsPair = viewerOrigin.protocol === "https:" && absolute.startsWith("https://");
  if (!bothLoopback && !httpsPair) {
    el.blueprintStatus.textContent = "无法预览";
    el.blueprintHint.textContent =
      `查看器=${plannerViewerBase}，蓝图=${new URL(absolute).origin}。`
      + `需要 HTTPS 或都走本地 127.0.0.1。可在 IndustrialPlanner 中导入：${absolute}`;
    return;
  }

  teardownViewer();
  const src = new URL(plannerViewerBase);
  src.searchParams.set("embed", "blueprint");
  src.searchParams.set("blueprintUrl", absolute);
  src.searchParams.set("showBase", "0");
  src.searchParams.set("view", "blueprint");
  src.searchParams.set("autoplay", "0");
  src.searchParams.set("animations", "0");

  const frame = document.createElement("iframe");
  frame.className = "blueprint-frame";
  frame.title = "产线布局预览";
  frame.src = src.href;
  el.blueprintFrameWrap.replaceChildren(frame);

  state.viewer.frame = frame;
  state.viewer.origin = src.origin;
  state.viewer.ready = false;
  state.viewer.running = false;

  state.viewer.handler = (event) => {
    if (state.viewer.frame === null || event.source !== state.viewer.frame.contentWindow) return;
    if (state.viewer.origin !== null && event.origin !== state.viewer.origin) return;
    if (event.origin === "null" || !event.origin) return;
    const message = event.data;
    if (message?.channel !== EMBED_CHANNEL || message.version !== 1) return;
    if (message.state) {
      state.viewer.ready = message.state.ready === true;
      state.viewer.running = message.state.runningState === "start";
      el.blueprintToggle.textContent = state.viewer.running ? "暂停仿真" : "运行仿真";
      el.blueprintToggle.disabled = !state.viewer.ready;
    }
    if (message.type === "error") {
      el.blueprintHint.textContent = `查看器：${message.error?.message ?? "加载失败"}`;
    }
  };
  window.addEventListener("message", state.viewer.handler);

  const handshake = () => {
    frame.contentWindow?.postMessage({ channel: EMBED_CHANNEL, version: 1, type: "connect" }, src.origin);
  };
  frame.addEventListener("load", handshake);
  setTimeout(handshake, 1200);
}

function sendViewerAction(command) {
  if (state.viewer.frame === null || state.viewer.origin === null) return;
  state.viewer.frame.contentWindow?.postMessage(
    { channel: EMBED_CHANNEL, version: 1, type: "command", requestId: String(Date.now()), command },
    state.viewer.origin,
  );
}

function teardownViewer() {
  if (state.viewer.handler !== null) {
    window.removeEventListener("message", state.viewer.handler);
    state.viewer.handler = null;
  }
  state.viewer.frame = null;
  state.viewer.ready = false;
  state.viewer.running = false;
  el.blueprintFrameWrap.replaceChildren();
}

// ── 设置持久化 ──

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      profile: state.profile,
      providerId: el.providerSelect.value,
      baseUrl: el.baseUrl.value,
      model: el.model.value,
      apiKey: el.apiKey.value,
      objective: el.objectiveSelect.value,
      edaMode: el.edaSelect.value,
      withBlueprint: el.withBlueprint.checked,
    }));
  } catch {
    // 隐私模式下可能不可写，忽略。
  }
}

function restoreSettings() {
  let saved = null;
  try {
    saved = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null");
  } catch {
    saved = null;
  }
  if (saved === null || typeof saved !== "object") {
    el.providerSelect.value = "deepseek";
    el.baseUrl.value = "https://api.deepseek.com/v1";
    el.model.value = "deepseek-chat";
    return;
  }
  if (typeof saved.baseUrl === "string") el.baseUrl.value = saved.baseUrl;
  if (typeof saved.model === "string") el.model.value = saved.model;
  if (typeof saved.apiKey === "string") el.apiKey.value = saved.apiKey;
  if (typeof saved.providerId === "string") el.providerSelect.value = saved.providerId;
  if (saved.profile !== null && typeof saved.profile === "object") {
    state.profile = { ...state.profile, ...saved.profile };
    el.versionSelect.value = state.profile.version;
    for (const input of el.groupList.querySelectorAll("input[data-group]")) {
      input.checked = state.profile.entityGroups.includes(input.dataset.group);
    }
    el.includeActivity.checked = state.profile.includeActivityContent === true;
  }
  if (typeof saved.objective === "string") el.objectiveSelect.value = saved.objective;
  if (typeof saved.edaMode === "string") el.edaSelect.value = saved.edaMode;
  if (typeof saved.withBlueprint === "boolean") el.withBlueprint.checked = saved.withBlueprint;
}

// ── 工具 ──

function fmt(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "—";
  return Number.isInteger(number) ? String(number) : number.toFixed(1);
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

void init();
