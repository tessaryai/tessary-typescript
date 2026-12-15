// SPDX-License-Identifier: Apache-2.0
import type { Attributes } from "@opentelemetry/api";

/**
 * Whether a span is an LLM call, the way Tessary's ingest decides it, so the call site lands on exactly the spans
 * ingest treats as one. Not part of the public API.
 */
const LLM_OPERATIONS = new Set(["chat", "text_completion", "generate_content"]);
const OTHER_OPERATIONS = new Set([
  "invoke_agent",
  "create_agent",
  "invoke_workflow",
  "execute_tool",
  "embeddings",
  "retrieval",
  "rerank",
  "guardrail",
  "plan",
  "reasoning",
  "handoff",
  // The Vercel AI SDK's decision operation wraps model calls that get their own chat spans.
  "decide",
]);
const OPENINFERENCE: Record<string, string> = {
  LLM: "chat",
  AGENT: "invoke_agent",
  TOOL: "execute_tool",
  RETRIEVER: "retrieval",
  RERANKER: "retrieval",
  EMBEDDING: "embeddings",
  CHAIN: "invoke_workflow",
};
const TRACELOOP: Record<string, string> = {
  llm: "chat",
  agent: "invoke_agent",
  tool: "execute_tool",
  workflow: "invoke_workflow",
  task: "invoke_workflow",
};
const OPENINFERENCE_MARKERS = [
  "openinference.span.kind",
  "llm.model_name",
  "llm.input_messages",
  "llm.output_messages",
];
const OPENINFERENCE_PREFIXES = OPENINFERENCE_MARKERS.map((m) => `${m}.`);

const nonBlank = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

export function isLlmCall(attributes: Attributes): boolean {
  let operation: string | undefined;
  let model: unknown;
  const keys = Object.keys(attributes);
  if (keys.some((k) => OPENINFERENCE_MARKERS.includes(k) || OPENINFERENCE_PREFIXES.some((p) => k.startsWith(p)))) {
    const kind = attributes["openinference.span.kind"];
    operation = typeof kind === "string" ? OPENINFERENCE[kind.trim().toUpperCase()] : undefined;
    model = attributes["llm.model_name"];
  } else {
    operation = nonBlank(attributes["gen_ai.operation.name"]);
    if (operation === undefined) {
      const kind = attributes["traceloop.span.kind"];
      if (kind !== undefined) operation = TRACELOOP[String(kind).trim().toLowerCase()];
    }
    model = attributes["gen_ai.request.model"];
  }
  if (operation !== undefined && LLM_OPERATIONS.has(operation)) return true;
  if (operation !== undefined && (OTHER_OPERATIONS.has(operation) || operation.includes("memory"))) return false;
  return nonBlank(model) !== undefined;
}
