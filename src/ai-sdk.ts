// SPDX-License-Identifier: Apache-2.0
import { OpenTelemetry, type OpenTelemetryOptions } from "@ai-sdk/otel";
import { type TracerProvider, trace } from "@opentelemetry/api";
import { registerTelemetry, type Telemetry } from "ai";
import type { Tessary } from "./tessary.js";

const SCOPE = "tessary.ai-sdk";

export interface AiSdkOptions extends Omit<OpenTelemetryOptions, "tracer"> {
  /** Where the spans go; defaults to the provider `Tessary.init()` built, else the global one. */
  tracerProvider?: TracerProvider;
}

/**
 * The Vercel AI SDK's own OpenTelemetry integration (`@ai-sdk/otel`) on Tessary's tracer, with Tessary's content
 * default applied to every call. The integration emits the GenAI conventions itself (`invoke_agent`, `chat`,
 * `execute_tool` and `embeddings` spans with role+parts content); Tessary adds the tracer and the content gate.
 *
 * The AI SDK records inputs and outputs unless a call says otherwise, and they land on spans every backend of the
 * application receives. Unless `tessary.recordsContent()` is true, this integration records none, whatever the call
 * leaves unset; a call that sets `recordInputs` or `recordOutputs` to `true` itself still records.
 */
export function aiSdkIntegration(tessary: Tessary, options: AiSdkOptions = {}): Telemetry {
  const { tracerProvider, ...rest } = options;
  const provider = tracerProvider ?? tessary.tracerProvider ?? trace.getTracerProvider();
  const inner = new OpenTelemetry({
    ...rest,
    tracer: provider.getTracer(SCOPE) as NonNullable<OpenTelemetryOptions["tracer"]>,
  });
  return gateContent(inner, () => tessary.recordsContent());
}

/**
 * Registers `aiSdkIntegration(tessary)` with the AI SDK for every call.
 *
 * ```ts
 * import { instrumentAiSdk } from "tessary/ai-sdk";
 * instrumentAiSdk(tessary);
 * await generateText({ model, prompt, telemetry: { functionId: "refund-triage" } });
 * ```
 */
export function instrumentAiSdk(tessary: Tessary, options: AiSdkOptions = {}): Telemetry {
  const integration = aiSdkIntegration(tessary, options);
  registerTelemetry(integration);
  return integration;
}

/**
 * Per-call telemetry settings stating Tessary's content default explicitly, for code that passes `telemetry:` options
 * and wants them to read the same as the registered integration.
 */
export function callTelemetry(
  tessary: Tessary,
  settings: { functionId?: string } = {},
): { isEnabled: true; recordInputs: boolean; recordOutputs: boolean; functionId?: string } {
  const content = tessary.recordsContent();
  return {
    isEnabled: true,
    recordInputs: content,
    recordOutputs: content,
    ...(settings.functionId !== undefined ? { functionId: settings.functionId } : {}),
  };
}

/**
 * Every event the AI SDK hands the integration carries the call's `recordInputs` and `recordOutputs`; `@ai-sdk/otel`
 * records unless one is `false`. This sets both to `false` when content is off and the call did not ask for it.
 */
function gateContent(inner: OpenTelemetry, recordsContent: () => boolean): Telemetry {
  return new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const [event, ...rest] = args;
        if (typeof event === "object" && event !== null && !recordsContent()) {
          const call = event as { recordInputs?: unknown; recordOutputs?: unknown };
          const gated = {
            ...event,
            recordInputs: call.recordInputs === true,
            recordOutputs: call.recordOutputs === true,
          };
          return value.apply(target, [gated, ...rest]);
        }
        return value.apply(target, args);
      };
    },
  }) as unknown as Telemetry;
}
