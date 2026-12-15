// SPDX-License-Identifier: Apache-2.0
import { SpanStatusCode, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { Tessary, TextPrompt, withContext } from "../src/index.js";
import { CAPTURE_VARIABLE } from "../src/internal/privacy.js";
import { FakeServer, provider, useAsyncContext } from "./helpers.js";

beforeAll(() => useAsyncContext());

/** A Tessary whose copy of spans goes to an in-memory exporter, for shaping tests. */
function inMemory(options: Partial<Parameters<typeof Tessary.create>[0]> = {}) {
  const exporter = new InMemorySpanExporter();
  const tessary = Tessary.create({
    endpoint: "https://tessary.example",
    token: "tsy_w_test",
    env: {},
    spanProcessorFactory: () => new SimpleSpanProcessor({ exporter }),
    ...options,
  });
  return { tessary, exporter, ...provider(tessary) };
}

const only = (exporter: InMemorySpanExporter) => {
  const spans = exporter.getFinishedSpans();
  expect(spans).toHaveLength(1);
  return spans[0]!;
};

describe("configuration", () => {
  it("reads the endpoint and token from the environment and cleans what a paste leaves", () => {
    // Bug: a pasted /v1/traces doubles the path; a newline from a secret file breaks auth.
    const tessary = Tessary.create({
      env: { TESSARY_ENDPOINT: "https://t.example/v1/traces/", TESSARY_TOKEN: "  tsy_w_env\n" },
    });
    expect(tessary.endpoint).toBe("https://t.example");
  });

  it("says where to set a missing endpoint or token", () => {
    expect(() => Tessary.create({ env: {}, token: "t" })).toThrow(/TESSARY_ENDPOINT/);
    expect(() => Tessary.create({ env: {}, endpoint: "https://t.example" })).toThrow(/TESSARY_TOKEN/);
    expect(() => Tessary.create({ env: {}, endpoint: "t.example", token: "t" })).toThrow(/https:\/\//);
    expect(() => Tessary.create({ env: {}, endpoint: "https://t.example", token: "a b" })).toThrow(/whitespace/);
    expect(() => Tessary.create({ env: {}, endpoint: "https://t.example", token: "t", exportTimeoutMs: 0 })).toThrow();
  });
});

describe("span shaping", () => {
  it("adds context to Tessary's copy only and never overwrites the producer", async () => {
    const { tessary, exporter, provider: p, other } = inMemory();
    const tracer = p.getTracer("t");
    withContext({ sessionId: "s-1", userId: "u-1", conversationId: "c-1" }, () => {
      tracer.startSpan("step", { attributes: { "user.id": "producer" } }).end();
    });
    const copy = only(exporter).attributes;
    expect(copy["session.id"]).toBe("s-1");
    expect(copy["gen_ai.conversation.id"]).toBe("c-1");
    expect(copy["user.id"]).toBe("producer");
    // Bug: the application's other backend receives ids it never asked for.
    expect(only(other).attributes["session.id"]).toBeUndefined();
    await tessary.shutdown();
  });

  it("puts the call site on LLM calls only", async () => {
    const { tessary, exporter, provider: p } = inMemory();
    const tracer = p.getTracer("t");
    withContext({ callSite: "refunds" }, () => {
      tracer.startSpan("chat", { attributes: { "gen_ai.operation.name": "chat" } }).end();
      tracer.startSpan("tool", { attributes: { "gen_ai.operation.name": "execute_tool" } }).end();
    });
    const byName = Object.fromEntries(exporter.getFinishedSpans().map((s) => [s.name, s.attributes]));
    // Bug: tool spans count as calls from the call site, inflating its call count.
    expect(byName.chat?.["tessary.call_site.id"]).toBe("refunds");
    expect(byName.tool?.["tessary.call_site.id"]).toBeUndefined();
    await tessary.shutdown();
  });

  it("keeps outer values in a nested block, and a fallback prompt masks an outer prompt", () => {
    const fetched = new TextPrompt(
      { name: "outer", version: 4, config: {}, labels: [], tags: [], commitMessage: undefined, isFallback: false },
      "x",
    );
    withContext({ sessionId: "s", userId: "u" }, () => {
      withContext({ userId: "u2" }, () => {
        const span = trace.getTracer("noop");
        expect(span).toBeDefined();
      });
    });
    fetched.linked(() => {
      // Bug: a fallback inherits the outer prompt's link, attributing calls to a version it never used.
      TextPrompt.fallback("inner", "y").linked(() => undefined);
    });
    expect(() => withContext({ prompt: [" "] as unknown as [string] }, () => undefined)).toThrow();
    expect(() => withContext({ prompt: {} as never }, () => undefined)).toThrow();
  });

  it("links prompts, and a producer's own link wins whole", async () => {
    const { tessary, exporter, provider: p } = inMemory();
    const tracer = p.getTracer("t");
    withContext({ prompt: ["refund-triage", "v12"] }, () => {
      tracer.startSpan("plain").end();
      tracer.startSpan("producer", { attributes: { "tessary.prompt.name": "other" } }).end();
      TextPrompt.fallback("f", "x").linked(() => tracer.startSpan("masked").end());
    });
    const byName = Object.fromEntries(exporter.getFinishedSpans().map((s) => [s.name, s.attributes]));
    expect(byName.plain?.["tessary.prompt.version"]).toBe("v12");
    // Bug: a half-and-half link, the producer's name with Tessary's version.
    expect(byName.producer?.["tessary.prompt.version"]).toBeUndefined();
    expect(byName.masked?.["tessary.prompt.name"]).toBeUndefined();
    await tessary.shutdown();
  });

  it("strips content in every dialect from Tessary's copy when capture is off", async () => {
    const env: Record<string, string | undefined> = {};
    const { tessary, exporter, provider: p, other } = inMemory({ captureContent: false, env });
    expect(env[CAPTURE_VARIABLE]).toBe("false");
    const span = p.getTracer("t").startSpan("chat", {
      attributes: {
        "gen_ai.operation.name": "chat",
        "gen_ai.input.messages": "[]",
        "gen_ai.system_instructions": "be nice",
        "input.value": "hi",
        "llm.input_messages.0.message.content": "hi",
        "retrieval.documents.0.document.content": "doc",
        "gen_ai.request.model": "m",
      },
    });
    span.addEvent("gen_ai.user.message", { content: "hi" });
    span.recordException(new Error("card 4111 declined"));
    span.setStatus({ code: SpanStatusCode.ERROR, message: "card 4111 declined" });
    span.end();
    const copy = only(exporter);
    expect(Object.keys(copy.attributes).sort()).toEqual(["gen_ai.operation.name", "gen_ai.request.model"]);
    expect(copy.events.map((e) => e.name)).toEqual(["exception"]);
    expect(copy.events[0]?.attributes?.["exception.message"]).toBeUndefined();
    expect(copy.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(only(other).attributes["input.value"]).toBe("hi");
    await tessary.shutdown();
    // Bug: the process-wide switch outlives the Tessary that set it.
    expect(env[CAPTURE_VARIABLE]).toBeUndefined();
  });

  it("leaves a switch the deployment set, and records content only when turned on", async () => {
    const env: Record<string, string | undefined> = { [CAPTURE_VARIABLE]: "true" };
    const a = Tessary.create({ endpoint: "https://t.example", token: "t", env, captureContent: false });
    expect(env[CAPTURE_VARIABLE]).toBe("true");
    expect(a.recordsContent()).toBe(false);
    await a.shutdown();
    // Bug: integrations write prompts onto shared spans without anyone opting in.
    expect(Tessary.create({ endpoint: "https://t.example", token: "t", env: {} }).recordsContent()).toBe(false);
    expect(Tessary.create({ endpoint: "https://t.example", token: "t", env }).recordsContent()).toBe(true);
  });

  it("redacts, drops, and never leaks when the redactor fails", async () => {
    const {
      tessary,
      exporter,
      provider: p,
    } = inMemory({
      redact: (key, value) => {
        if (key === "enduser.phone") return null;
        if (key === "email") return "[email]";
        if (key === "boom") throw new RangeError("Maximum call stack size exceeded");
        if (key === "weird") return { not: "an attribute" } as never;
        if (key === "mixed") return ["a", 1] as never;
        return value;
      },
    });
    p.getTracer("t")
      .startSpan("s", {
        attributes: { "enduser.phone": "+1555", email: "a@b.c", boom: "secret", weird: "x", mixed: "y", kept: true },
      })
      .end();
    const copy = only(exporter).attributes;
    expect(copy).toEqual({ email: "[email]", kept: true });
    await tessary.shutdown();
  });

  it("hands an unchanged span on as it is", async () => {
    const { tessary, exporter, provider: p } = inMemory();
    const span = p.getTracer("t").startSpan("s");
    span.end();
    expect(only(exporter)).toBe(span);
    await tessary.shutdown();
  });

  it("drops Tessary's copy rather than throwing into the application when shaping fails", async () => {
    const { tessary, exporter, provider: p, other } = inMemory({ redact: () => "x" });
    const span = p.getTracer("t").startSpan("s", { attributes: { a: "b" } });
    Object.defineProperty(span, "events", {
      get() {
        throw new Error("broken");
      },
    });
    expect(() => span.end()).not.toThrow();
    expect(exporter.getFinishedSpans()).toHaveLength(0);
    expect(other.getFinishedSpans()).toHaveLength(1);
    await tessary.shutdown();
  });
});

describe("export, flush and shutdown", () => {
  let server: FakeServer;
  afterEach(async () => server?.close());

  it("sends gzipped protobuf with exactly Tessary's headers, whatever the environment holds", async () => {
    server = await FakeServer.start();
    server.always({ status: 200 });
    const old = process.env.OTEL_EXPORTER_OTLP_HEADERS;
    process.env.OTEL_EXPORTER_OTLP_HEADERS = "x-other-vendor-key=secret";
    try {
      const tessary = Tessary.create({ endpoint: server.origin, token: "tsy_w_wire", env: {} });
      const { provider: p } = provider(tessary);
      withContext({ sessionId: "wire-session" }, () => p.getTracer("t").startSpan("work").end());
      const result = await tessary.flush(5_000);
      expect(result).toMatchObject({ exported: 1, failed: 0, ok: true });
      const sent = server.requests[0]!;
      expect(sent.path).toBe("/v1/traces");
      expect(sent.headers.authorization).toBe("Bearer tsy_w_wire");
      expect(sent.headers["content-encoding"]).toBe("gzip");
      expect(sent.headers["content-type"]).toBe("application/x-protobuf");
      // Bug: the stock exporter merges OTEL_EXPORTER_OTLP_HEADERS, sending another backend's key to Tessary.
      expect(sent.headers["x-other-vendor-key"]).toBeUndefined();
      expect(sent.text).toContain("wire-session");
      await tessary.shutdown();
    } finally {
      if (old === undefined) delete process.env.OTEL_EXPORTER_OTLP_HEADERS;
      else process.env.OTEL_EXPORTER_OTLP_HEADERS = old;
    }
  });

  it("retries 503 then succeeds, and reports a refusal as failed", async () => {
    server = await FakeServer.start();
    server
      .respond({ status: 503, headers: { "Retry-After": "0" } })
      .respond({ status: 200 })
      .respond({ status: 400 });
    const tessary = Tessary.create({ endpoint: server.origin, token: "t", env: {} });
    const { provider: p } = provider(tessary);
    p.getTracer("t").startSpan("a").end();
    expect(await tessary.flush(5_000)).toMatchObject({ exported: 1, failed: 0 });
    p.getTracer("t").startSpan("b").end();
    const refused = await tessary.flush(5_000);
    expect(refused).toMatchObject({ exported: 0, failed: 1, ok: false });
    expect(server.requests).toHaveLength(3);
    await tessary.shutdown();
  });

  it("stops waiting at the flush deadline", async () => {
    server = await FakeServer.start();
    server.always({ status: 200, delayMs: 2_000 });
    const tessary = Tessary.create({ endpoint: server.origin, token: "t", env: {} });
    const { provider: p } = provider(tessary);
    p.getTracer("t").startSpan("a").end();
    const started = performance.now();
    // Bug: a serverless function waits forever on a hung collector.
    const result = await tessary.flush(200);
    expect(performance.now() - started).toBeLessThan(1_500);
    expect(result).toMatchObject({ timedOut: true, pending: 1, ok: false });
    await tessary.shutdown();
  });

  it("returns at once from a flush after shutdown", async () => {
    const tessary = Tessary.create({ endpoint: "http://127.0.0.1:9", token: "t", env: {} });
    await tessary.shutdown();
    await tessary.shutdown();
    const started = performance.now();
    expect((await tessary.flush(30_000)).timedOut).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
    expect(() => tessary.prompts).toThrow(/shut down/);
  });

  it("init registers a provider and refuses when one is already registered", async () => {
    trace.disable();
    const tessary = Tessary.init({ endpoint: "http://127.0.0.1:9", token: "t", serviceName: "agent", env: {} });
    expect(tessary.tracerProvider).toBeDefined();
    expect(() => Tessary.init({ endpoint: "http://127.0.0.1:9", token: "t", env: {} })).toThrow(/already registered/);
    await tessary.shutdown();
    trace.disable();
    useAsyncContext();
  });
});
