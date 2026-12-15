// SPDX-License-Identifier: Apache-2.0
// Contracts the Java and Python SDKs define, held here so the three behave the same way.
import { context, ROOT_CONTEXT, trace } from "@opentelemetry/api";
import { InMemorySpanExporter, SimpleSpanProcessor } from "@opentelemetry/sdk-trace";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  allOf,
  ChatPrompt,
  instrumentationScopes,
  PromptClient,
  PromptTransportError,
  Tessary,
  TextPrompt,
  withContext,
} from "../src/index.js";
import { providerName } from "../src/internal/genai.js";
import { CAPTURE_VARIABLE } from "../src/internal/privacy.js";
import { envelope, FakeServer, provider, textPrompt, useAsyncContext } from "./helpers.js";

beforeAll(() => useAsyncContext());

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

const names = (exporter: InMemorySpanExporter) => exporter.getFinishedSpans().map((s) => s.name);

describe("excluded scopes (Java TessaryContext.excluded)", () => {
  it("keeps spans in an excluded block out of Tessary's copy only, and false sends again", async () => {
    const { tessary, exporter, provider: p, other } = inMemory();
    const tracer = p.getTracer("t");
    withContext({ excluded: true, sessionId: "s" }, () => {
      tracer.startSpan("health-check").end();
      withContext({ excluded: false }, () => tracer.startSpan("agent").end());
    });
    expect(names(exporter)).toEqual(["agent"]);
    expect(names(other)).toEqual(["health-check", "agent"]);
    // Only the sent span is counted, so a flush never reports an excluded one as lost.
    const result = await tessary.flush(1_000);
    expect(result.exported + result.dropped + result.failed).toBe(1);
    await tessary.shutdown();
  });
});

describe("scope from the parent span (Java #3, Python db7484f)", () => {
  it("gives a child started under its parent span, outside any block, the parent's scope", async () => {
    const { tessary, exporter, provider: p } = inMemory();
    const tracer = p.getTracer("t");
    // As an integration does: the parent starts in a block, the child later under trace.setSpan(...) with no scope.
    const parent = withContext({ sessionId: "s-1", callSite: "triage" }, () => tracer.startSpan("agent"));
    const child = tracer.startSpan(
      "chat",
      { attributes: { "gen_ai.operation.name": "chat" } },
      trace.setSpan(ROOT_CONTEXT, parent),
    );
    child.end();
    parent.end();
    const chat = exporter.getFinishedSpans().find((s) => s.name === "chat")!;
    expect(chat.attributes["session.id"]).toBe("s-1");
    expect(chat.attributes["tessary.call_site.id"]).toBe("triage");
    await tessary.shutdown();
  });

  it("excludes the children of an excluded span, and a scope in the context wins over the parent's", async () => {
    const { tessary, exporter, provider: p } = inMemory();
    const tracer = p.getTracer("t");
    const excluded = withContext({ excluded: true }, () => tracer.startSpan("excluded"));
    tracer.startSpan("excluded-child", {}, trace.setSpan(ROOT_CONTEXT, excluded)).end();
    excluded.end();
    const parent = withContext({ sessionId: "outer" }, () => tracer.startSpan("parent"));
    withContext({ sessionId: "inner" }, () => {
      tracer.startSpan("own-scope", {}, trace.setSpan(context.active(), parent)).end();
    });
    parent.end();
    expect(names(exporter)).toEqual(["own-scope", "parent"]);
    expect(exporter.getFinishedSpans()[0]!.attributes["session.id"]).toBe("inner");
    await tessary.shutdown();
  });
});

