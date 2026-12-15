// SPDX-License-Identifier: Apache-2.0
import { BaseCallbackHandler } from "@langchain/core/callbacks/base";
import type { Serialized } from "@langchain/core/load/serializable";
import type { BaseMessage } from "@langchain/core/messages";
import type { LLMResult } from "@langchain/core/outputs";
import {
  type Attributes,
  context,
  type Span,
  SpanKind,
  SpanStatusCode,
  type Tracer,
  type TracerProvider,
  trace,
} from "@opentelemetry/api";
import {
  finishReason,
  GEN_AI,
  type Message,
  type Part,
  parseArguments,
  providerName,
  textOf,
} from "./internal/genai.js";
import { MAX_OPEN_RUNS } from "./internal/limits.js";
import type { Tessary } from "./tessary.js";

const SCOPE = "tessary.langchain";

export interface LangChainOptions {
  /** Where the spans go; defaults to the provider `Tessary.init()` built, else the global one. */
  tracerProvider?: TracerProvider;
}

/**
 * OpenTelemetry GenAI spans for LangChain.js and LangGraph.js runs: chat models as `chat`, plain LLMs as
 * `text_completion`, tools as `execute_tool`, the outermost chain as `invoke_workflow`, other chains as plain spans
 * that keep the run tree. A run's `thread_id` or `conversation_id` metadata becomes `gen_ai.conversation.id`. Message
 * content is added only when `tessary.recordsContent()` is true.
 *
 * ```ts
 * import { TessaryCallbackHandler } from "tessary/langchain";
 * const handler = new TessaryCallbackHandler(tessary);
 * await graph.invoke(input, { callbacks: [handler], metadata: { thread_id: "thread_42" } });
 * ```
 */
export class TessaryCallbackHandler extends BaseCallbackHandler {
  name = "tessary";
  // LangChain runs handlers in the background by default; a span must start before its children and end before the
  // call returns, so this handler is awaited.
  override awaitHandlers = true;
  private readonly tracer: Tracer;
  private readonly recordsContent: () => boolean;
  private readonly runs = new Map<string, Span>();

  constructor(tessary: Tessary, options: LangChainOptions = {}) {
    super();
    const provider = options.tracerProvider ?? tessary.tracerProvider ?? trace.getTracerProvider();
    this.tracer = provider.getTracer(SCOPE);
    this.recordsContent = () => tessary.recordsContent();
  }

  /** @internal For tests. */
  get openRuns(): number {
    return this.runs.size;
  }

  private start(
    runId: string,
    parentRunId: string | undefined,
    name: string,
    kind: SpanKind,
    attributes: Attributes,
    metadata?: Record<string, unknown>,
  ): void {
    const parent = parentRunId ? this.runs.get(parentRunId) : undefined;
    const parentContext = parent ? trace.setSpan(context.active(), parent) : context.active();
    const conversation = metadata?.thread_id ?? metadata?.session_id ?? metadata?.conversation_id;
    if (typeof conversation === "string" && conversation !== "") attributes[GEN_AI.conversationId] = conversation;
    const span = this.tracer.startSpan(name, { kind, attributes }, parentContext);
    this.runs.set(runId, span);
    if (this.runs.size > MAX_OPEN_RUNS) {
      const [oldestId, oldest] = this.runs.entries().next().value as [string, Span];
      this.runs.delete(oldestId);
      oldest.setAttribute(GEN_AI.errorType, "abandoned");
      oldest.setStatus({ code: SpanStatusCode.ERROR, message: "the run never reported completion" });
      oldest.end();
    }
  }

  private finish(runId: string, attributes: Attributes = {}, error?: unknown): void {
    const span = this.runs.get(runId);
    if (span === undefined) return;
    this.runs.delete(runId);
    span.setAttributes(attributes);
    if (error !== undefined && !isControlFlow(error)) {
      const err = error instanceof Error ? error : new Error(String(error));
      span.setAttribute(GEN_AI.errorType, err.name || "Error");
      span.setStatus({ code: SpanStatusCode.ERROR, message: err.message || err.name });
      span.recordException(err);
    }
    span.end();
  }

