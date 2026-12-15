// SPDX-License-Identifier: Apache-2.0
import { ChatMessage, HumanMessage } from "@langchain/core/messages";
import { trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { PromptClient, Tessary } from "../src/index.js";
import { isLlmCall } from "../src/internal/llm.js";
import { CAPTURE_VARIABLE } from "../src/internal/privacy.js";
import { TessaryCallbackHandler } from "../src/langchain.js";
import { FakeServer, provider, useAsyncContext } from "./helpers.js";

beforeAll(() => useAsyncContext());

let server: FakeServer | undefined;
afterEach(async () => {
  await server?.close();
  server = undefined;
});

describe("flush and shutdown under concurrency", () => {
  it("sends a span ended during one flush before the next flush returns", async () => {
    server = await FakeServer.start();
    server.always({ status: 200, delayMs: 300 });
    const tessary = Tessary.create({ endpoint: server.origin, token: "t", env: {} });
    const { provider: p } = provider(tessary);
    p.getTracer("t").startSpan("first").end();
    const first = tessary.flush(5_000);
    await new Promise((r) => setTimeout(r, 50));
    p.getTracer("t").startSpan("second").end();
    // Bug: the second caller shared the first flush and reported its own span as dropped.
    const second = await tessary.flush(5_000);
    // The first flush reports its own span sent; the second span was still queued when it returned.
    expect(await first).toMatchObject({ exported: 1, failed: 0, dropped: 0 });
    expect(second).toMatchObject({ exported: 1, dropped: 0, ok: true });
    await tessary.shutdown();
  });

  it("makes every shutdown caller wait for the same shutdown", async () => {
    server = await FakeServer.start();
    server.always({ status: 200, delayMs: 300 });
    const tessary = Tessary.create({ endpoint: server.origin, token: "t", env: {} });
    provider(tessary).provider.getTracer("t").startSpan("s").end();
    const a = tessary.shutdown();
    const b = tessary.shutdown();
    expect(a).toBe(b);
    await b;
    // Bug: the second shutdown resolved at once, and process.exit after it lost the span in flight.
    expect(server.requests).toHaveLength(1);
    expect((await tessary.flush()).ok).toBe(true);
  });

  it("can init again after a shutdown, and reads the standard resource variables", async () => {
    trace.disable();
    const old = { name: process.env.OTEL_SERVICE_NAME, attrs: process.env.OTEL_RESOURCE_ATTRIBUTES };
    process.env.OTEL_SERVICE_NAME = "from-env";
    process.env.OTEL_RESOURCE_ATTRIBUTES = "deployment.environment.name=staging";
    try {
      const first = Tessary.init({ endpoint: "http://127.0.0.1:9", token: "t", env: {} });
      const span = trace.getTracer("t").startSpan("s") as unknown as {
        resource: { attributes: Record<string, unknown> };
      };
      expect(span.resource.attributes["service.name"]).toBe("from-env");
      expect(span.resource.attributes["deployment.environment.name"]).toBe("staging");
      await first.shutdown();
      // Bug: init → shutdown → init threw "already registered".
      const second = Tessary.init({ endpoint: "http://127.0.0.1:9", token: "t", serviceName: "explicit", env: {} });
      const named = trace.getTracer("t").startSpan("s") as unknown as {
        resource: { attributes: Record<string, unknown> };
      };
      expect(named.resource.attributes["service.name"]).toBe("explicit");
      await second.shutdown();
    } finally {
      if (old.name === undefined) delete process.env.OTEL_SERVICE_NAME;
      else process.env.OTEL_SERVICE_NAME = old.name;
      if (old.attrs === undefined) delete process.env.OTEL_RESOURCE_ATTRIBUTES;
      else process.env.OTEL_RESOURCE_ATTRIBUTES = old.attrs;
      useAsyncContext();
    }
  });
});

describe("exporter retries", () => {
  it("waits between retries even when Retry-After is 0, and stops after a few attempts", async () => {
    server = await FakeServer.start();
    server.always({ status: 429, headers: { "Retry-After": "0" } });
    const tessary = Tessary.create({ endpoint: server.origin, token: "t", env: {}, exportTimeoutMs: 20_000 });
    provider(tessary).provider.getTracer("t").startSpan("s").end();
    const result = await tessary.flush(20_000);
    // Bug: about 1,100 requests in 1.5 s against a server already shedding load.
    expect(server.requests.length).toBe(5);
    expect(result.failed).toBe(1);
    await tessary.shutdown();
  });

  it("retries a refused connection, as during a rolling deploy", async () => {
    let calls = 0;
    const tessary = Tessary.create({
      endpoint: "http://127.0.0.1:9",
      token: "t",
      env: {},
      fetch: async () => {
        calls++;
        if (calls === 1) throw new TypeError("fetch failed: ECONNREFUSED");
        return new Response(null, { status: 200 });
      },
    });
    provider(tessary).provider.getTracer("t").startSpan("s").end();
    expect((await tessary.flush(5_000)).exported).toBe(1);
    expect(calls).toBe(2);
    await tessary.shutdown();
  });

  it("counts a partial success as exported, as the Java and Python exporters do", async () => {
    // ExportTraceServiceResponse { partial_success { rejected_spans: 1 } } in protobuf: field 1 (message), field 1 (int64 = 1).
    const body = new Uint8Array([0x0a, 0x02, 0x08, 0x01]);
    const tessary = Tessary.create({
      endpoint: "http://127.0.0.1:9",
      token: "t",
      env: {},
      fetch: async () => new Response(body, { status: 200 }),
    });
    const tracer = provider(tessary).provider.getTracer("t");
    tracer.startSpan("a").end();
    tracer.startSpan("b").end();
    expect(await tessary.flush(5_000)).toMatchObject({ exported: 2, failed: 0 });
    await tessary.shutdown();
  });
});

describe("content switch ownership", () => {
  it("leaves the variable a later Tessary set when an earlier one shuts down", async () => {
    const env: Record<string, string | undefined> = {};
    const first = Tessary.create({ endpoint: "https://t.example", token: "t", env, captureContent: false });
    const second = Tessary.create({ endpoint: "https://t.example", token: "t", env, captureContent: false });
    await first.shutdown();
    // Bug: closing the first deleted the switch the second still needs.
    expect(env[CAPTURE_VARIABLE]).toBe("false");
    await second.shutdown();
    expect(env[CAPTURE_VARIABLE]).toBeUndefined();
  });
});

describe("prompt arguments", () => {
  it("refuses NaN retries instead of retrying forever", () => {
    expect(
      () => new PromptClient({ endpoint: "https://t.example", apiKey: "k", env: {}, maxRetries: Number.NaN }),
    ).toThrow();
    const client = new PromptClient({ endpoint: "https://t.example", apiKey: "k", env: {} });
    return expect(client.get("p", { maxRetries: Number.NaN })).rejects.toThrow(/finite/);
  });

  it("checks a fallback when it is given, not when the server is down", async () => {
    const client = new PromptClient({ endpoint: "https://t.example", apiKey: "k", env: {} });
    await expect(client.get("p", { fallback: null as never })).rejects.toThrow(/fallback/);
    await expect(client.get("p", { fallback: [{ role: "user" }] as never })).rejects.toThrow();
  });
});

describe("integrations", () => {
  it("does not stamp the call site on an AI SDK decision operation", () => {
    expect(isLlmCall({ "gen_ai.operation.name": "decide", "gen_ai.request.model": "m" })).toBe(false);
  });

  it("treats a LangGraph interrupt as control flow, keeps a ChatMessage's role, and spans retrievers", async () => {
    const exporter = new InMemorySpanExporter();
    const p = new TracerProvider({ spanProcessors: [new SimpleSpanProcessor({ exporter })] });
    const tessary = Tessary.create({ endpoint: "https://t.example", token: "t", env: {}, captureContent: true });
    const handler = new TessaryCallbackHandler(tessary, { tracerProvider: p });
    await handler.handleChainStart({ lc: 1, type: "not_implemented", id: ["graph"] } as never, {}, "g1");
    const interrupt = Object.assign(new Error("waiting for a human"), { name: "GraphInterrupt" });
    await handler.handleChainError(interrupt, "g1");
    // Bug: every human-in-the-loop pause showed up as a failed run.
    expect(exporter.getFinishedSpans()[0]?.status.code).toBe(0);

    await handler.handleChatModelStart(
      { lc: 1, type: "not_implemented", id: ["m"] } as never,
      [[new HumanMessage("hi"), new ChatMessage("note", "critic")]],
      "c1",
      undefined,
      { invocation_params: { model: "m", _type: "openai" } },
    );
    await handler.handleLLMEnd({ generations: [] }, "c1");
    const chat = exporter.getFinishedSpans()[1];
    expect(chat?.attributes["gen_ai.provider.name"]).toBe("openai");
    expect(JSON.parse(String(chat?.attributes["gen_ai.input.messages"]))[1].role).toBe("critic");

    await handler.handleRetrieverStart(
      { lc: 1, type: "not_implemented", id: ["Docs"] } as never,
      "refund policy",
      "r1",
    );
    await handler.handleRetrieverEnd([], "r1");
    await handler.handleRetrieverStart({ lc: 1, type: "not_implemented", id: ["Docs"] } as never, "q", "r2");
    await handler.handleRetrieverError(new Error("index down"), "r2");
    const retrievals = exporter.getFinishedSpans().filter((s) => s.attributes["gen_ai.operation.name"] === "retrieval");
    expect(retrievals.map((s) => s.name)).toEqual(["retrieval Docs", "retrieval Docs"]);
    expect(retrievals[0]?.attributes["gen_ai.retrieval.query.text"]).toBe("refund policy");
    expect(retrievals[1]?.status.code).toBe(2);
    await tessary.shutdown();
  });
});
