// SPDX-License-Identifier: Apache-2.0
import { defineConfig } from "tsdown";

export default defineConfig({
  entry: ["src/index.ts", "src/ai-sdk.ts", "src/openai-agents.ts", "src/langchain.ts"],
  format: ["esm", "cjs"],
  dts: true,
  platform: "node",
  target: "node22",
  sourcemap: true,
  clean: true,
  // Peers stay external: the application's own versions run.
  external: [/^@opentelemetry\/api$/, /^ai$/, /^@ai-sdk\//, /^@openai\//, /^@langchain\//],
});
