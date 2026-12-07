/**
 * 前端交互。
 *
 * 不使用框架：页面结构简单，原生 DOM 足够；也不引入构建步骤，
 * 由 Node 服务直接托管静态文件即可运行。
 */

const VERSIONS = ["1.0", "1.4", "1.6", "1.7"];
const VERSION_LABELS = {
  "1.0": "1.0 基础内容",
  "1.4": "1.4 新增",
  "1.6": "1.6 新增",
  "1.7": "1.7 新增",
};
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
  { id: "custom", name: "自定义", baseUrl: "", model: "" },
];

/** 默认进度：最新版本 + 全部常规分组。 */
function createDefaultProfile() {
  return {
    version: "1.7",
    entityGroups: GROUPS.map(([id]) => id),
    extraRecipeIds: [],
    excludedRecipeIds: [],
    includeActivityContent: false,
  };
}

const state = {
  profile: createDefaultProfile(),
  draft: { targets: [], supplies: [], recipeChoices: {} },
  history: [],
  busy: false,
  lastReport: null,
  /** 已出图的方案签名，避免同一方案重复排布。 */
  blueprintSignature: null,
};

// ── 最简单的本地持久化：只存用户设置，不存对话 ──

const STORAGE_KEY = "ip-ai-client-settings";

function loadSettings() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return null;
    const parsed = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function saveSettings() {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({
      profile: state.profile,
      providerId: el.providerSelect.value,
      baseUrl: el.baseUrl.value,
      model: el.model.value,
      apiKey: el.apiKey.value,
    }));
  } catch {
    // 隐私模式下 localStorage 可能不可写，忽略即可。
  }
}

// ── DOM 引用 ──

const el = {
  versionSelect: document.getElementById("version-select"),
  groupList: document.getElementById("group-list"),
  includeActivity: document.getElementById("include-activity"),
  progressSummary: document.getElementById("progress-summary"),
  availableSummary: document.getElementById("available-summary"),
  providerSelect: document.getElementById("provider-select"),
  baseUrl: document.getElementById("base-url"),
  model: document.getElementById("model"),
  apiKey: document.getElementById("api-key"),
  chatLog: document.getElementById("chat-log"),
  chatEmpty: document.getElementById("chat-empty"),
  suggestions: document.getElementById("suggestions"),
  chatForm: document.getElementById("chat-form"),
  chatText: document.getElementById("chat-text"),
  sendButton: document.getElementById("send-button"),
  resultContent: document.getElementById("result-content"),
  blueprintSection: document.getElementById("blueprint-section"),
  blueprintStatus: document.getElementById("blueprint-status"),
  blueprintFrameWrap: document.getElementById("blueprint-frame-wrap"),
  blueprintHint: document.getElementById("blueprint-hint"),
  blueprintToggle: document.getElementById("blueprint-toggle"),
  blueprintExpand: document.getElementById("blueprint-expand"),
  blueprintRegenerate: document.getElementById("blueprint-regenerate"),
  headerStatus: document.getElementById("header-status"),
};

/**
 * 上游 embed 查看器地址。
 *
 * 由服务端下发（GET /api/progress 的 viewerBase），本地开发可用
 * PLANNER_VIEWER_BASE 环境变量指向自己的 vite。前端不放死地址。
 */
let plannerViewerBase = "https://endfield.amiyabot.com/";
const EMBED_CHANNEL = "industrial-planner:blueprint";

/** 查看器地址是否已从服务端拿到；未就绪时自动出图会先等待。 */
let viewerBaseReady = false;
let viewerBaseReadyResolver = null;
const viewerBaseGate = new Promise((resolveGate) => { viewerBaseReadyResolver = resolveGate; });

function markViewerBaseReady() {
  if (viewerBaseReady) return;
  viewerBaseReady = true;
  viewerBaseReadyResolver?.();
}


// ── 初始化 ──

