// SPDX-License-Identifier: Apache-2.0
/** OpenTelemetry GenAI semantic-convention names and the role+parts message shape. Not part of the public API. */

export const GEN_AI = {
  operation: "gen_ai.operation.name",
  provider: "gen_ai.provider.name",
  requestModel: "gen_ai.request.model",
  responseModel: "gen_ai.response.model",
  responseId: "gen_ai.response.id",
  finishReasons: "gen_ai.response.finish_reasons",
  inputTokens: "gen_ai.usage.input_tokens",
  outputTokens: "gen_ai.usage.output_tokens",
  inputMessages: "gen_ai.input.messages",
  outputMessages: "gen_ai.output.messages",
  systemInstructions: "gen_ai.system_instructions",
  conversationId: "gen_ai.conversation.id",
  agentName: "gen_ai.agent.name",
  toolName: "gen_ai.tool.name",
  toolCallId: "gen_ai.tool.call.id",
  toolType: "gen_ai.tool.type",
  toolArguments: "gen_ai.tool.call.arguments",
  toolResult: "gen_ai.tool.call.result",
  errorType: "error.type",
} as const;

export type Part =
  | { type: "text"; content: string }
  | { type: "reasoning"; content: string }
  | { type: "tool_call"; id?: string | undefined; name: string; arguments?: unknown }
  | { type: "tool_call_response"; id?: string | undefined; response: unknown };

export interface Message {
  role: string;
  parts: Part[];
  finish_reason?: string;
}

/** Tool arguments as JSON when they parse, else the string as sent. */
export function parseArguments(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

export function textOf(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const texts = content
      .map((part) => {
        if (typeof part === "string") return part;
        const value = part as { type?: string; text?: unknown };
        return (value.type === "text" || value.type === "input_text" || value.type === "output_text") &&
          typeof value.text === "string"
          ? value.text
          : undefined;
      })
      .filter((t): t is string => t !== undefined);
    return texts.length > 0 ? texts.join("") : undefined;
  }
  return undefined;
}

/** A finish reason in the conventions' spelling: `stop`, `length`, `tool_call`, ... */
export function finishReason(framework: string): string {
  const key = framework.trim().toLowerCase();
  switch (key) {
    case "tool_calls":
    case "tool_use":
    case "function_call":
    case "tool_execution":
      return "tool_call";
    case "max_tokens":
      return "length";
    case "end_turn":
    case "stop_sequence":
      return "stop";
    default:
      return key;
  }
}

/**
 * A provider name in the conventions' well-known values (`openai`, `anthropic`, `aws.bedrock`, ...), from a
 * framework's own spelling of it. Unknown names are lower-cased with separators as underscores. Same table as Java.
 */
export function providerName(framework: string): string {
  const key = framework.trim().toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  return PROVIDERS[key] ?? key;
}

const PROVIDERS: Record<string, string> = {
  open_ai: "openai",
  openai: "openai",
  azure_open_ai: "azure.ai.openai",
  azure_openai: "azure.ai.openai",
  azure: "azure.ai.openai",
  anthropic: "anthropic",
  amazon_bedrock: "aws.bedrock",
  bedrock: "aws.bedrock",
  bedrock_converse: "aws.bedrock",
  aws_bedrock: "aws.bedrock",
  google_ai_gemini: "gcp.gemini",
  google_genai: "gcp.gemini",
  gemini: "gcp.gemini",
  google_vertex_ai_gemini: "gcp.vertex_ai",
  google_vertex_ai_anthropic: "gcp.vertex_ai",
  vertex_ai: "gcp.vertex_ai",
  vertexai: "gcp.vertex_ai",
  mistral_ai: "mistral_ai",
  mistralai: "mistral_ai",
  mistral: "mistral_ai",
  ollama: "ollama",
  watsonx: "ibm.watsonx.ai",
  watsonx_ai: "ibm.watsonx.ai",
  cohere: "cohere",
  deepseek: "deepseek",
  groq: "groq",
  perplexity: "perplexity",
  microsoft_foundry: "azure.ai.inference",
  azure_ai_inference: "azure.ai.inference",
  github_models: "github_models",
};
