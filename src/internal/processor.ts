// SPDX-License-Identifier: Apache-2.0
import { type Attributes, type Context, diag, TraceFlags, trace } from "@opentelemetry/api";
import type { ReadableSpan, Span, SpanProcessor } from "@opentelemetry/sdk-trace";
import { CALL_SITE_ID, CONVERSATION_ID, PROMPT_NAME, PROMPT_VERSION, SESSION_ID, USER_ID } from "../attributes.js";
import { type Scope, scopeIn } from "../context.js";
import type { SpanFilter } from "../span-filter.js";
import type { DeliveryCounter } from "./delivery.js";
import { isLlmCall } from "./llm.js";
import type { ContentPolicy } from "./privacy.js";

/**
 * Sits in front of Tessary's export processor and shapes each span as it ends: adds the scope that was current when it
 * started, then applies the content policy. The changes land on Tessary's copy only; the application's other
 * processors see the span unchanged. Not part of the public API: apps receive it as a `SpanProcessor`.
 */
export class ShapingSpanProcessor implements SpanProcessor {
  // Weak keys: a span that never ends is not kept alive by its scope.
  private readonly scopes = new WeakMap<object, Scope>();
  // Spans started in an excluded scope: never handed to the delegate, never shaped or counted.
  private readonly excluded = new WeakSet<object>();
  private active = true;
  private stopping: Promise<void> | undefined;

  constructor(
    private readonly delegate: SpanProcessor,
    private readonly counter: DeliveryCounter,
    private readonly policy: ContentPolicy,
    private readonly filter?: SpanFilter,
    /** Waits for exports already in flight, which the batch processor's forceFlush does not. */
    private readonly drain: () => Promise<void> = () => Promise.resolve(),
  ) {}

  onStart(span: Span, parentContext: Context): void {
    if (!this.active) return;
    let scope = scopeIn(parentContext);
    if (scope === undefined) {
      // No block set a scope here (an integration starting a child under its own parent span, for instance): the
      // child takes its parent span's. A scope set in the context, even an empty one, wins.
      const parent = trace.getSpan(parentContext);
      if (parent !== undefined) {
        if (this.excluded.has(parent)) {
          this.excluded.add(span);
          return;
        }
        scope = this.scopes.get(parent);
      }
    }
    if (scope?.excluded === true) {
      this.excluded.add(span);
      return;
    }
    if (scope !== undefined && !isEmpty(scope)) {
      this.scopes.set(span, scope);
    }
    this.delegate.onStart(span, parentContext);
  }

  onEnd(span: ReadableSpan): void {
    if (!this.active) return;
    // has, not delete: a child started after its excluded parent ended is still excluded (garbage collection clears it).
    if (this.excluded.has(span)) return;
    const scope = this.scopes.get(span);
    if (this.filter !== undefined) {
      try {
        if (!this.filter(span)) return;
      } catch (error) {
        diag.warn("tessary span filter failed; the span was kept out of Tessary's copy", error);
        return;
      }
    }
    let shaped: ReadableSpan;
    try {
      shaped = shape(span, scope, this.policy);
    } catch (error) {
      // Fail closed: Tessary's copy is dropped, never sent unshaped, and the application's span.end() never throws.
      diag.warn("tessary could not shape a span; Tessary's copy was dropped", error);
      return;
    }
    this.delegate.onEnd(shaped);
    // Counted after the hand-off, so a flush's snapshot never includes a span the queue was not offered yet.
    if ((span.spanContext().traceFlags & TraceFlags.SAMPLED) !== 0) {
      this.counter.submitted();
    }
  }

  async forceFlush(): Promise<void> {
    // A flush that comes during shutdown waits for it, so it reports what shutdown sent rather than calling it lost.
    if (!this.active) return this.stopping;
    await this.delegate.forceFlush();
    await this.drain();
  }

  shutdown(): Promise<void> {
    if (this.active) {
      this.active = false;
      this.stopping = this.delegate.shutdown().then(() => this.drain());
    }
    return this.stopping ?? Promise.resolve();
  }
}

function isEmpty(scope: Scope): boolean {
  return (
    scope.excluded !== true &&
    scope.sessionId === undefined &&
    scope.userId === undefined &&
    scope.conversationId === undefined &&
    scope.callSite === undefined &&
    scope.prompt === undefined
  );
}

export function shape(span: ReadableSpan, scope: Scope | undefined, policy: ContentPolicy): ReadableSpan {
  const current = span.attributes;
  const added: Attributes = {};
  if (scope !== undefined) {
    const addIfAbsent = (key: string, value: string | undefined) => {
      if (value !== undefined && !(key in current)) added[key] = value;
    };
    addIfAbsent(SESSION_ID, scope.sessionId);
    addIfAbsent(USER_ID, scope.userId);
    addIfAbsent(CONVERSATION_ID, scope.conversationId);
    if (scope.callSite !== undefined && isLlmCall(current)) {
      addIfAbsent(CALL_SITE_ID, scope.callSite);
    }
    const prompt = scope.prompt;
    if (
      prompt !== undefined &&
      Object.keys(prompt).length > 0 &&
      !(PROMPT_NAME in current) &&
      !(PROMPT_VERSION in current)
    ) {
      Object.assign(added, prompt);
    }
  }
  const addedCount = Object.keys(added).length;
  if (addedCount === 0 && !policy.changesSpans) {
    return span;
  }
  const merged = addedCount === 0 ? current : { ...current, ...added };
  const attributes = policy.attributes(merged);
  const events = policy.events(span.events);
  const status = policy.status(span.status);
  if (attributes === current && events === span.events && status === span.status) {
    return span;
  }
  const copy: ReadableSpan = {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    startTime: span.startTime,
    endTime: span.endTime,
    status,
    attributes,
    links: span.links,
    events: events as ReadableSpan["events"],
    duration: span.duration,
    ended: span.ended,
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    // Events removed here were not dropped by limits, so the dropped count stays as it was.
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
  if (span.parentSpanContext !== undefined) {
    (copy as { parentSpanContext?: ReadableSpan["parentSpanContext"] }).parentSpanContext = span.parentSpanContext;
  }
  return copy;
}