function init() {
  el.versionSelect.innerHTML = VERSIONS
    .map((version) => `<option value="${version}">${VERSION_LABELS[version]}</option>`)
    .join("");
  el.versionSelect.value = state.profile.version;
  el.versionSelect.addEventListener("change", () => {
    state.profile.version = el.versionSelect.value;
    void refreshProgress();
  });

  el.groupList.innerHTML = GROUPS
    .map(([id, label]) => `
      <label class="checkbox-row">
        <input type="checkbox" data-group="${id}" checked />
        <span>${label}</span>
      </label>
    `)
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
    if (preset !== undefined && preset.baseUrl.length > 0) {
      el.baseUrl.value = preset.baseUrl;
      el.model.value = preset.model;
      saveSettings();
    }
  });
  for (const node of [el.baseUrl, el.model, el.apiKey]) {
    node.addEventListener("change", saveSettings);
  }

  el.chatForm.addEventListener("submit", (event) => {
    event.preventDefault();
    void sendMessage();
  });
  el.chatText.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      void sendMessage();
    }
  });

  el.blueprintToggle.addEventListener("click", () => {
    sendViewerAction(viewer.running ? "pause" : "start");
  });
  el.blueprintRegenerate.addEventListener("click", () => {
    // 清掉签名才能强制重排。
    state.blueprintSignature = null;
    void autoRenderBlueprint();
  });
  el.blueprintExpand.addEventListener("click", () => {
    const expanded = el.blueprintSection.classList.toggle("expanded");
    el.blueprintExpand.textContent = expanded ? "还原" : "放大";
  });
  // Esc 退出放大；遮罩本身不拦截点击，避免误触关闭后找不到恢复入口。
  document.addEventListener("keydown", (event) => {
    if (event.key !== "Escape") return;
    if (!el.blueprintSection.classList.contains("expanded")) return;
    el.blueprintSection.classList.remove("expanded");
    el.blueprintExpand.textContent = "放大";
  });

  const saved = loadSettings();
  if (saved !== null) {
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
  } else {
    el.providerSelect.value = "deepseek";
    el.baseUrl.value = "https://api.deepseek.com/v1";
    el.model.value = "deepseek-chat";
  }

  void refreshProgress();
}
// ── 进度刷新 ──

async function refreshProgress() {
  el.headerStatus.textContent = "正在按进度过滤注册表…";
  try {
    const response = await fetch("/api/progress", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ profile: state.profile }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "刷新失败");

    const summary = payload.summary;
    el.progressSummary.innerHTML = `
      <div class="summary-row"><span>可生产物品</span><strong>${summary.producibleItemCount}</strong></div>
      <div class="summary-row"><span>可用配方</span><strong>${summary.recipeCount}</strong></div>
      <div class="summary-row"><span>可用设备</span><strong>${summary.entityCount}</strong></div>
    `;
    el.availableSummary.innerHTML = `
      <div class="summary-row"><span>一级原料</span><strong>${summary.rawResourceCount}</strong></div>
      <div class="summary-row"><span>总物品数</span><strong>${summary.itemCount}</strong></div>
    `;
    el.headerStatus.textContent = "就绪";

    if (payload.suggestions !== undefined) renderSuggestions(payload.suggestions);
    if (typeof payload.viewerBase === "string" && payload.viewerBase.length > 0) {
      plannerViewerBase = payload.viewerBase;
    }
    markViewerBaseReady();
    saveSettings();
  } catch (error) {
    el.headerStatus.textContent = `加载失败：${error.message}`;
    // 失败也放行，避免自动出图一直等一个不会到来的地址。
    markViewerBaseReady();
  }
}

function renderSuggestions(items) {
  if (!Array.isArray(items) || items.length === 0) return;
  el.suggestions.innerHTML = items
    .map((text) => `<button type="button" class="suggestion">${escapeHtml(text)}</button>`)
    .join("");
  for (const button of el.suggestions.querySelectorAll(".suggestion")) {
    button.addEventListener("click", () => {
      el.chatText.value = button.textContent ?? "";
      el.chatText.focus();
    });
  }
}

// ── 对话 ──

