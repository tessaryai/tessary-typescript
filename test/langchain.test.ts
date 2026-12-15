// SPDX-License-Identifier: Apache-2.0

import { BaseChatModel } from "@langchain/core/language_models/chat_models";
import { AIMessage, HumanMessage, SystemMessage, ToolMessage } from "@langchain/core/messages";
import type { ChatResult } from "@langchain/core/outputs";
import { RunnableLambda } from "@langchain/core/runnables";
import { tool } from "@langchain/core/tools";
import { FakeLLM } from "@langchain/core/utils/testing";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { beforeAll, describe, expect, it } from "vitest";
import { Tessary } from "../src/index.js";
import { MAX_OPEN_RUNS } from "../src/internal/limits.js";
import { TessaryCallbackHandler } from "../src/langchain.js";
import { useAsyncContext } from "./helpers.js";

beforeAll(() => useAsyncContext());

/** Answers with one scripted message, usage and finish reason included, the way provider chat models do. */
class ScriptedChatModel extends BaseChatModel {
  constructor(private readonly reply: AIMessage) {
    super({});
  }

  _llmType(): string {
    return "scripted";
  }

  async _generate(): Promise<ChatResult> {
    return {
      generations: [{ text: "", message: this.reply, generationInfo: { finish_reason: "tool_calls" } }],
      llmOutput: {},
    };
  }
}

function setup(captureContent: boolean) {
  const exporter = new InMemorySpanExporter();
  const p = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
  const tessary = Tessary.create({ endpoint: "https://t.example", token: "t", env: {}, captureContent });
  return { exporter, handler: new TessaryCallbackHandler(tessary, { tracerProvider: p }), tessary };
}

const lookup = tool(
  async ({ order }: { order: string }) => (order === "BAD" ? Promise.reject(new Error("no order")) : "shipped"),
  {
    name: "lookup_order",
    description: "Finds an order",
    schema: { type: "object", properties: { order: { type: "string" } }, required: ["order"] } as never,
  },
);

async function run(handler: TessaryCallbackHandler, order = "A-17") {
  const model = new ScriptedChatModel(
    new AIMessage({
      content: "",
      tool_calls: [{ id: "call_1", name: "lookup_order", args: { order } }],
      usage_metadata: { input_tokens: 12, output_tokens: 3, total_tokens: 15 },
      response_metadata: { model_name: "gpt-test-2026" },
    } as never),
  );
  const graph = RunnableLambda.from(async (question: string, config) => {
    const reply = await model.invoke(
      [
        new SystemMessage("You handle refunds."),
        new HumanMessage(question),
        new ToolMessage({ content: "earlier", tool_call_id: "c0" }),
      ],
      config,
    );
    await lookup.invoke({ order }, config).catch(() => undefined);
    return reply;
  });
  await graph.invoke("Where is A-17?", {
    callbacks: [handler],
    metadata: { thread_id: "thread-7" },
    runName: "refund-graph",
  });
}

describe("LangChain.js", () => {
  it("takes the conversation from thread_id, session_id or conversation_id, as the Python SDK does", async () => {
    const { exporter, handler, tessary } = setup(false);
    await handler.handleChainStart({ lc: 1, type: "not_implemented", id: ["g"] } as never, {}, "r1", undefined, [], {
      session_id: "sess-9",
    });
    await handler.handleChainEnd({}, "r1");
    expect(exporter.getFinishedSpans()[0]?.attributes["gen_ai.conversation.id"]).toBe("sess-9");
    await tessary.shutdown();
  });

  it("makes workflow, chat and tool spans in the run tree with the thread as conversation", async () => {
    const { exporter, handler, tessary } = setup(true);
    await run(handler);
    const spans = exporter.getFinishedSpans();
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    const root = byName["invoke_workflow refund-graph"];
    expect(root?.attributes["gen_ai.conversation.id"]).toBe("thread-7");
    const chat = spans.find((s) => s.attributes["gen_ai.operation.name"] === "chat");
    expect(chat?.parentSpanContext?.spanId).toBe(root?.spanContext().spanId);
    expect(chat?.attributes).toMatchObject({
      "gen_ai.usage.input_tokens": 12,
      "gen_ai.usage.output_tokens": 3,
      "gen_ai.response.model": "gpt-test-2026",
      "gen_ai.conversation.id": "thread-7",
    });
    expect(JSON.parse(String(chat?.attributes["gen_ai.system_instructions"]))).toEqual([
      { type: "text", content: "You handle refunds." },
    ]);
    const input = JSON.parse(String(chat?.attributes["gen_ai.input.messages"]));
    expect(input[0]).toEqual({ role: "user", parts: [{ type: "text", content: "Where is A-17?" }] });
    expect(input[1].parts[0].type).toBe("tool_call_response");
    expect(JSON.parse(String(chat?.attributes["gen_ai.output.messages"]))[0].parts[0]).toEqual({
      type: "tool_call",
      id: "call_1",
      name: "lookup_order",
      arguments: { order: "A-17" },
    });
    const toolSpan = byName["execute_tool lookup_order"];
    expect(toolSpan?.attributes["gen_ai.tool.call.result"]).toBe("shipped");
    expect(handler.openRuns).toBe(0);
    await tessary.shutdown();
  });

  it("records no content unless turned on, and a failed tool is an error span", async () => {
    const { exporter, handler, tessary } = setup(false);
    await run(handler, "BAD");
    for (const span of exporter.getFinishedSpans()) {
      expect(span.attributes["gen_ai.input.messages"]).toBeUndefined();
      expect(span.attributes["gen_ai.tool.call.arguments"]).toBeUndefined();
    }
    const toolSpan = exporter.getFinishedSpans().find((s) => s.name === "execute_tool lookup_order");
    expect(toolSpan?.status.code).toBe(2);
    await tessary.shutdown();
  });

  it("traces plain LLMs and bounds runs that never end", async () => {
    const { exporter, handler, tessary } = setup(true);
    await new FakeLLM({ response: "Hello" }).invoke("Hi", { callbacks: [handler] });
    const completion = exporter
      .getFinishedSpans()
      .find((s) => s.attributes["gen_ai.operation.name"] === "text_completion");
    expect(String(completion?.attributes["gen_ai.output.messages"])).toContain("Hello");
    for (let i = 0; i <= MAX_OPEN_RUNS; i++) {
      await handler.handleChainStart(
        { lc: 1, type: "not_implemented", id: ["x"] } as never,
        {},
        `run-${i}`,
        "parent",
        undefined,
        undefined,
        undefined,
        `c${i}`,
      );
    }
    // Bug: a run whose end never arrives is held forever.
    expect(handler.openRuns).toBe(MAX_OPEN_RUNS);
    expect(exporter.getFinishedSpans().some((s) => s.attributes["error.type"] === "abandoned")).toBe(true);
    await handler.handleLLMError(new Error("x"), "unknown-run");
    await tessary.shutdown();
  });
});
