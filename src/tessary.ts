// SPDX-License-Identifier: Apache-2.0
import { type TracerProvider as ApiTracerProvider, context, diag, propagation, trace } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { defaultResource, detectResources, envDetector, resourceFromAttributes } from "@opentelemetry/resources";
import { BatchSpanProcessor, type SpanProcessor, TracerProvider } from "@opentelemetry/sdk-trace";
import { DeliveryCounter, type FlushResult } from "./internal/delivery.js";
import { TessaryExporter } from "./internal/exporter.js";
import { ContentPolicy, type Redactor } from "./internal/privacy.js";
import { ShapingSpanProcessor } from "./internal/processor.js";
import { bearerToken, type Env, fromEnv, origin, processEnv, TRACES_PATH } from "./internal/settings.js";
import { PromptClient } from "./prompts/client.js";
import type { SpanFilter } from "./span-filter.js";

export type { FlushResult, Redactor };

/** How long shutdown() waits for queued spans, as in Java's close(). */
const SHUTDOWN_WAIT_MS = 10_000;

export interface TessaryOptions {
  /** The instance origin, such as `https://app.tessary.ai`. A trailing `/v1/traces` is accepted. Else `TESSARY_ENDPOINT`. */
  endpoint?: string;
  /** A project ingest key: sends spans and reads prompts. Else `TESSARY_TOKEN`. */
  token?: string;
  /** An admin key, needed only for prompt writes. Else `TESSARY_ADMIN_TOKEN`, read at each write. */
  adminToken?: string;
  /**
   * `true` or `false` sets the standard `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` unless the deployment
   * already set it. With `false`, Tessary's copy of every span also loses message, prompt, tool, retrieval and reranker
   * content, and errors lose their message, stack trace and status text, whatever the instrumentations recorded. Left
   * unset, nothing changes, and the framework integrations record no content.
   */
  captureContent?: boolean;
  /** Rewrites or drops attribute values on Tessary's copy of spans and span events. */
  redact?: Redactor;
  /** How long one export may take, retries included. Defaults to 10 000 ms. */
  exportTimeoutMs?: number;
  /** Decides which ended spans reach Tessary; see `SpanFilter`. Spans it keeps out are neither shaped nor counted. */
  spanFilter?: SpanFilter;
  /** @internal */
  env?: Record<string, string | undefined>;
  /** @internal */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** @internal An exporter in place of Tessary's, for tests. */
  spanProcessorFactory?: (counter: DeliveryCounter) => SpanProcessor;
}

export interface InitOptions extends TessaryOptions {
  /** `service.name` on the resource of the provider Tessary builds. */
  serviceName?: string;
}

/**
 * Sends spans to a Tessary instance over OTLP/HTTP and gives access to its managed prompts.
 *
 * With no OpenTelemetry setup yet, `Tessary.init()` builds a provider and registers it globally. With your own
 * provider, `Tessary.create()` and put `tessary.spanProcessor` in its `spanProcessors`; your other processors and
 * exporters are left alone.
 */
export class Tessary {
  /** The instance origin spans go to, at `<origin>/v1/traces`. */
  readonly endpoint: string;
  /** The processor to add to the `spanProcessors` of a provider you build yourself. */
  readonly spanProcessor: SpanProcessor;
  /** The provider Tessary built and registered, when created with `init()`. */
  readonly tracerProvider: TracerProvider | undefined;

  // ECMAScript private: invisible to console.log, util.inspect and error reporters that serialise objects.
  readonly #token: string;
  readonly #adminToken: string | undefined;
  private readonly counter: DeliveryCounter;
  private readonly policy: ContentPolicy;
  private readonly env: Env;
  private readonly fetchImpl: TessaryOptions["fetch"];
  private promptClient: PromptClient | undefined;
  private flushQueue: Promise<unknown> = Promise.resolve();
  private shutdownPromise: Promise<void> | undefined;
  private shutdownFinished = false;
  // The globals init() registered, so shutdown() releases exactly those.
  private ownsGlobals: { trace: boolean; context: boolean; propagation: boolean } | undefined;

  private constructor(options: TessaryOptions, provider: (processor: SpanProcessor) => TracerProvider | undefined) {
    const env = options.env ?? (processEnv() as Record<string, string | undefined>);
    this.env = env;
    this.endpoint = origin(options.endpoint ?? fromEnv(env, "TESSARY_ENDPOINT"));
    const token = bearerToken(options.token ?? fromEnv(env, "TESSARY_TOKEN"), "token");
    if (token === undefined) throw new TypeError("No Tessary token: pass token or set TESSARY_TOKEN");
    this.#token = token;
    this.#adminToken = bearerToken(options.adminToken, "admin token");
    const timeoutMs = options.exportTimeoutMs ?? 10_000;
    if (!(timeoutMs > 0)) throw new TypeError("exportTimeoutMs must be positive");
    this.counter = new DeliveryCounter();
    this.policy = new ContentPolicy(options.captureContent, options.redact, env);
    this.fetchImpl = options.fetch;
    const exporter =
      options.spanProcessorFactory === undefined
        ? new TessaryExporter({
            url: this.endpoint + TRACES_PATH,
            token,
            timeoutMs,
            counter: this.counter,
            ...(options.fetch ? { fetch: options.fetch } : {}),
          })
        : undefined;
    const inner =
      options.spanProcessorFactory?.(this.counter) ??
      new BatchSpanProcessor({
        // Longer than the exporter's own deadline, so a slow export ends as the exporter decides, not as a flush error.
        exportTimeoutMillis: timeoutMs + 1_000,
        exporter: exporter as TessaryExporter,
      });
    if (options.spanFilter !== undefined && typeof options.spanFilter !== "function") {
      throw new TypeError("spanFilter must be a function");
    }
    this.spanProcessor = new ShapingSpanProcessor(inner, this.counter, this.policy, options.spanFilter, () =>
      exporter === undefined ? Promise.resolve() : exporter.forceFlush(),
    );
    this.tracerProvider = provider(this.spanProcessor);
    this.policy.configure();
  }

