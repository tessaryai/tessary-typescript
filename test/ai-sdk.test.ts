// SPDX-License-Identifier: Apache-2.0
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { generateText } from "ai";
import { MockLanguageModelV4 } from "ai/test";
import { beforeAll, describe, expect, it } from "vitest";
import { aiSdkIntegration, callTelemetry, instrumentAiSdk } from "../src/ai-sdk.js";
import { Tessary, withContext } from "../src/index.js";
import { provider, useAsyncContext } from "./helpers.js";

beforeAll(() => useAsyncContext());

function model() {
  return new MockLanguageModelV4({
    provider: "openai.chat",
    modelId: "gpt-test",
    doGenerate: async () => ({
      content: [{ type: "text", text: "It shipped." }],
      finishReason: { unified: "stop", raw: "stop" },
      usage: {
        inputTokens: { total: 12, noCache: 12, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 3, text: 3, reasoning: 0 },
      },
      warnings: [],
    }),
  });
}

function setup(env: Record<string, string | undefined>, captureContent?: boolean) {
  const exporter = new InMemorySpanExporter();
  const tessary = Tessary.create({
    endpoint: "https://t.example",
    token: "t",
    env,
    ...(captureContent !== undefined ? { captureContent } : {}),
    spanProcessorFactory: () => new SimpleSpanProcessor({ exporter }),
  });
  const { provider: p } = provider(tessary);
  return { tessary, exporter, integration: aiSdkIntegration(tessary, { tracerProvider: p }) };
}

describe("Vercel AI SDK", () => {
  it("makes GenAI spans on Tessary's tracer, with Tessary's context, and no content by default", async () => {
    const { tessary, exporter, integration } = setup({});
    await withContext({ sessionId: "s-ai", callSite: "refunds" }, () =>
      generateText({
        model: model(),
        prompt: "Where is A-17?",
        // No recordInputs or recordOutputs: the integration applies Tessary's default by itself.
        telemetry: { functionId: "refund-triage", integrations: [integration] },
      }),
    );
    const chat = exporter.getFinishedSpans().find((s) => s.attributes["gen_ai.operation.name"] === "chat");
    expect(chat?.attributes["gen_ai.request.model"]).toBe("gpt-test");
    expect(chat?.attributes["gen_ai.usage.input_tokens"]).toBe(12);
    expect(chat?.attributes["session.id"]).toBe("s-ai");
    expect(chat?.attributes["tessary.call_site.id"]).toBe("refunds");
    // Bug: the AI SDK records prompts by default, onto spans every backend of the application receives.
    expect(exporter.getFinishedSpans().every((s) => s.attributes["gen_ai.input.messages"] === undefined)).toBe(true);
    await tessary.shutdown();
  });

  it("records content in the conventions' shape when turned on", async () => {
    const { tessary, exporter, integration } = setup({}, true);
    await generateText({
      model: model(),
      prompt: "Where is A-17?",
      telemetry: { integrations: [integration] },
    });
    const chat = exporter.getFinishedSpans().find((s) => s.attributes["gen_ai.operation.name"] === "chat");
    const input = JSON.parse(String(chat?.attributes["gen_ai.input.messages"]));
    expect(input[0]).toMatchObject({ role: "user", parts: [{ type: "text", content: "Where is A-17?" }] });
    await tessary.shutdown();
  });

  it("lets a call that asks for content record it even when Tessary's default is off", async () => {
    const { tessary, exporter, integration } = setup({});
    await generateText({
      model: model(),
      prompt: "Where is A-17?",
      telemetry: { recordInputs: true, integrations: [integration] },
    });
    const chat = exporter.getFinishedSpans().find((s) => s.attributes["gen_ai.operation.name"] === "chat");
    expect(chat?.attributes["gen_ai.input.messages"]).toBeDefined();
    expect(chat?.attributes["gen_ai.output.messages"]).toBeUndefined();
    await tessary.shutdown();
  });

  it("records no content on a call with no telemetry options once registered globally", async () => {
    const exporter = new InMemorySpanExporter();
    const tessary = Tessary.create({
      endpoint: "https://t.example",
      token: "t",
      env: {},
      spanProcessorFactory: () => new SimpleSpanProcessor({ exporter }),
    });
    instrumentAiSdk(tessary, { tracerProvider: provider(tessary).provider });
    // Bug: a plain call with no telemetry options recorded the prompt on every backend's spans.
    await generateText({ model: model(), prompt: "my secret prompt" });
    const spans = exporter.getFinishedSpans();
    expect(spans.length).toBeGreaterThan(0);
    expect(JSON.stringify(spans.map((s) => s.attributes))).not.toContain("my secret prompt");
    await tessary.shutdown();
  });

  it("registers globally", async () => {
    const tessary = Tessary.create({ endpoint: "https://t.example", token: "t", env: {} });
    expect(instrumentAiSdk(tessary)).toBeDefined();
    expect(callTelemetry(tessary)).toEqual({ isEnabled: true, recordInputs: false, recordOutputs: false });
    expect(callTelemetry(tessary, { functionId: "f" }).functionId).toBe("f");
    await tessary.shutdown();
  });
});
