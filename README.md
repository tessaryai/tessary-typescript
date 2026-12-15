# tessary

The TypeScript SDK for [Tessary](https://tessary.ai). It sends your agent's traces to Tessary over OpenTelemetry and
fetches the prompts you manage there.

The SDK is a convenience layer over OpenTelemetry. Everything it sends, a hand-written OpenTelemetry setup could send
too, so you can drop it at any point and keep the same data.

```sh
npm install tessary@next @opentelemetry/api   # alphas are published under the next tag
```

Node.js 22.15 or newer, on OpenTelemetry JS 3.x. ESM and CommonJS. Apache-2.0.

## Quick start

```sh
export TESSARY_ENDPOINT=https://app.tessary.ai   # or your own instance's origin
export TESSARY_TOKEN=...                          # a project ingest key
```

With no OpenTelemetry setup yet, let Tessary build one:

```ts
import { Tessary, withContext } from "tessary";

const tessary = Tessary.init({ serviceName: "support-agent" });

await withContext({ sessionId: call.id, userId: customer.id, callSite: "refund-triage" }, () => agent.run(message));
```

`init()` registers a tracer provider, the AsyncLocalStorage context manager and the W3C propagator globally, and
refuses if another provider is already registered; `shutdown()` releases what it registered.
`OTEL_SERVICE_NAME` and `OTEL_RESOURCE_ATTRIBUTES` apply as in any OpenTelemetry setup, and `serviceName` wins over
both. With your own provider, add Tessary's processor; your other
processors and exporters are left alone:

```ts
const tessary = Tessary.create();
const provider = new TracerProvider({ spanProcessors: [tessary.spanProcessor, yourOtherProcessor] });
```

OpenTelemetry JS has no public way to add a processor to a provider after it is built, so this is the only way to join
an existing setup.

The endpoint and token come from the options, or else `TESSARY_ENDPOINT` and `TESSARY_TOKEN`. Spans go to
`<origin>/v1/traces` as gzipped OTLP protobuf, with exactly Tessary's headers: the SDK reads no `OTEL_EXPORTER_OTLP_*`
variable, so another backend's headers in your environment never reach Tessary.

## What it does

| Feature | What it does |
|---|---|
| `Tessary` | `init()` builds and registers a provider that exports to Tessary; `create()` gives a span processor for yours. |
| `withContext` | Scopes `session.id`, `user.id`, `gen_ai.conversation.id`, a call site and a prompt to a callback and everything async inside it. Session, user and conversation go on every span; the call site, `tessary.call_site.id`, only on LLM-call spans; the prompt link on every span. The values are added to Tessary's copy of each span only, never overwrite a value the producer set, and live in the OpenTelemetry context rather than baggage, so user ids never travel in outgoing request headers. `excluded: true` keeps every span in the block out of Tessary's copy (your other exporters still get them); `excluded: false` inside sends again. A span started under a parent span with no block of its own, as framework integrations do, takes its parent's values. |
| `spanFilter` | Decides which ended spans reach Tessary, for a provider that also carries spans Tessary has no use for: `spanFilter: instrumentationScopes("my-agents")` keeps only spans from tracers named `my-agents` or under it; `allOf(...)` combines filters. A filter that throws keeps the span out. |
| Content capture | `captureContent: true` or `false` sets the standard `OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT` unless the deployment already set it. With `false`, Tessary's copy of every span also loses message, prompt, tool, retrieval and reranker content, and errors lose their message, stack trace and status text, whatever the instrumentations recorded. Left unset, Tessary changes nothing and the framework integrations record no content. The variable counts as on when it is `true` or one of the conventions' `SPAN_ONLY`, `EVENT_ONLY`, `SPAN_AND_EVENT`. |
| `redact` | Called with each attribute's key and value on Tessary's copy of spans and span events. Return the value to send, or `null` to drop it. A value whose redactor throws is dropped, never sent unredacted; a span that cannot be shaped at all is dropped from Tessary's copy, and the error never reaches your code. |
| `flush` | Exports everything queued within a deadline and reports what happened since the previous flush: exported, failed, dropped, still pending, and whether it timed out. For serverless handlers. `shutdown()` waits at most 10 seconds for queued spans, then warns. |
| `tessary.prompts` | Managed prompts: `get` (and `getText`/`getChat`, which refuse the other type), `list`, `create`, `updateLabels`, `delete`, `clearCache`. Reads use the ingest token; writes need an admin key from `TESSARY_ADMIN_TOKEN`. `get` caches for 60 seconds, refreshes stale prompts in the background (one attempt, then a 5-second back-off after a failure), shares one fetch between concurrent cold reads, and returns a `fallback` you supply when the server cannot answer. Prompts compile `{{variables}}` and chat placeholders, and `prompt.linked(fn)` links every span inside to that version. |

### Privacy

```ts
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.]+/g;

Tessary.init({
  captureContent: false,
  redact: (key, value) => {
    if (key === "enduser.phone") return null;
    return typeof value === "string" ? value.replace(EMAIL, "[email]") : value;
  },
});
```

### Flushing in short-lived processes

```ts
const result = await tessary.flush(5_000);
if (!result.ok) console.warn("tessary", result);
```

### Prompts

```ts
const prompt = await tessary.prompts.get("refund-triage", { fallback: "You handle refunds for {{store}}." });
const reply = await prompt.linked(() => llm.chat({ system: prompt.compile({ store: "Acme" }), user: question }));

await tessary.prompts.create("refund-triage", "You handle refunds for {{store}}. Ask for the order number first.", {
  labels: ["staging"],
  commitMessage: "Ask for the order number first",
});
await tessary.prompts.updateLabels("refund-triage", 8, { newLabels: ["production"] });
```

A prompt kept in your own code can still be linked to traces: `withContext({ prompt: ["refund-triage", "v12"] }, fn)`.

## Frameworks

Each integration is a subpath export with its framework as an optional peer dependency. **Message content is off by
default** in the three integrations below: they write it onto spans every backend of your application receives, so it
is recorded only with `captureContent: true` or when the deployment sets
`OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true`.

| Framework | Import | Turn on | Spans from |
|---|---|---|---|
| Vercel AI SDK 7 | `tessary/ai-sdk` | `instrumentAiSdk(tessary)` | The AI SDK's own `@ai-sdk/otel` integration, which emits the GenAI conventions itself, on Tessary's tracer. The AI SDK records inputs and outputs unless told otherwise; this integration applies Tessary's content default to every call, and a call that sets `recordInputs: true` itself still records. |
| OpenAI Agents SDK | `tessary/openai-agents` | `instrumentOpenAIAgents(tessary)` | A trace processor that turns the SDK's own traces into GenAI spans: agents as `invoke_agent`, model calls as `chat`, tools as `execute_tool`, and the trace's `groupId` as `gen_ai.conversation.id`. The SDK's exporter to OpenAI keeps running unless you pass `openaiTraceExport: false`. With `traceIncludeSensitiveData: false`, the SDK leaves the model and usage off its response spans too. |
| LangChain.js and LangGraph.js | `tessary/langchain` | `callbacks: [new TessaryCallbackHandler(tessary)]` | A callback handler: chat models as `chat`, plain LLMs as `text_completion`, tools as `execute_tool`, the outermost chain as `invoke_workflow`, and the run's `thread_id` (or `conversation_id`) metadata as `gen_ai.conversation.id`. Retrievers get `retrieval` spans; LangGraph interrupts end a run without marking it failed. Pass the thread id in `metadata`, since LangChain copies it there only for its own tracer. |
| Anthropic SDK | nothing | — | `@anthropic-ai/sdk` 0.134 and later traces itself in the GenAI conventions whenever a global tracer provider is registered: `init()` registers one, and with `create()` your own provider must be the global one. Its content recording is its own setting (`ANTHROPIC_OPEN_TELEMETRY_TRACES_CONTENT_MODE`, off by default); Tessary's `captureContent: false` still strips it from Tessary's copy. |

```ts
import { instrumentAiSdk } from "tessary/ai-sdk";

instrumentAiSdk(tessary);
await generateText({ model, prompt, telemetry: { functionId: "refund-triage" } });
```

## What goes on the wire

Spans use the OpenTelemetry GenAI and core semantic conventions. Where those have no name, Tessary defines one under
`tessary.*`: `tessary.call_site.id`, and the `tessary.prompt.name` and `tessary.prompt.version` pair that links a span
to a managed prompt. The SDK never translates one instrumentation's vocabulary into another; Tessary's ingest reads the
common ones as they are. See the [ingestion contract](https://docs.tessary.ai/reference/ingestion-contract) and the
[instrumentation guide](https://docs.tessary.ai/instrument/overview).

## Development

```sh
pnpm install
pnpm verify    # typecheck, lint, tests with coverage floors, build, package checks
```

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[Apache License 2.0](LICENSE).
