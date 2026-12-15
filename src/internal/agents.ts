// SPDX-License-Identifier: Apache-2.0
import type { Span as AgentsSpan, Trace as AgentsTrace, TracingProcessor } from "@openai/agents";
import {
  type Attributes,
  context,
  type Span as OtelSpan,
  SpanKind,
  type SpanOptions,
  SpanStatusCode,
  type Tracer,
  trace,
} from "@opentelemetry/api";
import { finishReason, GEN_AI, type Message, type Part, parseArguments, textOf } from "./genai.js";

/** Open spans kept at most; an older one is ended as abandoned, so an abandoned streamed run cannot grow memory. */
export const MAX_OPEN_SPANS = 10_000;

const time = (iso: string | null | undefined): Date | undefined => (iso ? new Date(iso) : undefined);

/** Turns the OpenAI Agents SDK's traces into OpenTelemetry GenAI spans. Not part of the public API. */
export class AgentsProcessor implements TracingProcessor {
  private readonly roots = new Map<string, { span: OtelSpan; groupId: string | null }>();
  private readonly spans = new Map<string, { span: OtelSpan; traceId: string }>();

  constructor(
    private readonly tracer: Tracer,
    private readonly recordsContent: () => boolean,
  ) {}

  async onTraceStart(agentsTrace: AgentsTrace): Promise<void> {
    const attributes: Attributes = { [GEN_AI.operation]: "invoke_workflow" };
    if (agentsTrace.groupId) attributes[GEN_AI.conversationId] = agentsTrace.groupId;
    const span = this.tracer.startSpan(`invoke_workflow ${agentsTrace.name}`, { attributes }, context.active());
    this.roots.set(agentsTrace.traceId, { span, groupId: agentsTrace.groupId });
    if (this.roots.size > MAX_OPEN_SPANS) {
      const [oldestId, oldest] = this.roots.entries().next().value as [string, { span: OtelSpan }];
      this.roots.delete(oldestId);
      abandon(oldest.span);
    }
  }

  async onTraceEnd(agentsTrace: AgentsTrace): Promise<void> {
    // Children still open when their trace ends (an abandoned streamed run) end with it.
    for (const [id, open] of this.spans) {
      if (open.traceId === agentsTrace.traceId) {
        this.spans.delete(id);
        abandon(open.span);
      }
    }
    const root = this.roots.get(agentsTrace.traceId);
    this.roots.delete(agentsTrace.traceId);
    root?.span.end();
  }

  async onSpanStart(span: AgentsSpan<any>): Promise<void> {
    const root = this.roots.get(span.traceId);
    const parent = (span.parentId ? this.spans.get(span.parentId)?.span : undefined) ?? root?.span;
    const parentContext = parent ? trace.setSpan(context.active(), parent) : context.active();
    const data = span.spanData as { type: string; name?: string; model?: string };
    const kind = data.type === "generation" || data.type === "response" ? SpanKind.CLIENT : SpanKind.INTERNAL;
    const started = time(span.startedAt);
    const options: SpanOptions = { kind };
    if (started !== undefined) options.startTime = started;
    const otel = this.tracer.startSpan(spanName(span), options, parentContext);
    if (root?.groupId) otel.setAttribute(GEN_AI.conversationId, root.groupId);
    this.spans.set(span.spanId, { span: otel, traceId: span.traceId });
    if (this.spans.size > MAX_OPEN_SPANS) {
      const [oldestId, oldest] = this.spans.entries().next().value as [string, { span: OtelSpan }];
      this.spans.delete(oldestId);
      abandon(oldest.span);
    }
  }

  async onSpanEnd(span: AgentsSpan<any>): Promise<void> {
    const otel = this.spans.get(span.spanId)?.span;
    this.spans.delete(span.spanId);
    if (otel === undefined) return;
    try {
      otel.updateName(spanName(span));
      otel.setAttributes(attributesFor(span.spanData as Record<string, unknown>, this.recordsContent()));
      if (span.error) {
        otel.setStatus({ code: SpanStatusCode.ERROR, message: span.error.message });
        otel.setAttribute(GEN_AI.errorType, `${(span.spanData as { type: string }).type}_error`);
      }
    } finally {
      otel.end(time(span.endedAt));
    }
  }