  /** Tessary's processor only: put `tessary.spanProcessor` in your provider's `spanProcessors`. */
  static create(options: TessaryOptions = {}): Tessary {
    const given = options as InitOptions & { resource?: unknown };
    if (given.serviceName !== undefined || given.resource !== undefined) {
      // As in Java: the resource belongs to the provider you build, so it is set there, not here.
      throw new TypeError("serviceName is set on the provider you build; create() only gives you a span processor");
    }
    return new Tessary(options, () => undefined);
  }

  /**
   * Builds a tracer provider that exports to Tessary and registers it, with the AsyncLocalStorage context manager and
   * the W3C trace-context propagator, as the global ones.
   *
   * @throws when another tracer provider is already registered; use `create()` and add the processor to it instead
   */
  static init(options: InitOptions = {}): Tessary {
    // OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES apply, as in any OpenTelemetry setup; serviceName wins over both.
    let resource = defaultResource().merge(detectResources({ detectors: [envDetector] }));
    if (options.serviceName !== undefined) {
      resource = resource.merge(resourceFromAttributes({ "service.name": options.serviceName }));
    }
    const tessary = new Tessary(options, (processor) => new TracerProvider({ resource, spanProcessors: [processor] }));
    const provider = tessary.tracerProvider as TracerProvider;
    if (!trace.setGlobalTracerProvider(provider as unknown as ApiTracerProvider)) {
      void tessary.shutdown();
      throw new Error(
        "A global tracer provider is already registered: use Tessary.create() and add tessary.spanProcessor to it",
      );
    }
    const manager = new AsyncLocalStorageContextManager().enable();
    const ownsContext = context.setGlobalContextManager(manager);
    if (!ownsContext) {
      // The application already registered a context manager; ours would sit enabled and unused.
      manager.disable();
    }
    tessary.ownsGlobals = {
      trace: true,
      context: ownsContext,
      propagation: propagation.setGlobalPropagator(new W3CTraceContextPropagator()),
    };
    return tessary;
  }

  /**
   * Whether instrumentations should record message content: `captureContent` when set, else the deployment's
   * `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT`, else off. The framework integrations read this.
   */
  recordsContent(): boolean {
    return this.policy.recordsContent();
  }

  /** Managed prompts on this instance, read with this Tessary's ingest token. */
  get prompts(): PromptClient {
    if (this.shutdownPromise !== undefined) throw new Error("This Tessary is shut down");
    this.promptClient ??= new PromptClient({
      endpoint: this.endpoint,
      apiKey: this.#token,
      ...(this.#adminToken ? { adminToken: this.#adminToken } : {}),
      env: this.env,
      ...(this.fetchImpl ? { fetch: this.fetchImpl } : {}),
    });
    return this.promptClient;
  }

  /**
   * Exports everything queued and waits at most `timeoutMs`, then reports what happened since the previous flush. A
   * flush that times out keeps running; call it again to wait longer. After `shutdown()`, returns at once.
   */
  async flush(timeoutMs = 30_000): Promise<FlushResult> {
    if (this.shutdownPromise !== undefined) {
      // A finished shutdown sent everything it would; one still running may yet export, so its spans stay pending.
      return this.counter.report(this.counter.snapshot(), this.shutdownFinished, false);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), Math.max(0, timeoutMs));
      timer.unref?.();
    });
    // Queued behind any flush in flight, each with its own snapshot, so a span ended during one flush is sent by the
    // next. The deadline covers the wait as well as this flush.
    let snapshot: number | undefined;
    const run = this.flushQueue.then(() => {
      snapshot = this.counter.snapshot();
      return this.spanProcessor.forceFlush().then(
        () => "done" as const,
        () => "failed" as const,
      );
    });
    this.flushQueue = run.catch(() => undefined);
    let outcome: "done" | "failed" | "timeout";
    try {
      outcome = await Promise.race([run, deadline]);
    } finally {
      clearTimeout(timer);
    }
    if (snapshot === undefined) {
      // Still waiting behind another flush when the deadline came.
      return this.counter.peek(true);
    }
    return this.counter.report(snapshot, outcome === "done", outcome === "timeout");
  }

  /**
   * Sends what is queued, then stops Tessary's exporter. When Tessary built the provider, it shuts down too, and the
   * globals `init()` registered are released; otherwise your provider and its other processors keep running. Every
   * caller waits on the same shutdown.
   */
  shutdown(): Promise<void> {
    this.shutdownPromise ??= this.doShutdown();
    return this.shutdownPromise;
  }

  private async doShutdown(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const done = (this.tracerProvider ?? this.spanProcessor).shutdown().then(() => true);
      const late = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), SHUTDOWN_WAIT_MS);
        timer.unref?.();
      });
      this.shutdownFinished = await Promise.race([done, late]);
      if (!this.shutdownFinished) {
        diag.warn("tessary did not finish sending queued spans within 10 seconds of shutdown(); they may be lost");
      }
    } catch (error) {
      diag.warn("tessary did not shut down cleanly", error);
    } finally {
      clearTimeout(timer);
      this.policy.restore();
      if (this.ownsGlobals !== undefined) {
        if (this.ownsGlobals.trace) trace.disable();
        if (this.ownsGlobals.context) context.disable();
        if (this.ownsGlobals.propagation) propagation.disable();
        this.ownsGlobals = undefined;
      }
    }
  }
}