  override async handleChatModelStart(
    llm: Serialized,
    messages: BaseMessage[][],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const model = modelName(extraParams);
    const attributes: Attributes = { [GEN_AI.operation]: "chat" };
    if (model) attributes[GEN_AI.requestModel] = model;
    const provider = (extraParams?.invocation_params as { _type?: unknown } | undefined)?._type;
    if (typeof provider === "string" && provider.trim() !== "") attributes[GEN_AI.provider] = providerName(provider);
    if (this.recordsContent()) {
      const { system, input } = inputMessages(messages[0] ?? []);
      if (system.length > 0) attributes[GEN_AI.systemInstructions] = JSON.stringify(system);
      if (input.length > 0) attributes[GEN_AI.inputMessages] = JSON.stringify(input);
    }
    this.start(runId, parentRunId, model ? `chat ${model}` : "chat", SpanKind.CLIENT, attributes, metadata);
    void llm;
  }

  override async handleLLMStart(
    llm: Serialized,
    prompts: string[],
    runId: string,
    parentRunId?: string,
    extraParams?: Record<string, unknown>,
    _tags?: string[],
    metadata?: Record<string, unknown>,
  ): Promise<void> {
    const model = modelName(extraParams);
    const attributes: Attributes = { [GEN_AI.operation]: "text_completion" };
    if (model) attributes[GEN_AI.requestModel] = model;
    if (this.recordsContent() && prompts.length > 0) {
      attributes[GEN_AI.inputMessages] = JSON.stringify(
        prompts.map((p): Message => ({ role: "user", parts: [{ type: "text", content: p }] })),
      );
    }
    this.start(
      runId,
      parentRunId,
      model ? `text_completion ${model}` : "text_completion",
      SpanKind.CLIENT,
      attributes,
      metadata,
    );
    void llm;
  }

  override async handleLLMEnd(output: LLMResult, runId: string): Promise<void> {
    this.finish(runId, outputAttributes(output, this.recordsContent()));
  }

  override async handleLLMError(error: unknown, runId: string): Promise<void> {
    this.finish(runId, {}, error);
  }

  override async handleToolStart(
    tool: Serialized,
    input: string,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    metadata?: Record<string, unknown>,
    runName?: string,
    toolCallId?: string,
  ): Promise<void> {
    const name = runName ?? lastId(tool) ?? "tool";
    const attributes: Attributes = {
      [GEN_AI.operation]: "execute_tool",
      [GEN_AI.toolName]: name,
      [GEN_AI.toolType]: "function",
    };
    if (toolCallId) attributes[GEN_AI.toolCallId] = toolCallId;
    if (this.recordsContent()) attributes[GEN_AI.toolArguments] = input;
    this.start(runId, parentRunId, `execute_tool ${name}`, SpanKind.INTERNAL, attributes, metadata);
  }

  override async handleToolEnd(output: unknown, runId: string): Promise<void> {
    const attributes: Attributes = {};
    if (this.recordsContent()) {
      const content = (output as { content?: unknown } | null)?.content ?? output;
      attributes[GEN_AI.toolResult] = typeof content === "string" ? content : JSON.stringify(content);
    }
    this.finish(runId, attributes);
  }

  override async handleToolError(error: unknown, runId: string): Promise<void> {
    this.finish(runId, {}, error);
  }

  // The callback manager calls this as (chain, inputs, runId, parentRunId, tags, metadata, runType, runName), which is
  // not the order the declaration in @langchain/core names; the parameters follow what is actually passed.
  override async handleChainStart(
    chain: Serialized,
    _inputs: unknown,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    metadata?: Record<string, unknown>,
    _runType?: string,
    runName?: string,
  ): Promise<void> {
    const name = runName ?? lastId(chain) ?? "chain";
    const root = parentRunId === undefined;
    const attributes: Attributes = root ? { [GEN_AI.operation]: "invoke_workflow" } : {};
    this.start(runId, parentRunId, root ? `invoke_workflow ${name}` : name, SpanKind.INTERNAL, attributes, metadata);
  }

  override async handleChainEnd(_outputs: unknown, runId: string): Promise<void> {
    this.finish(runId);
  }

  override async handleRetrieverStart(
    retriever: Serialized,
    query: string,
    runId: string,
    parentRunId?: string,
    _tags?: string[],
    metadata?: Record<string, unknown>,
    name?: string,
  ): Promise<void> {
    const label = name ?? lastId(retriever) ?? "retriever";
    const attributes: Attributes = { [GEN_AI.operation]: "retrieval" };
    if (this.recordsContent()) attributes["gen_ai.retrieval.query.text"] = query;
    this.start(runId, parentRunId, `retrieval ${label}`, SpanKind.INTERNAL, attributes, metadata);
  }