async function sendMessage() {
  if (state.busy) return;
  const question = el.chatText.value.trim();
  if (question.length === 0) return;
  if (el.apiKey.value.trim().length === 0) {
    el.chatEmpty.hidden = true;
    appendMessage("system", "请先在「AI 连接设置」里填入 API Key。");
    return;
  }

  state.busy = true;
  el.sendButton.disabled = true;
  el.chatText.value = "";
  el.chatEmpty.hidden = true;
  appendMessage("user", question);
  const pending = appendMessage("assistant", "正在思考…");

  try {
    const response = await fetch("/api/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: state.profile,
        baseUrl: el.baseUrl.value,
        model: el.model.value,
        apiKey: el.apiKey.value,
        question,
        history: state.history,
        draft: state.draft,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "请求失败");

    pending.remove();
    appendMessage("assistant", payload.answer);
    state.history = Array.isArray(payload.transcript) ? payload.transcript : state.history;
    if (payload.draft !== undefined) state.draft = payload.draft;

    let rendered = false;
    for (const event of payload.events ?? []) {
      if (event.type === "report") {
        renderReport(event.report);
        rendered = true;
      }
    }
    if (Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
      appendToolTrace(payload.toolCalls);
    }
    // 求解成功后自动排布并展示产线，不需要用户再点任何按钮。
    if (rendered) void autoRenderBlueprint();
  } catch (error) {
    pending.remove();
    appendMessage("system", `请求失败：${error.message}`);
  } finally {
    state.busy = false;
    el.sendButton.disabled = false;
  }
}

function appendMessage(role, text) {
  const node = document.createElement("div");
  node.className = `message message-${role}`;
  node.textContent = text;
  el.chatLog.append(node);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
  return node;
}

function appendToolTrace(toolCalls) {
  const node = document.createElement("details");
  node.className = "tool-trace";
  const names = toolCalls.map((call) => call.name).join(" → ");
  node.innerHTML = `<summary>工具调用：${escapeHtml(names)}</summary><pre>${escapeHtml(JSON.stringify(toolCalls, null, 2))}</pre>`;
  el.chatLog.append(node);
  el.chatLog.scrollTop = el.chatLog.scrollHeight;
}

// ── 结果面板 ──

function renderReport(report) {
  state.lastReport = report;
  const sections = [];

  sections.push(`
    <section class="result-block">
      <h3>目标产出</h3>
      <ul class="plain-list">
        ${report.targets.map((target) => `<li>${escapeHtml(target.name)} <strong>${target.perMinute}</strong>/min</li>`).join("")}
      </ul>
    </section>
  `);

  const machines = Array.isArray(report.machineTotals) ? report.machineTotals : [];
  sections.push(`
    <section class="result-block">
      <h3>设备清单 <span class="muted">共 ${report.totalDeviceCount} 台 · 耗电 ${report.powerDemandKw ?? 0} kW</span></h3>
      <table class="data-table">
        <thead><tr><th>设备</th><th>台数</th></tr></thead>
        <tbody>
          ${machines.map((row) => `<tr><td>${escapeHtml(row.machineName)}</td><td>${row.deviceCount}</td></tr>`).join("")}
        </tbody>
      </table>
    </section>
  `);

  if (report.shortages.length > 0) {
    sections.push(`
      <section class="result-block result-warn">
        <h3>缺料 <span class="muted">共 ${report.shortages.length} 项</span></h3>
        <table class="data-table">
          <thead><tr><th>物料</th><th>缺口</th><th>说明</th></tr></thead>
          <tbody>
            ${report.shortages.map((row) => `
              <tr>
                <td>${escapeHtml(row.name)}</td>
                <td>${row.missingPerMinute}/min</td>
                <td>${row.hasNoRecipe ? "无配方，需外部供应" : "上游不足"}</td>
              </tr>
            `).join("")}
          </tbody>
        </table>
      </section>
    `);
  }

  if (report.surpluses.length > 0) {
    sections.push(`
      <section class="result-block">
        <h3>副产物</h3>
        <ul class="plain-list">
          ${report.surpluses.map((row) => `<li>${escapeHtml(row.name)} <strong>${row.perMinute}</strong>/min</li>`).join("")}
        </ul>
      </section>
    `);
  }

  if (report.cycles.length > 0) {
    sections.push(`
      <section class="result-block result-error">
        <h3>物料循环</h3>
        <ul class="plain-list">
          ${report.cycles.map((row) => `<li>${escapeHtml(row.message)}</li>`).join("")}
        </ul>
      </section>
    `);
  }

  el.resultContent.innerHTML = sections.join("");
}

