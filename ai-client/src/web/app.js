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
  blueprintButton: document.getElementById("blueprint-button"),
  blueprintHint: document.getElementById("blueprint-hint"),
  headerStatus: document.getElementById("header-status"),
};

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

  el.blueprintButton.addEventListener("click", () => {
    void generateBlueprint();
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
    saveSettings();
  } catch (error) {
    el.headerStatus.textContent = `加载失败：${error.message}`;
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

    for (const event of payload.events ?? []) {
      if (event.type === "report") renderReport(event.report);
    }
    if (Array.isArray(payload.toolCalls) && payload.toolCalls.length > 0) {
      appendToolTrace(payload.toolCalls);
    }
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
  // 求解成功才允许生成蓝图；失败时生成没有意义。
  el.blueprintButton.disabled = !report.ok;
  el.blueprintHint.textContent = report.ok ? "把方案排成可导入的游戏蓝图" : "方案未通过验收，无法生成蓝图";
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

// ── 蓝图生成 ──

async function generateBlueprint() {
  if (state.lastReport === null || state.busy) return;
  const targetItemIds = state.draft.targets;
  if (targetItemIds.length === 0) {
    el.blueprintHint.textContent = "还没有规划目标";
    return;
  }

  el.blueprintButton.disabled = true;
  el.blueprintHint.textContent = "正在摆位布线，可能需要一两分钟…";
  try {
    const response = await fetch("/api/blueprint", {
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
    if (!response.ok) throw new Error(payload.error ?? "生成失败");

    if (payload.ok) {
      const summary = payload.blueprintSummary;
      el.blueprintHint.textContent =
        `已生成：${summary?.entityCount ?? "?"} 个实体，尝试 ${payload.attempts} 次，用时 ${(payload.elapsedMs / 1000).toFixed(1)} 秒`;
      appendMessage("system", `蓝图已生成，文件位于：${payload.artifactPath}`);
    } else {
      el.blueprintHint.textContent = payload.message ?? "未能生成蓝图";
      appendMessage("system", payload.message ?? "未能生成蓝图");
    }
  } catch (error) {
    el.blueprintHint.textContent = `生成失败：${error.message}`;
  } finally {
    el.blueprintButton.disabled = !(state.lastReport?.ok === true);
  }
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

init();
