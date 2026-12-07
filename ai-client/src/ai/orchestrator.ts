/**
 * 编排循环。
 *
 * 一次用户提问 → 多轮工具调用 → 最终文本回答。
 * 每轮都做三件事：调用模型、执行工具、把结果回灌。
 *
 * 循环有硬上限，避免模型陷入死循环；工具报错不会中断对话，
 * 而是作为 tool 消息回给模型让它自己纠正。
 */
import type { ChatMessage, ProviderConfig } from "./provider";
import { ProviderError, chatCompletion } from "./provider";
import { createToolDefinitions, createEmptyDraft, type PlanningDraft, type ToolRuntime, type ToolUiEvent } from "./tools";
import { buildSystemPrompt } from "./prompts";
import { summarizeCatalog } from "../core/catalog";
import type { SolverContext } from "../core/solver";
import type { ProgressProfile } from "../progress/model";

const MAX_TOOL_ROUNDS = 8;

export interface AgentTurnInput {
  readonly question: string;
  /** 之前的对话历史；由调用方维护，不含本次提问。 */
  readonly history: readonly ChatMessage[];
  readonly draft: PlanningDraft;
  readonly signal?: AbortSignal;
}

export interface AgentTurnResult {
  readonly answer: string;
  readonly draft: PlanningDraft;
  readonly uiEvents: readonly ToolUiEvent[];
  /** 追加到历史的完整消息序列（含工具往返），便于多轮对话延续。 */
  readonly transcript: readonly ChatMessage[];
  readonly toolCalls: readonly { name: string; arguments: string }[];
}

export interface AgentOptions {
  readonly provider: ProviderConfig;
  readonly context: SolverContext;
  readonly profile: ProgressProfile;
}

export async function runAgentTurn(options: AgentOptions, input: AgentTurnInput): Promise<AgentTurnResult> {
  const tools = createToolDefinitions();
  const toolByName = new Map(tools.map((tool) => [tool.schema.name, tool]));
  const draft: PlanningDraft = cloneDraft(input.draft);
  const runtime: ToolRuntime = {
    context: options.context,
    draft,
    profile: options.profile,
    lastReport: null,
  };

  const summary = summarizeCatalog(options.context.registry, options.context.index);
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt({ profile: options.profile, summary }) },
    ...input.history,
    { role: "user", content: input.question },
  ];

  const uiEvents: ToolUiEvent[] = [];
  const toolCalls: { name: string; arguments: string }[] = [];

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const response = await chatCompletion(options.provider, {
      messages,
      tools: tools.map((tool) => tool.schema),
      signal: input.signal,
    });

    if (response.toolCalls.length === 0) {
      const answer = (response.content ?? "").trim();
      messages.push({ role: "assistant", content: answer });
      return {
        answer: answer.length > 0 ? answer : "（模型没有返回内容）",
        draft,
        uiEvents,
        transcript: messages,
        toolCalls,
      };
    }

    messages.push({
      role: "assistant",
      content: response.content,
      tool_calls: response.toolCalls,
    });

    for (const call of response.toolCalls) {
      toolCalls.push({ name: call.function.name, arguments: call.function.arguments });
      const tool = toolByName.get(call.function.name);
      if (tool === undefined) {
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `未知工具：${call.function.name}。可用工具：${[...toolByName.keys()].join("、")}`,
        });
        continue;
      }
      try {
        const outcome = tool.run(runtime, call.function.arguments);
        messages.push({ role: "tool", tool_call_id: call.id, content: outcome.text });
        if (outcome.event !== undefined) uiEvents.push(outcome.event);
      } catch (error) {
        // 参数错误回给模型，让它自己修正后重试，而不是让整次请求失败。
        messages.push({
          role: "tool",
          tool_call_id: call.id,
          content: `工具执行失败：${describeError(error)}`,
        });
      }
    }
  }

  // 轮数耗尽时强制收口，避免用户空等。
  messages.push({
    role: "user",
    content: "请根据目前已获得的信息，直接给出结论，不要再调用工具。",
  });
  const finalResponse = await chatCompletion(options.provider, {
    messages,
    signal: input.signal,
  });
  const answer = (finalResponse.content ?? "").trim() || "工具调用轮数达到上限，请缩小问题范围后重试。";
  messages.push({ role: "assistant", content: answer });
  return { answer, draft, uiEvents, transcript: messages, toolCalls };
}

function describeError(error: unknown): string {
  if (error instanceof ProviderError) return error.message;
  if (error instanceof Error) return error.message;
  return String(error);
}

function cloneDraft(draft: PlanningDraft): PlanningDraft {
  return {
    targets: draft.targets.map((target) => ({ ...target })),
    supplies: draft.supplies.map((supply) => ({ ...supply })),
    recipeChoices: { ...draft.recipeChoices },
  };
}

/** 只保留最近若干条对话，防止历史无限增长撑爆上下文。 */
export function trimHistory(history: readonly ChatMessage[], maxMessages = 24): ChatMessage[] {
  if (history.length <= maxMessages) return [...history];
  // 优先保留 user/assistant 的纯文本往返，丢掉旧工具细节。
  const textOnly = history.filter((message) => message.role === "user" || (message.role === "assistant" && message.tool_calls === undefined));
  return textOnly.slice(-maxMessages);
}

export { createEmptyDraft };
