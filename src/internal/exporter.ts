// SPDX-License-Identifier: Apache-2.0
import { diag } from "@opentelemetry/api";
import { type ExportResult, ExportResultCode } from "@opentelemetry/core";
import { ProtobufTraceSerializer } from "@opentelemetry/otlp-transformer";
import type { ReadableSpan, SpanExporter } from "@opentelemetry/sdk-trace";
import { VERSION } from "../version.js";
import type { DeliveryCounter } from "./delivery.js";

const RETRYABLE = new Set([429, 502, 503, 504]);
const MAX_ATTEMPTS = 5;
const MIN_BACKOFF_MS = 250;

export interface TessaryExporterOptions {
  /** `<origin>/v1/traces`. */
  url: string;
  token: string;
  timeoutMs: number;
  counter: DeliveryCounter;
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
}

/**
 * OTLP/HTTP protobuf to Tessary, gzipped, with exactly Tessary's headers. The stock OTLP exporter merges
 * `OTEL_EXPORTER_OTLP_HEADERS` from the environment into every request, which would send another backend's key to
 * Tessary; this one reads nothing from the environment. Retries 429, 502, 503 and 504 within the timeout, as the OTLP
 * specification says. Not part of the public API.
 */
export class TessaryExporter implements SpanExporter {
  private readonly inFlight = new Set<Promise<void>>();
  private stopped = false;

  // ECMAScript private: holds the token, so it stays out of console.log and util.inspect.
  readonly #options: TessaryExporterOptions;

  constructor(options: TessaryExporterOptions) {
    this.#options = options;
  }

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    if (this.stopped) {
      this.#options.counter.finished(spans.length, false);
      resultCallback({ code: ExportResultCode.FAILED, error: new Error("tessary exporter is shut down") });
      return;
    }
    const work = this.send(spans).then(
      (reported) => {
        const rejected = Math.min(reported, spans.length);
        if (rejected > 0) {
          // Counted as exported, as the Java and Python SDKs' OTLP exporters do: the instance answered with success.
          diag.warn(`Tessary accepted the batch but rejected ${rejected} of its ${spans.length} spans`);
        }
        this.#options.counter.finished(spans.length, true);
        resultCallback({ code: ExportResultCode.SUCCESS });
      },
      (error: unknown) => {
        this.#options.counter.finished(spans.length, false);
        diag.warn("tessary could not export spans", error);
        resultCallback({
          code: ExportResultCode.FAILED,
          error: error instanceof Error ? error : new Error(String(error)),
        });
      },
    );
    this.inFlight.add(work);
    void work.finally(() => this.inFlight.delete(work));
  }

  /** Sends one batch and returns how many spans the server rejected in a partial success. */
  private async send(spans: ReadableSpan[]): Promise<number> {
    const body = ProtobufTraceSerializer.serializeRequest(spans);
    if (body === undefined) {
      throw new Error("could not serialize spans");
    }
    const gzipped = await gzip(body);
    const fetchImpl = this.#options.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
    const deadline = Date.now() + this.#options.timeoutMs;
    for (let attempt = 1; ; attempt++) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error("export timed out");
      }
      let retryAfter: string | null = null;
      let failure: Error;
      try {
        const response = await fetchImpl(this.#options.url, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${this.#options.token}`,
            "Content-Type": "application/x-protobuf",
            "Content-Encoding": "gzip",
            "User-Agent": `tessary-typescript/${VERSION}`,
          },
          body: gzipped as BodyInit,
          redirect: "manual",
          signal: AbortSignal.timeout(remaining),
        });
        const answer = new Uint8Array(await response.arrayBuffer().catch(() => new ArrayBuffer(0)));
        if (response.status >= 200 && response.status < 300) {
          return rejectedSpans(answer);
        }
        if (!RETRYABLE.has(response.status)) {
          throw new Error(`Tessary refused the spans: HTTP ${response.status}`);
        }
        retryAfter = response.headers.get("Retry-After");
        failure = new Error(`Tessary answered HTTP ${response.status}`);
      } catch (error) {
        if (error instanceof Error && error.message.startsWith("Tessary refused")) throw error;
        // A connection refused or reset (a rolling deploy of the instance) is retried like a 503.
        failure = error instanceof Error ? error : new Error(String(error));
      }
      if (attempt >= MAX_ATTEMPTS) {
        throw failure;
      }
      const asked = retryAfter !== null && /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000 : 0;
      // At least the backoff, so a Retry-After of 0 cannot turn into a retry storm against a server shedding load.
      const wait = Math.max(asked, MIN_BACKOFF_MS * 2 ** (attempt - 1));
      if (Date.now() + wait >= deadline) {
        throw failure;
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }

  async forceFlush(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  async shutdown(): Promise<void> {
    this.stopped = true;
    await this.forceFlush();
  }
}

/** The `partial_success.rejected_spans` of an OTLP response; 0 for an empty or unreadable body. */
function rejectedSpans(answer: Uint8Array): number {
  if (answer.length === 0) return 0;
  try {
    const rejected = ProtobufTraceSerializer.deserializeResponse(answer).partialSuccess?.rejectedSpans;
    return Math.max(0, Number(rejected ?? 0)) || 0;
  } catch {
    return 0;
  }
}

async function gzip(bytes: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