describe("SpanFilter (Java #2)", () => {
  it("matches a tracer name or one under it, and composes", () => {
    const span = (name: string) => ({ instrumentationScope: { name } }) as never;
    const f = instrumentationScopes("com.example");
    expect([f(span("com.example")), f(span("com.example.agents")), f(span("com.examples"))]).toEqual([
      true,
      true,
      false,
    ]);
    expect(allOf(f, () => false)(span("com.example"))).toBe(false);
    expect(() => instrumentationScopes()).toThrow();
    expect(() => instrumentationScopes(" ")).toThrow();
  });

  it("keeps filtered spans out of Tessary's copy, uncounted, and a throwing filter keeps the span out", async () => {
    const { tessary, exporter, provider: p, other } = inMemory({ spanFilter: instrumentationScopes("agents") });
    p.getTracer("agents").startSpan("kept").end();
    p.getTracer("http").startSpan("GET /").end();
    expect(names(exporter)).toEqual(["kept"]);
    expect(names(other)).toEqual(["kept", "GET /"]);
    await tessary.shutdown();

    const failing = inMemory({
      spanFilter: () => {
        throw new Error("boom");
      },
    });
    expect(() => failing.provider.getTracer("t").startSpan("x").end()).not.toThrow();
    expect(names(failing.exporter)).toEqual([]);
    await failing.tessary.shutdown();
  });
});

describe("configuration parity", () => {
  it("refuses a service name on create(), as Java's build() does", () => {
    expect(() =>
      Tessary.create({ endpoint: "https://t.example", token: "t", env: {}, serviceName: "x" } as never),
    ).toThrow(/provider you build/);
  });

  it("reads the GenAI conventions' capture values as on, as the Python SDK does", () => {
    for (const value of ["true", "SPAN_ONLY", "event_only", "SPAN_AND_EVENT"]) {
      const t = Tessary.create({ endpoint: "https://t.example", token: "t", env: { [CAPTURE_VARIABLE]: value } });
      expect(t.recordsContent()).toBe(true);
    }
    for (const value of ["false", "NO_CONTENT", ""]) {
      const t = Tessary.create({ endpoint: "https://t.example", token: "t", env: { [CAPTURE_VARIABLE]: value } });
      expect(t.recordsContent()).toBe(false);
    }
  });

  it("names providers in the conventions' values, with Java's table", () => {
    expect(providerName("openai")).toBe("openai");
    expect(providerName("azure-openai")).toBe("azure.ai.openai");
    expect(providerName("Amazon Bedrock")).toBe("aws.bedrock");
    expect(providerName("google_genai")).toBe("gcp.gemini");
    expect(providerName("Some-New Thing")).toBe("some_new_thing");
  });
});