  override async handleRetrieverEnd(_documents: unknown[], runId: string): Promise<void> {
    this.finish(runId);
  }

  override async handleRetrieverError(error: unknown, runId: string): Promise<void> {
    this.finish(runId, {}, error);
  }

  override async handleChainError(error: unknown, runId: string): Promise<void> {
    this.finish(runId, {}, error);
  }
}

/** LangGraph steers a graph by throwing these; they end a run without it having failed. */
function isControlFlow(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === "GraphInterrupt" || name === "NodeInterrupt" || name === "ParentCommand";
}

function lastId(serialized: Serialized | undefined): string | undefined {
  const id = (serialized as { id?: unknown } | undefined)?.id;
  return Array.isArray(id) && typeof id.at(-1) === "string" ? (id.at(-1) as string) : undefined;
}

/** From LangChain's own invocation params, never LangSmith's `ls_*` metadata (CONTRIBUTING rule 4). */
function modelName(extraParams?: Record<string, unknown>): string | undefined {
  const params = (extraParams?.invocation_params ?? {}) as Record<string, unknown>;
  for (const value of [params.model, params.model_name, params.modelName]) {
    if (typeof value === "string" && value !== "") return value;
  }
  return undefined;
}

function messageParts(message: BaseMessage): { role: string; parts: Part[] } {
  const type = message.getType();
  const own = (message as { role?: unknown }).role;
  const role =
    type === "human"
      ? "user"
      : type === "ai"
        ? "assistant"
        : type === "generic" && typeof own === "string"
          ? own
          : type;
  const parts: Part[] = [];
  if (type === "tool") {
    parts.push({
      type: "tool_call_response",
      id: (message as { tool_call_id?: string }).tool_call_id,
      response: message.content,
    });
    return { role, parts };
  }
  const text = textOf(message.content);
  if (text) parts.push({ type: "text", content: text });
  for (const call of (message as { tool_calls?: { id?: string; name: string; args?: unknown }[] }).tool_calls ?? []) {
    parts.push({ type: "tool_call", id: call.id, name: call.name, arguments: parseArguments(call.args) });
  }
  return { role, parts };
}

function inputMessages(messages: BaseMessage[]): { system: Part[]; input: Message[] } {
  const system: Part[] = [];
  const input: Message[] = [];
  for (const message of messages) {
    if (message.getType() === "system") {
      const text = textOf(message.content);
      if (text) system.push({ type: "text", content: text });
      continue;
    }
    input.push(messageParts(message));
  }
  return { system, input };
}

function outputAttributes(output: LLMResult, content: boolean): Attributes {
  const attributes: Attributes = {};
  const generation = output.generations[0]?.[0] as
    | { text?: string; message?: BaseMessage; generationInfo?: Record<string, unknown> }
    | undefined;
  const usage = (
    generation?.message as { usage_metadata?: { input_tokens?: number; output_tokens?: number } } | undefined
  )?.usage_metadata;
  const tokenUsage = (output.llmOutput?.tokenUsage ?? {}) as { promptTokens?: number; completionTokens?: number };
  const input = usage?.input_tokens ?? tokenUsage.promptTokens;
  const outputTokens = usage?.output_tokens ?? tokenUsage.completionTokens;
  if (typeof input === "number") attributes[GEN_AI.inputTokens] = input;
  if (typeof outputTokens === "number") attributes[GEN_AI.outputTokens] = outputTokens;
  const reason = generation?.generationInfo?.finish_reason;
  if (typeof reason === "string") attributes[GEN_AI.finishReasons] = [finishReason(reason)];
  const responseModel = (generation?.message as { response_metadata?: { model_name?: unknown } } | undefined)
    ?.response_metadata?.model_name;
  if (typeof responseModel === "string") attributes[GEN_AI.responseModel] = responseModel;
  if (content && generation !== undefined) {
    const message: Message = generation.message
      ? { ...messageParts(generation.message), role: "assistant" }
      : { role: "assistant", parts: generation.text ? [{ type: "text", content: generation.text }] : [] };
    if (typeof reason === "string") message.finish_reason = finishReason(reason);
    attributes[GEN_AI.outputMessages] = JSON.stringify([message]);
  }
  return attributes;
}
