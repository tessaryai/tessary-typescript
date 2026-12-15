// SPDX-License-Identifier: Apache-2.0
import { createServer, type IncomingMessage, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { context } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { InMemorySpanExporter, SimpleSpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import type { Tessary } from "../src/tessary.js";

let contextManagerSet = false;

/** The AsyncLocalStorage context manager, as Tessary.init() registers it. */
export function useAsyncContext(): void {
  if (!contextManagerSet) {
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    contextManagerSet = true;
  }
}

/** A provider with Tessary's processor and another backend's, the way an application runs both. */
export function provider(tessary: Tessary): { provider: TracerProvider; other: InMemorySpanExporter } {
  const other = new InMemorySpanExporter();
  const tracerProvider = new TracerProvider({
    spanProcessors: [new SimpleSpanProcessor({ exporter: other }), tessary.spanProcessor],
  });
  return { provider: tracerProvider, other };
}

export interface Received {
  method: string;
  path: string;
  query: string;
  headers: IncomingMessage["headers"];
  body: Buffer;
  /** The body as text, gunzipped when it was gzipped. */
  text: string;
}

export interface Reply {
  status: number;
  body?: string;
  headers?: Record<string, string>;
  delayMs?: number;
  /** Sends the headers at once and the rest of the body only after this long. */
  bodyDelayMs?: number;
}

/** A local HTTP server that answers from a queue and records every request, so tests see the real wire. */
export class FakeServer {
  readonly requests: Received[] = [];
  private readonly replies: Reply[] = [];
  private fallback: Reply = { status: 500, body: "{}" };
  private readonly server: Server;

  private constructor(server: Server) {
    this.server = server;
  }

  static async start(): Promise<FakeServer> {
    let self: FakeServer | undefined;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks);
        const url = new URL(req.url ?? "/", "http://x");
        const text = (req.headers["content-encoding"] === "gzip" ? gunzipSync(body) : body).toString("latin1");
        self?.requests.push({
          method: req.method ?? "",
          path: url.pathname,
          query: url.search.slice(1),
          headers: req.headers,
          body,
          text,
        });
        const reply = self?.replies.shift() ?? self?.fallback ?? { status: 500 };
        if (reply.delayMs) await new Promise((r) => setTimeout(r, reply.delayMs));
        const payload = Buffer.from(reply.body ?? "", "utf8");
        res.writeHead(reply.status, { "Content-Type": "application/json", ...(reply.headers ?? {}) });
        if (reply.bodyDelayMs && payload.length > 1) {
          res.write(payload.subarray(0, 1));
          setTimeout(() => res.end(payload.subarray(1)), reply.bodyDelayMs).unref();
        } else {
          res.end(payload);
        }
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    self = new FakeServer(server);
    return self;
  }

  get origin(): string {
    const address = this.server.address();
    if (address === null || typeof address === "string") throw new Error("no address");
    return `http://127.0.0.1:${address.port}`;
  }

  respond(reply: Reply): this {
    this.replies.push(reply);
    return this;
  }

  always(reply: Reply): this {
    this.fallback = reply;
    return this;
  }

  async close(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }
}

export const envelope = (data: unknown) => JSON.stringify({ data });

export const textPrompt = (name: string, version: number, body: string) =>
  envelope({
    id: "p1",
    name,
    version,
    type: "text",
    body,
    config: { model: "m", temperature: 0.2 },
    labels: ["production", "latest"],
    tags: ["t"],
    commit_message: "first",
    created_at: "2026-11-20T10:00:00Z",
    updated_at: "2026-11-20T10:00:00Z",
  });
