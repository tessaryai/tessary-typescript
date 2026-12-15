// SPDX-License-Identifier: Apache-2.0
import {
  setTraceProcessors,
  setTracingDisabled,
  withAgentSpan,
  withCustomSpan,
  withFunctionSpan,
  withGenerationSpan,
  withHandoffSpan,
  withResponseSpan,
  withTrace,
} from "@openai/agents";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Tessary } from "../src/index.js";
import { AgentsProcessor, MAX_OPEN_SPANS } from "../src/internal/agents.js";
import { instrumentOpenAIAgents, openAIAgentsProcessor } from "../src/openai-agents.js";
import { useAsyncContext } from "./helpers.js";

beforeAll(() => useAsyncContext());
afterEach(() => setTraceProcessors([]));

function setup(content: boolean) {
  const exporter = new InMemorySpanExporter();
  const p = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const processor = new AgentsProcessor(p.getTracer("t"), () => content);
  setTraceProcessors([processor]);
  setTracingDisabled(false);
  return { exporter, processor };
}

async function run() {
  await withTrace(
    "refund workflow",
    async () => {
      await withAgentSpan(
        async () => {
          await withGenerationSpan(async () => undefined, {
            data: {
              model: "gpt-test",
              input: [
                { role: "system", content: "You handle refunds." },
                { role: "user", content: [{ type: "text", text: "Where is A-17?" }] },
                { role: "tool", tool_call_id: "c0", content: "earlier" },
              ],
              // As OpenAIChatCompletionsModel records it: the raw ChatCompletion, and no span-level usage on success.
              output: [
                {
                  id: "chatcmpl-1",
                  model: "gpt-test-0611",
                  choices: [
                    {
                      message: {
                        role: "assistant",
                        content: null,
                        tool_calls: [{ id: "c1", function: { name: "lookup", arguments: '{"order":"A-17"}' } }],
                      },
                      finish_reason: "tool_calls",
                    },
                  ],
                  usage: { prompt_tokens: 12, completion_tokens: 3 },
                },
              ],
            },
          });
          await withFunctionSpan(async () => undefined, {
            data: { name: "lookup", input: '{"order":"A-17"}', output: "shipped" },
          });
          // As OpenAIResponsesModel does: the input and response are set on the span while the call runs.
          await withResponseSpan(async (span) => {
            Object.assign(span.spanData, {
              response_id: "resp_1",
              _input: [
                { role: "developer", content: "Be brief." },
                { role: "user", content: [{ type: "input_text", text: "And now?" }] },
                { type: "function_call", call_id: "c1", name: "lookup", arguments: "{}" },
                { type: "function_call_output", call_id: "c1", output: "shipped" },
              ],
              _response: {
                model: "gpt-resp",
                instructions: "Answer politely.",
                usage: { input_tokens: 5, output_tokens: 2 },
                output: [
                  { type: "reasoning", summary: [{ type: "output_text", text: "thinking" }] },
                  { type: "message", role: "assistant", content: [{ type: "output_text", text: "It shipped." }] },
                ],
              },
            });
          });
          await withHandoffSpan(async () => undefined, { data: { from_agent: "triage", to_agent: "refunds" } });
          await withCustomSpan(
            async (span) => {
              span.setError({ message: "boom" });
            },
            { data: { name: "custom-step", data: {} } },
          );
        },
        { data: { name: "refunds" } },
      );
    },
    { groupId: "conv-9" },
  );
}

