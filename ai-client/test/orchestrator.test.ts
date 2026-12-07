/**
 * 编排循环测试。
 *
 * 用一个进程内的假 AI 服务替换真实 provider，验证：
 * 多轮工具调用 → 求解 → 事件推送 → 最终回答 的完整链路。
 * 这样即使没有 API Key 也能回归核心逻辑。
 */
import { describe, expect, it, vi } from "vitest";
import type { ChatCompletionResponse, ChatToolCall, ChatMessage } from "../src/ai/provider";

const providerCalls: ChatMessage[][] = [];

/**
 * 模拟「理解中文目标 → 查物品 → 设目标 → 求解 → 总结」的完整思考过程。
 *
 * 每次调用按轮次返回预设的 tool_calls，最后返回文本答案。
 */
vi.mock("../src/ai/provider", async () => {
  const actual = await vi.importActual<typeof import("../src/ai/provider")>("../src/ai/provider");
  return {
    ...actual,
    chatCompletion: async (
      _config: unknown,
      request: { messages: ChatMessage[] },
    ): Promise<ChatCompletionResponse> => {
      providerCalls.push([...request.messages]);
      const round = providerCalls.length;

      if (round === 1) {
        return {
          content: "我先确认物品名称。",
          toolCalls: [toolCall("call-1", "search_items", { query: "灼铜块" })],
        };
      }
      if (round === 2) {
        return {
          content: null,
          toolCalls: [toolCall("call-2", "set_targets", {
            targets: [{ itemId: "item_copper_enr2", perMinute: 30 }],
          })],
        };
      }
      if (round === 3) {
        return {
          content: null,
          toolCalls: [toolCall("call-3", "solve_plan", {})],
        };
      }
      return {
        content: "规划完成：灼铜块 30/min 需要约 30.8 台设备，耗电约 602.5 kW，副产污水 150/min。",
        toolCalls: [],
      };
    },
  };
});

function toolCall(id: string, name: string, args: unknown): ChatToolCall {
  return { id, type: "function", function: { name, arguments: JSON.stringify(args) } };
}

const { runAgentTurn, trimHistory } = await import("../src/ai/orchestrator");
const { createEmptyDraft } = await import("../src/ai/tools");
const { createRegistryLookup } = await import("../src/core/catalog");
const { createSolverContext } = await import("../src/core/solver");
const { filterRegistryByProgress, getBaseRegistry } = await import("../src/progress/filter");
const { createDefaultProgressProfile } = await import("../src/progress/model");

const filtered = filterRegistryByProgress(getBaseRegistry(), createDefaultProgressProfile());
const context = createSolverContext(filtered.registry, createRegistryLookup(filtered.registry));

const provider = { baseUrl: "http://mock", apiKey: "mock", model: "mock" };

describe("编排循环", () => {
  it("完成多轮工具调用并给出最终回答", async () => {
    providerCalls.length = 0;
    const result = await runAgentTurn(
      { provider, context, profile: createDefaultProgressProfile() },
      { question: "帮我规划每分钟 30 个灼铜块", history: [], draft: createEmptyDraft() },
    );

    expect(result.answer).toContain("规划完成");
    expect(result.toolCalls.map((call) => call.name)).toEqual([
      "search_items",
      "set_targets",
      "solve_plan",
    ]);
    // 草稿被工具写入
    expect(result.draft.targets).toEqual([{ itemId: "item_copper_enr2", perMinute: 30 }]);
    // 求解结果以事件推给界面
    const reportEvent = result.uiEvents.find((event) => event.type === "report");
    expect(reportEvent).toBeDefined();
    expect(reportEvent!.report.ok).toBe(true);
    expect(reportEvent!.report.machineTotals.length).toBeGreaterThan(0);
    // 对话历史包含完整往返
    expect(result.transcript.some((message) => message.role === "tool")).toBe(true);
  });

  it("工具执行失败时把错误回给模型而不是整轮失败", async () => {
    // 直接调用工具层验证错误会以异常形式抛出，
    // 编排循环捕获后转成 tool 消息（见 orchestrator 的 catch 分支）。
    const { createToolDefinitions } = await import("../src/ai/tools");
    const setTargets = createToolDefinitions().find((tool) => tool.schema.name === "set_targets")!;
    const runtime = {
      context,
      draft: createEmptyDraft(),
      profile: createDefaultProgressProfile(),
      lastReport: null,
    };
    // 未知物品不抛异常，而是返回可读文本让模型纠正。
    const outcome = setTargets.run(
      runtime,
      JSON.stringify({ targets: [{ itemId: "不存在的物品", perMinute: 30 }] }),
    );
    expect(outcome.text).toContain("未知物品");
    expect(runtime.draft.targets).toEqual([]);

    // 参数结构错误则抛异常，由编排层捕获并作为工具消息回灌。
    expect(() => setTargets.run(runtime, JSON.stringify({ targets: "不是数组" }))).toThrow();
  });
});

describe("历史裁剪", () => {
  it("保留最近的纯文本往返，丢弃旧工具细节", () => {
    const history: ChatMessage[] = [];
    for (let index = 0; index < 40; index += 1) {
      history.push({ role: "user", content: `问题 ${index}` });
      history.push({
        role: "assistant",
        content: null,
        tool_calls: [toolCall(`t-${index}`, "search_items", { query: "x" })],
      });
      history.push({ role: "tool", tool_call_id: `t-${index}`, content: "结果" });
      history.push({ role: "assistant", content: `回答 ${index}` });
    }
    const trimmed = trimHistory(history, 10);
    expect(trimmed.length).toBeLessThanOrEqual(10);
    // 不应残留工具消息
    expect(trimmed.some((message) => message.role === "tool")).toBe(false);
    // 保留的是最新的
    expect(trimmed.at(-1)?.content).toContain("回答 39");
  });

  it("短历史原样保留", () => {
    const history: ChatMessage[] = [
      { role: "user", content: "a" },
      { role: "assistant", content: "b" },
    ];
    expect(trimHistory(history, 10)).toHaveLength(2);
  });
});