  async shutdown(): Promise<void> {
    for (const open of this.spans.values()) open.span.end();
    for (const root of this.roots.values()) root.span.end();
    this.spans.clear();
    this.roots.clear();
  }

  async forceFlush(): Promise<void> {}

  /** For tests. */
  get openSpans(): number {
    return this.spans.size + this.roots.size;
  }
}

function abandon(span: OtelSpan): void {
  span.setAttribute(GEN_AI.errorType, "abandoned");
  span.setStatus({ code: SpanStatusCode.ERROR, message: "the span never reported completion" });
  span.end();
}

function spanName(span: AgentsSpan<any>): string {
  const data = span.spanData as Record<string, any>;
  switch (data.type) {
    case "agent":
      return `invoke_agent ${data.name}`;
    case "generation":
      return data.model ? `chat ${data.model}` : "chat";
    case "response": {
      const model = data._response?.model;
      return typeof model === "string" ? `chat ${model}` : "chat";
    }
    case "function":
      return `execute_tool ${data.name}`;
    case "handoff":
      return `handoff ${data.from_agent ?? "?"} -> ${data.to_agent ?? "?"}`;
    case "guardrail":
      return `guardrail ${data.name}`;
    case "custom":
    case "task":
      return String(data.name ?? data.type);
    case "turn":
      return `turn ${data.turn}`;
    default:
      return String(data.type);
  }
}

export function attributesFor(data: Record<string, any>, content: boolean): Attributes {
  const out: Attributes = {};
  switch (data.type) {
    case "agent":
      out[GEN_AI.operation] = "invoke_agent";
      out[GEN_AI.agentName] = data.name;
      break;
    case "generation": {
      out[GEN_AI.operation] = "chat";
      if (data.model) out[GEN_AI.requestModel] = data.model;
      usage(out, data.usage);
      // OpenAIChatCompletionsModel records the raw ChatCompletion as the output, with its id, model, usage and
      // choices; it sets the span's own usage only on failure paths.
      const completion = completionOf(data.output);
      if (completion !== undefined) {
        if (typeof completion.id === "string") out[GEN_AI.responseId] = completion.id;
        if (typeof completion.model === "string") out[GEN_AI.responseModel] = completion.model;
        const u = (completion.usage ?? {}) as { prompt_tokens?: unknown; completion_tokens?: unknown };
        if (out[GEN_AI.inputTokens] === undefined && typeof u.prompt_tokens === "number") {
          out[GEN_AI.inputTokens] = u.prompt_tokens;
        }
        if (out[GEN_AI.outputTokens] === undefined && typeof u.completion_tokens === "number") {
          out[GEN_AI.outputTokens] = u.completion_tokens;
        }
        const reasons = (completion.choices as { finish_reason?: unknown }[])
          .map((c) => c.finish_reason)
          .filter((r): r is string => typeof r === "string")
          .map(finishReason);
        if (reasons.length > 0) out[GEN_AI.finishReasons] = reasons;
      }
      if (content) {
        const { system, messages } = chatMessages(data.input);
        if (system.length > 0) out[GEN_AI.systemInstructions] = JSON.stringify(system);
        if (messages.length > 0) out[GEN_AI.inputMessages] = JSON.stringify(messages);
        const raw =
          completion !== undefined
            ? (completion.choices as { message?: object; finish_reason?: unknown }[]).map((c) => ({
                ...(c.message ?? {}),
                finish_reason: c.finish_reason,
              }))
            : data.output;
        const output = chatMessages(raw).messages;
        if (output.length > 0) out[GEN_AI.outputMessages] = JSON.stringify(output);
      }
      break;
    }
    case "response": {
      out[GEN_AI.operation] = "chat";
      out[GEN_AI.provider] = "openai";
      const response = (data._response ?? {}) as Record<string, any>;
      if (data.response_id) out[GEN_AI.responseId] = data.response_id;
      if (typeof response.model === "string") {
        out[GEN_AI.requestModel] = response.model;
        out[GEN_AI.responseModel] = response.model;
      }
      usage(out, response.usage);
      if (content) {
        const input = typeof data._input === "string" ? [{ role: "user", content: data._input }] : data._input;
        const { system, messages } = responseItems(input);
        if (typeof response.instructions === "string") system.unshift({ type: "text", content: response.instructions });
        if (system.length > 0) out[GEN_AI.systemInstructions] = JSON.stringify(system);
        if (messages.length > 0) out[GEN_AI.inputMessages] = JSON.stringify(messages);
        const output = responseItems(response.output).messages;
        if (output.length > 0) out[GEN_AI.outputMessages] = JSON.stringify(output);
      }
      break;
    }
    case "function":
      out[GEN_AI.operation] = "execute_tool";
      out[GEN_AI.toolName] = data.name;
      out[GEN_AI.toolType] = "function";
      if (content) {
        if (typeof data.input === "string") out[GEN_AI.toolArguments] = data.input;
        if (typeof data.output === "string") out[GEN_AI.toolResult] = data.output;
      }
      break;
    default:
      break;
  }
  return out;
}

