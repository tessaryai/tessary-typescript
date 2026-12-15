// SPDX-License-Identifier: Apache-2.0
import type { ReadableSpan } from "@opentelemetry/sdk-trace";

/**
 * Decides which spans reach Tessary. Called with each span as it ends; `false` keeps it out of Tessary's copy. Your
 * other exporters still receive every span. A filter that throws keeps the span out, and the error never reaches your
 * code.
 *
 * Use it when the provider Tessary joins also carries spans Tessary has no use for, such as a web application's HTTP
 * and database spans:
 *
 * ```ts
 * Tessary.create({ spanFilter: instrumentationScopes("example-agents") });
 * ```
 */
export type SpanFilter = (span: ReadableSpan) => boolean;

/**
 * Only spans from tracers named `name`, or under it: `"com.example"` matches the tracers `com.example` and
 * `com.example.agents`, not `com.examples`.
 */
export function instrumentationScopes(...names: string[]): SpanFilter {
  if (names.length === 0 || names.some((name) => typeof name !== "string" || name.trim() === "")) {
    throw new TypeError("give at least one instrumentation scope name, none blank");
  }
  const scopes = [...names];
  return (span) => {
    const scope = span.instrumentationScope.name;
    return scopes.some((name) => scope === name || scope.startsWith(`${name}.`));
  };
}

/** Exports a span only when every filter would. */
export function allOf(...filters: SpanFilter[]): SpanFilter {
  if (filters.some((f) => typeof f !== "function")) throw new TypeError("every filter must be a function");
  const all = [...filters];
  return (span) => all.every((f) => f(span));
}