describe("OpenAI Agents SDK", () => {
  it("turns agent traces into GenAI spans with the group as the conversation", async () => {
    const { exporter, processor } = setup(true);
    await run();
    const spans = exporter.getFinishedSpans();
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    const root = byName["invoke_workflow refund workflow"];
    expect(root?.attributes["gen_ai.conversation.id"]).toBe("conv-9");
    const agent = byName["invoke_agent refunds"];
    expect(agent?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(agent?.attributes["gen_ai.agent.name"]).toBe("refunds");
    const chat = byName["chat gpt-test"];
    // Bug: Chat Completions model spans had no token usage, and with content on an empty output.
    expect(chat?.attributes).toMatchObject({
      "gen_ai.operation.name": "chat",
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 3,
      "gen_ai.response.id": "chatcmpl-1",
      "gen_ai.response.model": "gpt-test-0611",
      "gen_ai.conversation.id": "conv-9",
    });
    expect(chat?.attributes["gen_ai.response.finish_reasons"]).toEqual(["tool_call"]);
    expect(JSON.parse(String(chat?.attributes["gen_ai.system_instructions"]))).toEqual([
      { type: "text", content: "You handle refunds." },
    ]);
    expect(JSON.parse(String(chat?.attributes["gen_ai.output.messages"]))).toEqual([
      {
        role: "assistant",
        parts: [{ type: "tool_call", id: "c1", name: "lookup", arguments: { order: "A-17" } }],
        finish_reason: "tool_call",
      },
    ]);
    expect(byName["execute_tool lookup"]?.attributes["gen_ai.tool.call.result"]).toBe("shipped");
    const response = byName["chat gpt-resp"];
    expect(response?.attributes).toMatchObject({ "gen_ai.response.id": "resp_1", "gen_ai.provider.name": "openai" });
    expect(String(response?.attributes["gen_ai.input.messages"])).toContain("tool_call_response");
    expect(String(response?.attributes["gen_ai.system_instructions"])).toContain("Answer politely.");
    expect(String(response?.attributes["gen_ai.output.messages"])).toContain("reasoning");
    expect(byName["handoff triage -> refunds"]).toBeDefined();
    expect(byName["custom-step"]?.status.code).toBe(2);
    expect(byName["custom-step"]?.attributes["error.type"]).toBe("custom_error");
    // Bug: spans of a finished trace stay in memory.
    expect(processor.openSpans).toBe(0);
  });

  it("records no content unless turned on", async () => {
    const { exporter } = setup(false);
    await run();
    for (const span of exporter.getFinishedSpans()) {
      expect(span.attributes["gen_ai.input.messages"]).toBeUndefined();
      expect(span.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    }
  });

  it("ends children a trace leaves open, and bounds open spans", async () => {
    const { exporter, processor } = setup(false);
    await processor.onTraceStart({ traceId: "trace_a", name: "w", groupId: null } as never);
    await processor.onSpanStart({
      traceId: "trace_a",
      spanId: "child",
      parentId: null,
      spanData: { type: "agent", name: "a" },
      startedAt: null,
    } as never);
    await processor.onTraceEnd({ traceId: "trace_a", name: "w", groupId: null } as never);
    // Bug: an abandoned streamed run left its child spans in memory for the life of the process.
    expect(processor.openSpans).toBe(0);
    expect(exporter.getFinishedSpans().find((s) => s.name === "invoke_agent a")?.attributes["error.type"]).toBe(
      "abandoned",
    );
    for (let i = 0; i <= MAX_OPEN_SPANS; i++) {
      await processor.onSpanStart({
        traceId: "t",
        spanId: `s${i}`,
        parentId: null,
        spanData: { type: "task", name: "n" },
        startedAt: null,
      } as never);
    }
    expect(processor.openSpans).toBe(MAX_OPEN_SPANS);
    await processor.shutdown();
  });

  it("registers alongside the default exporter, and shuts down cleanly", async () => {
    const tessary = Tessary.create({ endpoint: "https://t.example", token: "t", env: {} });
    const processor = instrumentOpenAIAgents(tessary);
    expect(openAIAgentsProcessor(tessary, { tracerProvider: trace.getTracerProvider() })).toBeDefined();
    await processor.onTraceStart({ traceId: "trace_x", name: "w", groupId: null } as never);
    await processor.onSpanStart({
      traceId: "trace_x",
      spanId: "s1",
      parentId: null,
      spanData: { type: "task", name: "t" },
      startedAt: null,
    } as never);
    await processor.forceFlush();
    await processor.shutdown();
    await tessary.shutdown();
  });
});
