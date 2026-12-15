// SPDX-License-Identifier: Apache-2.0
import type { TracingProcessor } from "@openai/agents";
import { addTraceProcessor, setTraceProcessors } from "@openai/agents";
import { type TracerProvider, trace } from "@opentelemetry/api";
import { AgentsProcessor } from "./internal/agents.js";
import type { Tessary } from "./tessary.js";

const SCOPE = "tessary.openai-agents";

export interface OpenAIAgentsOptions {
  /** Where the spans go; defaults to the provider `Tessary.init()` built, else the global one. */
  tracerProvider?: TracerProvider;
  /**
   * `false` also stops the Agents SDK sending its own traces to OpenAI's hosted tracing, as the Python SDK's
   * `openai_trace_export=False`: Tessary's processor replaces the registered ones. Defaults to `true`.
   */
  openaiTraceExport?: boolean;
}

/**
 * Turns the OpenAI Agents SDK's own traces into OpenTelemetry GenAI spans: agents as `invoke_agent`, model calls as
 * `chat`, tools as `execute_tool`, and the trace's `groupId` as `gen_ai.conversation.id`. Message content is added only
 * when `tessary.recordsContent()` is true.
 *
 * ```ts
 * import { instrumentOpenAIAgents } from "tessary/openai-agents";
 * instrumentOpenAIAgents(tessary);
 * ```
 *
 * The SDK's default exporter to OpenAI keeps running alongside unless `openaiTraceExport: false`.
 */
export function instrumentOpenAIAgents(tessary: Tessary, options: OpenAIAgentsOptions = {}): TracingProcessor {
  const processor = openAIAgentsProcessor(tessary, options);
  if (options.openaiTraceExport === false) setTraceProcessors([processor]);
  else addTraceProcessor(processor);
  return processor;
}

/** The processor `instrumentOpenAIAgents` registers, for `setTraceProcessors`. */
export function openAIAgentsProcessor(tessary: Tessary, options: OpenAIAgentsOptions = {}): TracingProcessor {
  const provider = options.tracerProvider ?? tessary.tracerProvider ?? trace.getTracerProvider();
  return new AgentsProcessor(provider.getTracer(SCOPE), () => tessary.recordsContent());
}
