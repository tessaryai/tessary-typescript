// SPDX-License-Identifier: Apache-2.0
import { type Attributes, type AttributeValue, diag, type SpanStatus, SpanStatusCode } from "@opentelemetry/api";

/**
 * Rewrites or drops attribute values on Tessary's copy of each span and span event. Return the value to send, or
 * `undefined`/`null` to drop it. A value whose redactor throws is dropped, never sent unredacted.
 */
// "true" from the OpenTelemetry JS instrumentations; the GenAI conventions' enum from newer ones (as the Python SDK).
const CAPTURE_ON = new Set(["true", "span_only", "event_only", "span_and_event"]);

export type Redactor = (key: string, value: AttributeValue) => AttributeValue | null | undefined;

export const CAPTURE_VARIABLE = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT";

const CONTENT_KEYS = new Set([
  // OpenTelemetry GenAI, current and earlier conventions
  "gen_ai.input.messages",
  "gen_ai.output.messages",
  "gen_ai.system_instructions",
  "gen_ai.tool.call.arguments",
  "gen_ai.tool.call.result",
  "gen_ai.prompt",
  "gen_ai.completion",
  "gen_ai.retrieval.query.text",
  "gen_ai.retrieval.documents",
  // OpenInference
  "input.value",
  "output.value",
  "llm.prompts",
  "llm.prompt_template.template",
  "llm.prompt_template.variables",
  "reranker.query",
  // OpenLLMetry
  "traceloop.entity.input",
  "traceloop.entity.output",
  // Errors often quote the prompt or a tool's input
  "exception.message",
  "exception.stacktrace",
]);
const CONTENT_PREFIXES = [
  "gen_ai.prompt.",
  "gen_ai.completion.",
  "llm.input_messages",
  "llm.output_messages",
  "llm.prompts.",
];
const CONTENT_INDEXED: [string, string][] = [
  ["retrieval.documents.", ".document.content"],
  ["embedding.embeddings.", ".embedding.text"],
  ["reranker.input_documents.", ".document.content"],
  ["reranker.output_documents.", ".document.content"],
];
const CONTENT_EVENTS = new Set([
  "gen_ai.user.message",
  "gen_ai.system.message",
  "gen_ai.assistant.message",
  "gen_ai.tool.message",
  "gen_ai.choice",
  "gen_ai.content.prompt",
  "gen_ai.content.completion",
  "gen_ai.client.inference.operation.details",
]);

export function isContent(key: string): boolean {
  return (
    CONTENT_KEYS.has(key) ||
    CONTENT_PREFIXES.some((p) => key.startsWith(p)) ||
    CONTENT_INDEXED.some(([p, s]) => key.startsWith(p) && key.endsWith(s))
  );
}

export function isContentEvent(name: string): boolean {
  return CONTENT_EVENTS.has(name);
}

export interface ShapedEvent {
  name: string;
  attributes?: Attributes;
  time: unknown;
  droppedAttributesCount?: number;
}

/**
 * Decides what of a span's content reaches Tessary: the capture switch removes message content in the GenAI,
 * OpenInference and OpenLLMetry dialects, and the redactor rewrites or drops any value. Not part of the public API.
 */
// Per environment object, the policy whose value the capture variable holds, so only that policy ever removes it.
const owners = new WeakMap<object, { policy: ContentPolicy; value: string }>();

export class ContentPolicy {
  constructor(
    readonly captureContent: boolean | undefined,
    private readonly redactor: Redactor | undefined,
    private readonly env: Record<string, string | undefined>,
  ) {}

  get changesSpans(): boolean {
    return this.captureContent === false || this.redactor !== undefined;
  }

  /**
   * Whether instrumentations should record message content: this policy's switch when set, else the deployment's
   * OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT, else off, as in the OpenTelemetry instrumentations.
   */
  recordsContent(): boolean {
    if (this.captureContent !== undefined) return this.captureContent;
    return CAPTURE_ON.has((this.env[CAPTURE_VARIABLE] ?? "").trim().toLowerCase());
  }

  /**
   * Tells instrumentations what to record through the standard variable. It is process-wide, so it reaches the
   * application's other backends too; a value the deployment already set wins. `restore()` undoes it.
   */
  configure(): void {
    if (this.captureContent === undefined) return;
    const current = this.env[CAPTURE_VARIABLE];
    const owner = owners.get(this.env);
    const setByTessary = current !== undefined && owner !== undefined && owner.value === current;
    if (current !== undefined && !setByTessary) {
      diag.debug(`${CAPTURE_VARIABLE} is already set; tessary leaves it as it is`);
      return;
    }
    // Unset, or set by an earlier Tessary: this policy takes it over, so closing the earlier one leaves it be.
    const value = String(this.captureContent);
    this.env[CAPTURE_VARIABLE] = value;
    owners.set(this.env, { policy: this, value });
  }

  restore(): void {
    const owner = owners.get(this.env);
    if (owner?.policy !== this) return;
    if (this.env[CAPTURE_VARIABLE] === owner.value) {
      delete this.env[CAPTURE_VARIABLE];
    }
    owners.delete(this.env);
  }

  /** The attributes Tessary receives; returns `attributes` itself when nothing changes. */
  attributes(attributes: Attributes): Attributes {
    if (!this.changesSpans) return attributes;
    const kept: Attributes = {};
    let changed = false;
    for (const [key, value] of Object.entries(attributes)) {
      if (value === undefined) continue;
      if (this.captureContent === false && isContent(key)) {
        changed = true;
        continue;
      }
      let shaped: AttributeValue | null | undefined = value;
      if (this.redactor !== undefined) {
        try {
          shaped = this.redactor(key, value);
        } catch (error) {
          diag.warn(`tessary redactor threw on ${key}; the value was dropped`, error);
          changed = true;
          continue;
        }
        if (shaped === null || shaped === undefined) {
          changed = true;
          continue;
        }
        if (!isAttributeValue(shaped)) {
          diag.warn(`tessary redactor returned a value that is not an attribute value for ${key}; it was dropped`);
          changed = true;
          continue;
        }
        if (shaped !== value) changed = true;
      }
      kept[key] = shaped;
    }
    return changed ? kept : attributes;
  }

  /**
   * With capture off the status keeps its code and loses its message, which often repeats an error message that quotes
   * the prompt or a tool's input. Returns `status` itself when nothing changes.
   */
  status(status: SpanStatus): SpanStatus {
    if (this.captureContent === false && status.message) {
      return { code: status.code ?? SpanStatusCode.UNSET };
    }
    return status;
  }

  /** Returns `events` itself when nothing changes. */
  events<E extends ShapedEvent>(events: readonly E[]): readonly E[] {
    if (!this.changesSpans || events.length === 0) return events;
    let changed = false;
    const shaped: E[] = [];
    for (const event of events) {
      if (this.captureContent === false && isContentEvent(event.name)) {
        changed = true;
        continue;
      }
      const original = event.attributes ?? {};
      const kept = this.attributes(original);
      if (kept !== original) {
        changed = true;
        // Attributes removed here were not dropped by limits, so the event's dropped count stays as it was.
        shaped.push({ ...event, attributes: kept });
      } else {
        shaped.push(event);
      }
    }
    return changed ? shaped : events;
  }
}

function isAttributeValue(value: unknown): value is AttributeValue {
  const scalar = (v: unknown) => typeof v === "string" || typeof v === "number" || typeof v === "boolean";
  if (scalar(value)) return true;
  if (!Array.isArray(value)) return false;
  const first = value.find((v) => v !== null && v !== undefined);
  return value.every((v) => v === null || v === undefined || (scalar(v) && typeof v === typeof first));
}