// ── 蓝图：求解成功后自动出图 ──

/** 当前查看器 iframe 与它的连接状态。 */
const viewer = {
  frame: null,
  ready: false,
  running: false,
  origin: null,
  messageHandler: null,
};

function createBlueprintViewer(blueprintUrl) {
  // 蓝图地址必须是绝对 URL，embed 页要跨源读取。
  const absolute = new URL(blueprintUrl, location.href).href;

  // 上游只接受 HTTPS 或「双向 loopback HTTP」；不满足时提前说清原因，
  // 避免用户对着空白框猜。
  const viewerOrigin = new URL(plannerViewerBase);
  const isLoopback = (hostname) => ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
  const bothLoopback = viewerOrigin.protocol === "http:" && isLoopback(viewerOrigin.hostname)
    && absolute.startsWith("http://") && isLoopback(new URL(absolute).hostname);
  const httpsPair = viewerOrigin.protocol === "https:" && absolute.startsWith("https://");
  if (!bothLoopback && !httpsPair) {
    el.blueprintHint.textContent =
      `预览需要 HTTPS 或双向 loopback。查看器=${plannerViewerBase} 蓝图=${new URL(absolute).origin}。`
      + ` 可在 IndustrialPlanner 中导入：${absolute}`;
    el.blueprintStatus.textContent = "无法预览";
    console.warn("[blueprint] 预览被拒绝", { plannerViewerBase, absolute, bothLoopback, httpsPair });
    return;
  }

  const src = new URL(plannerViewerBase);
  src.searchParams.set("embed", "blueprint");
  src.searchParams.set("blueprintUrl", absolute);
  src.searchParams.set("showBase", "0");
  src.searchParams.set("view", "blueprint");
  // 先停在暂停状态，让用户看清布局；按「运行仿真」才开跑。
  src.searchParams.set("autoplay", "0");
  src.searchParams.set("animations", "0");

  teardownViewer();

  const frame = document.createElement("iframe");
  frame.className = "blueprint-frame";
  frame.title = "产线布局预览";
  frame.src = src.href;
  el.blueprintFrameWrap.replaceChildren(frame);

  viewer.frame = frame;
  viewer.origin = src.origin;
  viewer.ready = false;
  viewer.running = false;

  // 只接受来自本 iframe 且符合官方通道协议的消息。
  viewer.messageHandler = (event) => {
    if (viewer.frame === null || event.source !== viewer.frame.contentWindow) return;
    if (viewer.origin !== null && event.origin !== viewer.origin) return;
    if (event.origin === "null" || !event.origin) return;
    const message = event.data;
    if (message?.channel !== EMBED_CHANNEL || message.version !== 1) return;

    if (message.state) {
      viewer.ready = message.state.ready === true;
      viewer.running = message.state.runningState === "start";
      el.blueprintToggle.textContent = viewer.running ? "暂停仿真" : "运行仿真";
      el.blueprintToggle.disabled = !viewer.ready;
    }
    if (message.type === "error") {
      el.blueprintHint.textContent = `查看器：${message.error?.message ?? "加载失败"}`;
    }
  };
  window.addEventListener("message", viewer.messageHandler);

  // 就绪连接：官方协议要求先发 connect，之后才会持续回传 state。
  const handshake = () => {
    frame.contentWindow?.postMessage(
      { channel: EMBED_CHANNEL, version: 1, type: "connect" },
      src.origin,
    );
  };
  frame.addEventListener("load", handshake);
  // 跨域 iframe 的 load 可能早于 embed 侧监听就绪，补一次重试。
  setTimeout(handshake, 1200);
}