describe("prompts parity (Java PromptClientTest)", () => {
  let server: FakeServer;
  afterEach(async () => server?.close());
  const client = (opts: Record<string, unknown> = {}) =>
    new PromptClient({ endpoint: server.origin, apiKey: "k", env: {}, sleep: async () => {}, ...opts });

  it("getText and getChat return the type asked for and refuse the other", async () => {
    server = await FakeServer.start();
    const chat = envelope({ name: "c", version: 1, type: "chat", body: [{ role: "user", content: "hi" }] });
    server.respond({ status: 200, body: textPrompt("t", 1, "x") }).respond({ status: 200, body: chat });
    const c = client();
    expect(await c.getText("t")).toBeInstanceOf(TextPrompt);
    expect(await c.getChat("c")).toBeInstanceOf(ChatPrompt);
    await expect(c.getText("c")).rejects.toThrow("Prompt 'c' is a chat prompt, not text");
    await expect(c.getChat("t")).rejects.toThrow("Prompt 't' is a text prompt, not chat");
  });

  it("refuses an infinite per-call timeout", async () => {
    server = await FakeServer.start();
    await expect(client().get("p", { fetchTimeoutMs: Number.POSITIVE_INFINITY })).rejects.toThrow(TypeError);
  });

  it("gives every waiter on a failed load its error", async () => {
    server = await FakeServer.start();
    server.always({ status: 500, body: "{}", delayMs: 100 });
    const c = client();
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => c.get("p", { maxRetries: 0 })));
    expect(results.every((r) => r.status === "rejected")).toBe(true);
    expect(server.requests).toHaveLength(1);
  });

  it("reports a connection failure as a transport error after its retries", async () => {
    server = await FakeServer.start();
    const origin = server.origin;
    await server.close();
    const c = new PromptClient({ endpoint: origin, apiKey: "k", env: {}, sleep: async () => {} });
    await expect(c.get("p", { maxRetries: 1 })).rejects.toBeInstanceOf(PromptTransportError);
  });

  it("times out a slow header per attempt", async () => {
    server = await FakeServer.start();
    server.respond({ status: 200, body: textPrompt("p", 1, "x"), delayMs: 3_000 });
    const started = performance.now();
    await expect(client().get("p", { fetchTimeoutMs: 300, maxRetries: 0 })).rejects.toBeInstanceOf(
      PromptTransportError,
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("never retries a write on a 5xx", async () => {
    server = await FakeServer.start();
    server.always({ status: 503, body: "{}" });
    await expect(client({ adminToken: "a" }).create("p", "x")).rejects.toThrow();
    expect(server.requests).toHaveLength(1);
  });
});

describe("shutdown deadline (Java close() waits 10 s)", () => {
  it("returns within its deadline when the exporter hangs, and leaves the spans pending", async () => {
    const tessary = Tessary.create({
      endpoint: "https://t.example",
      token: "t",
      env: {},
      spanProcessorFactory: () => ({
        onStart() {},
        onEnd() {},
        forceFlush: () => Promise.resolve(),
        shutdown: () => new Promise<void>(() => {}),
      }),
    });
    provider(tessary).provider.getTracer("t").startSpan("queued").end();
    const started = performance.now();
    await tessary.shutdown();
    expect(performance.now() - started).toBeLessThan(11_000);
    expect((await tessary.flush()).ok).toBe(false);
  }, 15_000);
});

describe("review fixes before the first publish", () => {
  it("waits in flush() for an export already in flight, and reports it as exported", async () => {
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tessary = Tessary.create({
      endpoint: "http://127.0.0.1:9",
      token: "t",
      env: {},
      fetch: async () => {
        await gate;
        return new Response(new Uint8Array(), { status: 200 });
      },
    });
    const tracer = provider(tessary).provider.getTracer("t");
    // 512 spans fill a batch, so the batch processor starts that export on its own, before the flush.
    for (let i = 0; i < 512; i++) tracer.startSpan(`s${i}`).end();
    await new Promise((r) => setTimeout(r, 20));
    const pending = tessary.flush(5_000);
    setTimeout(() => release?.(), 50);
    // Bug: flush returned at once with every span reported dropped while the POST was still open.
    expect(await pending).toMatchObject({ exported: 512, dropped: 0, ok: true });
    await tessary.shutdown();
  });

  it("reports a flush that races shutdown by what shutdown sent", async () => {
    const tessary = Tessary.create({
      endpoint: "http://127.0.0.1:9",
      token: "t",
      env: {},
      fetch: async () => {
        await new Promise((r) => setTimeout(r, 30));
        return new Response(new Uint8Array(), { status: 200 });
      },
    });
    const tracer = provider(tessary).provider.getTracer("t");
    for (let i = 0; i < 3; i++) tracer.startSpan(`s${i}`).end();
    // Bug: the SIGTERM pattern reported three sent spans as dropped.
    const [result] = await Promise.all([tessary.flush(5_000), tessary.shutdown()]);
    expect(result).toMatchObject({ exported: 3, dropped: 0 });
  });

  it("keeps keys out of console.log and util.inspect", async () => {
    const { inspect } = await import("node:util");
    const tessary = Tessary.create({
      endpoint: "https://t.example",
      token: "tsy_w_secretingest",
      adminToken: "tsy_a_secretadmin",
      env: {},
    });
    void tessary.prompts;
    const shown = inspect(tessary, { depth: 10, showHidden: true });
    expect(shown).not.toContain("secretingest");
    expect(shown).not.toContain("secretadmin");
    await tessary.shutdown();
  });

  it("keeps excluding the children of an excluded span after it ended", async () => {
    const { tessary, exporter, provider: p } = inMemory();
    const tracer = p.getTracer("t");
    const parent = withContext({ excluded: true }, () => tracer.startSpan("excluded"));
    parent.end();
    tracer.startSpan("late-child", {}, trace.setSpan(ROOT_CONTEXT, parent)).end();
    expect(names(exporter)).toEqual([]);
    await tessary.shutdown();
  });
});
