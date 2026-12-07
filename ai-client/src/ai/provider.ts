/**
 * OpenAI 兼容提供方。
 *
 * 只依赖标准 fetch，不引入 SDK，便于对接 DeepSeek / Moonshot / 本地 vLLM 等。
 * 走 `/chat/completions` 与 tool calling。
 */

export interface ProviderConfig {
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly model: string;
  readonly temperature?: number;
}

export interface ChatToolCall {
  readonly id: string;
  readonly type: "function";
  readonly function: { readonly name: string; readonly arguments: string };
}

export interface ChatMessage {
  readonly role: "system" | "user" | "assistant" | "tool";
  readonly content: string | null;
  readonly tool_calls?: readonly ChatToolCall[];
  readonly tool_call_id?: string;
}

export interface ToolSchema {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
}

export interface ChatCompletionRequest {
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolSchema[];
  readonly signal?: AbortSignal;
}

export interface ChatCompletionResponse {
  readonly content: string | null;
  readonly toolCalls: readonly ChatToolCall[];
}

export class ProviderError extends Error {
  constructor(message: string, readonly status?: number) {
    super(message);
    this.name = "ProviderError";
  }
}

/** 一次对话补全。工具调用与文本内容可能同时出现，交由编排层决定后续。 */
export async function chatCompletion(
  config: ProviderConfig,
  request: ChatCompletionRequest,
): Promise<ChatCompletionResponse> {
  const url = `${normalizeBaseUrl(config.baseUrl)}/chat/completions`;
  const body: Record<string, unknown> = {
    model: config.model,
    messages: request.messages,
    temperature: config.temperature ?? 0.2,
  };
  if (request.tools !== undefined && request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({
      type: "function",
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    body.tool_choice = "auto";
  }

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${config.apiKey}`,
    },
    body: JSON.stringify(body),
    signal: request.signal,
  });

  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new ProviderError(
      `AI 服务返回 ${response.status}：${truncate(text, 500)}`,
      response.status,
    );
  }

  const payload = (await response.json()) as {
    choices?: { message?: { content?: string | null; tool_calls?: ChatToolCall[] } }[];
  };
  const message = payload.choices?.[0]?.message;
  return {
    content: message?.content ?? null,
    toolCalls: message?.tool_calls ?? [],
  };
}

function normalizeBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.length === 0) throw new ProviderError("AI 服务地址为空。");
  // 允许用户只填到域名，自动补 /v1。
  if (/\/v\d+$/.test(trimmed)) return trimmed;
  return `${trimmed}/v1`;
}

function truncate(value: string, max: number): string {
  return value.length <= max ? value : `${value.slice(0, max)}…`;
}

/** 常见服务商的默认地址，供界面快速选择。 */
export const PROVIDER_PRESETS = [
  { id: "openai", name: "OpenAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
  { id: "deepseek", name: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { id: "moonshot", name: "Moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "moonshot-v1-8k" },
  { id: "ollama", name: "Ollama 本地", baseUrl: "http://127.0.0.1:11434/v1", model: "qwen2.5" },
] as const;