/** 只发送官方协议里的命令（不含 connect）。 */
function sendViewerAction(command, extra = {}) {
  if (viewer.frame === null || viewer.origin === null) return;
  viewer.frame.contentWindow?.postMessage(
    {
      channel: EMBED_CHANNEL,
      version: 1,
      type: "command",
      requestId: String(Date.now()),
      command,
      ...extra,
    },
    viewer.origin,
  );
}

function teardownViewer() {
  if (viewer.messageHandler !== null) {
    window.removeEventListener("message", viewer.messageHandler);
    viewer.messageHandler = null;
  }
  viewer.frame = null;
  viewer.ready = false;
  viewer.running = false;
  el.blueprintFrameWrap.replaceChildren();
}

/** 求解成功后自动触发的出图流程。 */
async function autoRenderBlueprint() {
  if (state.lastReport === null || !state.lastReport.ok) return;
  if (state.draft.targets.length === 0) return;

  // 查看器地址由 /api/progress 下发；还没拿到时先等它，
  // 否则会用线上默认值去预览本地蓝图，被上游 embed 拒绝。
  if (!viewerBaseReady) {
    // 最多等 5 秒，超时也继续（createBlueprintViewer 会给出明确提示）。
    await Promise.race([
      viewerBaseGate,
      new Promise((resolveTimeout) => setTimeout(resolveTimeout, 5000)),
    ]);
  }

  const signature = JSON.stringify({
    targets: state.draft.targets,
    supplies: state.draft.supplies,
    recipeChoices: state.draft.recipeChoices,
  });
  // 同一份方案已经出过图就不再重复计算。
  if (state.blueprintSignature === signature && viewer.frame !== null) return;
  state.blueprintSignature = signature;

  el.blueprintSection.hidden = false;
  el.blueprintHint.textContent = "";
  el.blueprintStatus.textContent = "正在排布…";
  el.blueprintToggle.disabled = true;

  try {
    const response = await fetch("/api/blueprint/job", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        profile: state.profile,
        request: {
          targets: state.draft.targets,
          supplies: state.draft.supplies,
          recipeChoices: state.draft.recipeChoices,
        },
        attempts: 20,
      }),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "排队失败");

    await pollBlueprintJob(payload.jobId);
  } catch (error) {
    el.blueprintStatus.textContent = "排布失败";
    el.blueprintHint.textContent = error.message;
  }
}

async function pollBlueprintJob(jobId) {
  // 小目标通常 1 秒内完成，复杂产线可能数分钟；这里按 1.5 秒轮询。
  for (let attempt = 0; attempt < 400; attempt += 1) {
    const response = await fetch(`/api/blueprint/job/${encodeURIComponent(jobId)}`);
    const payload = await response.json();
    if (!response.ok) throw new Error(payload.error ?? "查询失败");

    if (payload.status === "pending") {
      el.blueprintStatus.textContent = "排队中…";
    } else if (payload.status === "running") {
      el.blueprintStatus.textContent = "正在摆位布线…";
    } else if (payload.status === "done" && payload.blueprintUrl) {
      el.blueprintStatus.textContent =
        `${payload.blueprintSummary?.entityCount ?? "?"} 个实体 · ${(payload.elapsedMs / 1000).toFixed(1)} 秒`;
      createBlueprintViewer(payload.blueprintUrl);
      el.blueprintHint.textContent = "";
      return;
    } else if (payload.status === "failed") {
      el.blueprintStatus.textContent = "未能排布";
      el.blueprintHint.textContent = payload.message ?? "可在 AI 对话中放宽面积或调整目标。";
      return;
    }
    await new Promise((resolveTick) => setTimeout(resolveTick, 1500));
  }
  el.blueprintStatus.textContent = "超时";
  el.blueprintHint.textContent = "生成时间过长，可稍后在对话中重试。";
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

init();
