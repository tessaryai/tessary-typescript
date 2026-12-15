// SPDX-License-Identifier: Apache-2.0
import { type Context, createContextKey, context as otelContext } from "@opentelemetry/api";
import { PROMPT_NAME, PROMPT_VERSION } from "./attributes.js";

/** Values scoped to a block of code. Every field is optional; an omitted one keeps the outer block's value. */
export interface TessaryContextValues {
  /** `session.id` on every span in scope. */
  sessionId?: string;
  /** `user.id` on every span in scope. */
  userId?: string;
  /** `gen_ai.conversation.id` on every span in scope. */
  conversationId?: string;
  /** `tessary.call_site.id` on the LLM-call spans in scope. */
  callSite?: string;
  /**
   * Links every span in scope to a prompt: one from `tessary.prompts`, or a `[name, version]` pair for a prompt kept
   * elsewhere. A fallback prompt links nothing and masks a prompt set by an outer block.
   */
  prompt?: { spanAttributes(): Readonly<Record<string, string>> } | readonly [name: string, version?: string | number];
  /**
   * `true` keeps every span started in scope out of Tessary's copy; the application's other exporters still get them.
   * `false` inside an excluded block sends again.
   */
  excluded?: boolean;
}

/** What is in scope, with the prompt resolved to its span attributes (empty: masked by a fallback). */
export interface Scope {
  readonly sessionId?: string;
  readonly userId?: string;
  readonly conversationId?: string;
  readonly callSite?: string;
  readonly prompt?: Readonly<Record<string, string>>;
  readonly excluded?: boolean;
}

const KEY = createContextKey("tessary.context");

/** The values in scope in `context`, by default the active one. */
export function currentScope(ctx: Context = otelContext.active()): Scope {
  return scopeIn(ctx) ?? {};
}

/** @internal The scope `context` holds, or `undefined` when no block set one (unlike an empty scope). */
export function scopeIn(ctx: Context): Scope | undefined {
  return ctx.getValue(KEY) as Scope | undefined;
}

/** `context` with `values` merged over what it already holds. */
export function withScope(values: TessaryContextValues, ctx: Context = otelContext.active()): Context {
  const outer = currentScope(ctx);
  const next: { -readonly [K in keyof Scope]: Scope[K] } = { ...outer };
  if (values.sessionId !== undefined) next.sessionId = values.sessionId;
  if (values.userId !== undefined) next.userId = values.userId;
  if (values.conversationId !== undefined) next.conversationId = values.conversationId;
  if (values.callSite !== undefined) next.callSite = values.callSite;
  if (values.prompt !== undefined) next.prompt = promptAttributes(values.prompt);
  if (values.excluded !== undefined) next.excluded = values.excluded;
  return ctx.setValue(KEY, Object.freeze(next));
}

/**
 * Runs `fn` with the values in scope. Session, user and conversation go on every span started inside it; the call
 * site goes only on spans that are LLM calls; the prompt link goes on every span. The values are added to Tessary's
 * copy of each span only and never overwrite a value the producer set. They live in the OpenTelemetry context, never in
 * baggage, so user ids never travel in outgoing request headers.
 *
 * ```ts
 * await withContext({ sessionId: call.id, userId: customer.id, callSite: "refund-triage" }, () => agent.run(message));
 * ```
 *
 * Context follows async work through the OpenTelemetry context manager (AsyncLocalStorage in Node), which
 * `Tessary.init()` registers when it builds the provider.
 */
export function withContext<T>(values: TessaryContextValues, fn: () => T): T {
  return otelContext.with(withScope(values), fn);
}

function promptAttributes(prompt: NonNullable<TessaryContextValues["prompt"]>): Readonly<Record<string, string>> {
  if (Array.isArray(prompt)) {
    const [name, version] = prompt as readonly [string, (string | number)?];
    if (typeof name !== "string" || name.trim() === "") {
      throw new TypeError("prompt must be a prompt from tessary.prompts or a [name, version] pair");
    }
    return Object.freeze(
      version === undefined ? { [PROMPT_NAME]: name } : { [PROMPT_NAME]: name, [PROMPT_VERSION]: String(version) },
    );
  }
  const linkable = prompt as { spanAttributes?: () => Readonly<Record<string, string>> };
  if (typeof linkable.spanAttributes !== "function") {
    throw new TypeError("prompt must be a prompt from tessary.prompts or a [name, version] pair");
  }
  return Object.freeze({ ...linkable.spanAttributes() });
}
