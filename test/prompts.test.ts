// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  ChatPrompt,
  PromptApiError,
  PromptClient,
  type PromptClientOptions,
  PromptNotFoundError,
  PromptTransportError,
  TextPrompt,
} from "../src/index.js";
import { envelope, FakeServer, textPrompt } from "./helpers.js";

let server: FakeServer;
let now = 0;
let jobs: (() => Promise<void>)[] = [];
let sleeps: number[] = [];

beforeEach(async () => {
  server = await FakeServer.start();
  now = 0;
  jobs = [];
  sleeps = [];
});
afterEach(async () => server.close());

const client = (options: PromptClientOptions = {}) =>
  new PromptClient({
    endpoint: server.origin,
    apiKey: "tsy_w_read",
    env: {},
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    schedule: (job) => {
      jobs.push(job);
    },
    ...options,
  });

const runJobs = async () => {
  const pending = jobs;
  jobs = [];
  for (const job of pending) await job();
};

describe("reading", () => {
  it("fetches the production label with the ingest key", async () => {
    server.respond({ status: 200, body: textPrompt("refund-triage", 3, "Refunds for {{store}}.") });
    const prompt = await client().get(" refund-triage ");
    expect(prompt).toBeInstanceOf(TextPrompt);
    expect(prompt.version).toBe(3);
    expect(prompt.config).toEqual({ model: "m", temperature: 0.2 });
    expect(prompt.labels).toEqual(["production", "latest"]);
    expect(prompt.commitMessage).toBe("first");
    expect((prompt as TextPrompt).compile({ store: "Acme" })).toBe("Refunds for Acme.");
    const req = server.requests[0]!;
    expect([req.method, req.path, req.query]).toEqual(["GET", "/v1/prompts/fetch", "name=refund-triage"]);
    expect(req.headers.authorization).toBe("Bearer tsy_w_read");
    expect(req.headers["user-agent"]).toMatch(/^tessary-typescript\//);
  });

  it("asks by version or label, not both", async () => {
    server.always({ status: 200, body: textPrompt("p", 2, "x") });
    const c = client();
    await c.get("p", { version: 2 });
    await c.get("p", { label: " staging" });
    expect(server.requests.map((r) => r.query)).toEqual(["name=p&version=2", "name=p&label=staging"]);
    await expect(c.get("p", { version: 1, label: "x" })).rejects.toThrow(/not both/);
    await expect(c.get("p", { version: 0 })).rejects.toThrow();
    await expect(c.get(" ")).rejects.toThrow();
    await expect(c.get("a|b")).rejects.toThrow();
  });

  it("serves fresh prompts from the cache and refreshes stale ones in the background", async () => {
    server
      .respond({ status: 200, body: textPrompt("p", 1, "one") })
      .respond({ status: 200, body: textPrompt("p", 2, "two") });
    const c = client();
    expect((await c.get("p")).version).toBe(1);
    expect((await c.get("p")).version).toBe(1);
    expect(server.requests).toHaveLength(1);
    now += 61_000;
    // Bug: a stale read blocks the caller on the network.
    expect((await c.get("p")).version).toBe(1);
    await c.get("p");
    expect(jobs).toHaveLength(1);
    await runJobs();
    expect((await c.get("p")).version).toBe(2);
  });

  it("tries a refresh once, backs off after a failure, and drops a prompt that 404s", async () => {
    server
      .respond({ status: 200, body: textPrompt("p", 1, "one") })
      .respond({ status: 503 })
      .respond({ status: 404, body: '{"meta":{"error":{"code":"prompts.not_found","message":"gone"}}}' })
      .respond({ status: 404 });
    const c = client();
    await c.get("p");
    now += 61_000;
    await c.get("p");
    await runJobs();
    // Bug: a refresh retries with sleeps, and every read during an outage starts another one.
    expect(sleeps).toEqual([]);
    await c.get("p");
    expect(jobs).toHaveLength(0);
    now += 6_000;
    expect((await c.get("p")).version).toBe(1);
    await runJobs();
    await expect(c.get("p")).rejects.toBeInstanceOf(PromptNotFoundError);
  });

  it("returns the fallback when the server cannot answer, uncached and unlinked", async () => {
    server.always({ status: 503 });
    const c = client({ maxRetries: 0 });
    const text = await c.get("p", { fallback: "Hi {{name}}" });
    expect(text.isFallback).toBe(true);
    expect(text.version).toBe(0);
    expect(text.spanAttributes()).toEqual({});
    expect(await c.get("p", { fallback: [{ role: "system", content: "Be brief" }] })).toBeInstanceOf(ChatPrompt);
    await c.get("p", { fallback: "x" });
    expect(server.requests).toHaveLength(3);
  });

  it("retries reads on 429 and 5xx, honouring Retry-After up to its cap", async () => {
    server
      .respond({ status: 429, headers: { "Retry-After": "7" } })
      .respond({ status: 502 })
      .respond({ status: 429, headers: { "Retry-After": "999999" } })
      .respond({ status: 200, body: textPrompt("p", 1, "x") });
    const c = client({ maxRetries: 9 });
    expect((await c.get("p")).version).toBe(1);
    expect(sleeps[0]).toBe(7_000);
    expect(sleeps[1]).toBeGreaterThanOrEqual(500);
    expect(sleeps[2]).toBe(30_000);
  });

  it("stops retrying at the limit and parses either error shape", async () => {
    server.always({ status: 500, body: "not json" });
    const c = client({ maxRetries: 9 });
    const error = await c.get("p").catch((e) => e);
    expect(error).toBeInstanceOf(PromptApiError);
    expect(error.code).toBe("http_500");
    expect(server.requests).toHaveLength(5);
    server.always({ status: 400, body: '{"error":{"code":"bad","message":"nope"}}' });
    const bad = await c.get("q").catch((e) => e);
    expect([bad.status, bad.code, bad.serverMessage]).toEqual([400, "bad", "nope"]);
  });

  it("never follows a redirect, so the key stays home", async () => {
    server.respond({ status: 302, headers: { Location: "https://elsewhere.example/steal" } });
    await expect(client().get("p")).rejects.toThrow(/redirects are not followed/);
  });

  it("treats an unreadable success as a transport error", async () => {
    const c = client({ cacheTtlMs: 0 });
    for (const body of [
      '{"data":[]}',
      "<html>",
      envelope({ name: "p", version: 1, type: "text", body: [] }),
      envelope({ name: "p", version: 1, type: "chat", body: [{}] }),
      envelope({ name: "p", version: "1", type: "text", body: "x" }),
    ]) {
      server.respond({ status: 200, body });
      await expect(c.get("p")).rejects.toBeInstanceOf(PromptTransportError);
    }
  });

  it("times out a stalled body like a slow header", async () => {
    server.respond({ status: 200, body: textPrompt("p", 1, "x"), bodyDelayMs: 3_000 });
    const started = performance.now();
    // Bug: a timeout that covers only the headers lets a stalled body hang the caller.
    await expect(client().get("p", { fetchTimeoutMs: 300, maxRetries: 0 })).rejects.toBeInstanceOf(
      PromptTransportError,
    );
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("shares one load between concurrent cold reads", async () => {
    server.respond({ status: 200, body: textPrompt("p", 1, "x"), delayMs: 200 });
    const c = client();
    const results = await Promise.all(Array.from({ length: 8 }, () => c.get("p")));
    expect(results.every((r) => r.version === 1)).toBe(true);
    // Bug: a cold start sends one request per caller.
    expect(server.requests).toHaveLength(1);
  });

  it("clears the cache on request", async () => {
    server.always({ status: 200, body: textPrompt("p", 1, "x") });
    const c = client();
    await c.get("p");
    c.clearCache();
    await c.get("p");
    expect(server.requests).toHaveLength(2);
  });
});

describe("writing", () => {
  it("creates with an admin key and drops only that name's cache, even when the answer is lost", async () => {
    server
      .respond({ status: 200, body: textPrompt("team/a", 1, "x") })
      .respond({ status: 200, body: textPrompt("team/ab", 1, "y") })
      .respond({ status: 504 })
      .respond({ status: 200, body: textPrompt("team/a", 2, "x2") });
    const c = client({ adminToken: "tsy_a_admin" });
    await c.get("team/a");
    await c.get("team/ab");
    await expect(
      c.create("team/a", "x2", {
        labels: ["production"],
        tags: ["billing"],
        config: { model: "m" },
        commitMessage: "shorter",
      }),
    ).rejects.toBeInstanceOf(PromptApiError);
    const write = server.requests[2]!;
    expect(write.headers.authorization).toBe("Bearer tsy_a_admin");
    expect(JSON.parse(write.text)).toEqual({
      name: "team/a",
      type: "text",
      body: "x2",
      config: { model: "m" },
      labels: ["production"],
      tags: ["billing"],
      commit_message: "shorter",
    });
    // Bug: the write committed but the old prompt is served for the rest of the TTL.
    expect((await c.get("team/a")).version).toBe(2);
    await c.get("team/ab");
    expect(server.requests).toHaveLength(4);
  });

  it("creates chat prompts and compiles their placeholders", async () => {
    const chat = envelope({
      name: "c",
      version: 1,
      type: "chat",
      body: [
        { role: "system", content: "You work for {{store}}." },
        { type: "placeholder", name: "history" },
        { role: "user", content: "{{question}}" },
      ],
    });
    server.respond({ status: 200, body: chat }).respond({ status: 200, body: chat });
    const c = client({ adminToken: "a" });
    await c.create("c", [
      { role: "system", content: "You work for {{store}}." },
      { type: "placeholder", name: "history" },
      { role: "user", content: "{{question}}" },
    ]);
    expect(JSON.parse(server.requests[0]!.text).type).toBe("chat");
    const prompt = (await c.get("c")) as ChatPrompt;
    expect(prompt.variables()).toEqual(["store", "question"]);
    expect(prompt.compile({ store: "Acme" })[1]).toEqual({ type: "placeholder", name: "history" });
    expect(() => prompt.compileMessages({})).toThrow(/history/);
    expect(
      prompt.compileMessages({
        store: "Acme",
        question: "Where is my refund?",
        history: [{ role: "user", content: "Hi {{store}}" }],
      }),
    ).toEqual([
      { role: "system", content: "You work for Acme." },
      { role: "user", content: "Hi Acme" },
      { role: "user", content: "Where is my refund?" },
    ]);
    expect(() => prompt.compile({ history: ["nope"] })).toThrow();
    await expect(c.create("c", "x", { type: "chat" })).rejects.toThrow();
    await expect(c.create("c", [{ role: 1 } as never])).rejects.toThrow();
  });

  it("updates labels with only the lists given, and deletes by version, label, or whole", async () => {
    server
      .respond({ status: 200, body: textPrompt("p", 3, "x") })
      .respond({ status: 200, body: envelope({ deleted: true }) })
      .respond({ status: 200, body: envelope({ deleted: true }) })
      .respond({ status: 200, body: envelope({ deleted: false }) });
    const c = client({ adminToken: "a" });
    await c.updateLabels("p", 3, { newLabels: ["production"] });
    expect(JSON.parse(server.requests[0]!.text)).toEqual({ name: "p", version: 3, new_labels: ["production"] });
    expect(await c.delete("p")).toBe(true);
    expect(await c.delete("p", { version: 2 })).toBe(true);
    expect(await c.delete("p", { label: " staging " })).toBe(false);
    expect(server.requests.slice(1).map((r) => r.query)).toEqual([
      "name=p",
      "name=p&version=2",
      "name=p&label=staging",
    ]);
    await expect(c.delete("p", { version: 1, label: "x" })).rejects.toThrow();
  });

  it("says where to set a missing admin key, and reads it from the environment at each write", async () => {
    await expect(client().delete("p")).rejects.toThrow(/TESSARY_ADMIN_TOKEN/);
    server.respond({ status: 200, body: envelope({ deleted: true }) });
    await client({ env: { TESSARY_ADMIN_TOKEN: "tsy_a_env" } }).delete("p");
    expect(server.requests[0]!.headers.authorization).toBe("Bearer tsy_a_env");
  });
});

describe("listing and arguments", () => {
  it("lists a page, never cached", async () => {
    const page = envelope({
      items: [
        {
          name: "a",
          type: "chat",
          versions: [1, 2],
          labels: ["latest"],
          tags: [],
          updated_at: "2026-11-20T10:00:00Z",
          latest_config: { model: "m" },
        },
        { name: "b" },
      ],
      page: 2,
      limit: 2,
      total: 7,
    });
    server.respond({ status: 200, body: page }).respond({ status: 200, body: page });
    const c = client();
    const result = await c.list({
      name: "a",
      label: "production",
      tag: "t",
      page: 2,
      limit: 2,
      fromUpdatedAt: new Date("2026-11-01T00:00:00Z"),
      toUpdatedAt: "2026-12-01T00:00:00Z",
    });
    expect(result.total).toBe(7);
    expect(result.items[0]).toEqual({
      name: "a",
      type: "chat",
      versions: [1, 2],
      labels: ["latest"],
      tags: [],
      updatedAt: "2026-11-20T10:00:00Z",
      latestConfig: { model: "m" },
    });
    expect(result.items[1]?.type).toBe("text");
    expect(server.requests[0]!.query).toBe(
      "name=a&label=production&tag=t&page=2&limit=2&fromUpdatedAt=2026-11-01T00%3A00%3A00.000Z&toUpdatedAt=2026-12-01T00%3A00%3A00Z",
    );
    await c.list();
    expect(server.requests).toHaveLength(2);
    await expect(c.list({ page: 0 })).rejects.toThrow();
    await expect(c.list({ limit: 0 })).rejects.toThrow();
    server.respond({ status: 200, body: envelope({ items: "x" }) });
    await expect(c.list()).rejects.toBeInstanceOf(PromptTransportError);
  });

  it("checks its arguments", () => {
    expect(() => new PromptClient({ endpoint: server.origin, env: {} })).toThrow(/TESSARY_TOKEN/);
    expect(() => client({ timeoutMs: 0 })).toThrow();
    expect(() => client({ cacheTtlMs: -1 })).toThrow();
    expect(() => client({ maxRetries: -1 })).toThrow();
    expect(() => TextPrompt.fallback(" ", "x")).toThrow();
  });

  it("trims a non-breaking space in names and variables as the server does", async () => {
    server.always({ status: 200, body: textPrompt("p", 1, "x") });
    const c = client();
    await c.get(" p ");
    await c.get("p");
    expect(server.requests).toHaveLength(1);
    const prompt = TextPrompt.fallback("t", "Hi {{ name }} and {{ name }} and {{x}} and {{ }}");
    expect(prompt.variables()).toEqual(["name", "x"]);
    expect(prompt.compile({ name: "Ada", x: null })).toBe("Hi Ada and Ada and  and {{ }}");
  });
});