/** The raw ChatCompletion OpenAIChatCompletionsModel puts in a generation span's output, if that is what it holds. */
function completionOf(output: unknown): Record<string, any> | undefined {
  const first = Array.isArray(output) ? output[0] : undefined;
  return first !== null && typeof first === "object" && Array.isArray((first as { choices?: unknown }).choices)
    ? (first as Record<string, any>)
    : undefined;
}

function usage(out: Attributes, value: unknown): void {
  const u = (value ?? {}) as { input_tokens?: unknown; output_tokens?: unknown };
  if (typeof u.input_tokens === "number") out[GEN_AI.inputTokens] = u.input_tokens;
  if (typeof u.output_tokens === "number") out[GEN_AI.outputTokens] = u.output_tokens;
}

/** Chat Completions messages to the conventions' shape. */
function chatMessages(raw: unknown): { system: Part[]; messages: Message[] } {
  const system: Part[] = [];
  const messages: Message[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const m = item as Record<string, any>;
    const text = textOf(m.content);
    if (m.role === "system" || m.role === "developer") {
      if (text) system.push({ type: "text", content: text });
      continue;
    }
    const parts: Part[] = [];
    if (m.role === "tool") {
      parts.push({ type: "tool_call_response", id: m.tool_call_id, response: m.content });
    } else if (text) {
      parts.push({ type: "text", content: text });
    }
    for (const call of Array.isArray(m.tool_calls) ? m.tool_calls : []) {
      parts.push({
        type: "tool_call",
        id: call.id,
        name: call.function?.name,
        arguments: parseArguments(call.function?.arguments),
      });
    }
    const message: Message = { role: String(m.role ?? "assistant"), parts };
    if (typeof m.finish_reason === "string") message.finish_reason = finishReason(m.finish_reason);
    messages.push(message);
  }
  return { system, messages };
}

/** Responses API input and output items to the conventions' shape. */
function responseItems(raw: unknown): { system: Part[]; messages: Message[] } {
  const system: Part[] = [];
  const messages: Message[] = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const m = item as Record<string, any>;
    if (m.type === "function_call") {
      messages.push({
        role: "assistant",
        parts: [{ type: "tool_call", id: m.call_id, name: m.name, arguments: parseArguments(m.arguments) }],
      });
    } else if (m.type === "function_call_output") {
      messages.push({ role: "tool", parts: [{ type: "tool_call_response", id: m.call_id, response: m.output }] });
    } else if (m.type === "reasoning") {
      const text = textOf(m.summary);
      if (text) messages.push({ role: "assistant", parts: [{ type: "reasoning", content: text }] });
    } else if (m.role === "system" || m.role === "developer") {
      const text = textOf(m.content);
      if (text) system.push({ type: "text", content: text });
    } else if (m.role !== undefined || m.type === "message") {
      const text = textOf(m.content);
      messages.push({ role: String(m.role ?? "assistant"), parts: text ? [{ type: "text", content: text }] : [] });
    }
  }
  return { system, messages };
}
