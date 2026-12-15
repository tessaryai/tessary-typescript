# Contributing

Thanks for helping. Issues and pull requests are welcome.

## Rules the SDK keeps

1. **OpenTelemetry is the only transport.** The SDK sends spans over OTLP/HTTP to `/v1/traces` and reads prompts from
   `/v1/prompts`. It emits nothing a hand-written OpenTelemetry setup could not emit.
2. **Standard names first.** Spans use the OpenTelemetry GenAI and core semantic conventions. A `tessary.*` name is
   added only where no standard one exists, and it is documented before the SDK emits it.
3. **No translation between vocabularies.** Normalising OpenInference, OpenLLMetry and other dialects is the ingest
   pipeline's job. Tessary's span processor changes spans only to add Tessary's context or to remove what the
   application asked to keep private, and only on Tessary's copy. A framework module writes standard attributes from
   the framework's own objects (its messages, response and tool call), never by renaming another vocabulary's attributes.
4. **No vendor's proprietary fields.** The SDK reads and writes standard OpenTelemetry attributes and `tessary.*`
   ones, never another product's own attributes or API shapes.
5. **Only what the product receives.** A feature ships here only once the Tessary server route that takes it exists.
6. **Nothing extra in the application's dependency tree.** The SDK depends on OpenTelemetry's own packages only;
   `@opentelemetry/api` and every framework are peer dependencies, so the application's own versions run. Spans go out
   through `fetch` and `CompressionStream`, with no HTTP or compression library.

## Working on it

```sh
pnpm install
pnpm verify    # typecheck, Biome, tests with coverage floors (90% lines, 80% branches), build, publint, attw
```

CI runs the same on Node 22, 24 and 26 and scans for secrets.

Every test names the bug it guards against in a `// Bug:` comment where the name alone does not. Prefer the real thing
over mocks: the export and prompt tests run against a local HTTP server, and the integration tests drive each
framework's own APIs (the AI SDK's mock model, LangChain runnables and tools, the Agents SDK's tracing helpers).

Anything under `src/internal` is not public API and may change in any release. New source files start with
`// SPDX-License-Identifier: Apache-2.0`. pnpm holds back packages published less than a day ago; leave that guard on.

## Releasing

Set `version` in `package.json` and `src/version.ts` (a test keeps them in step), merge to `main`, then push a
`v<version>` tag on that commit. The release workflow checks the tag, runs the full matrix, and, after a reviewer
approves the `npm` environment, publishes with npm trusted publishing and provenance. Prereleases (`-alpha.N`,
`-beta.N`, `-rc.N`) go under the `next` dist-tag.

The very first version is published by hand, because npm adds a trusted publisher only to a package that exists: run
`pnpm install --frozen-lockfile && pnpm verify`, then `npm publish --access public --tag next` (its `prepack` builds
`dist/`), from a clean checkout of the tagged commit, then on npmjs.com add the trusted
publisher (this repository, workflow `release.yml`, environment `npm`) within two days, and set publishing access to
require 2FA and disallow tokens.

Report security issues as `SECURITY.md` describes.

## License

By contributing you agree that your contributions are licensed under the [Apache License 2.0](LICENSE).
