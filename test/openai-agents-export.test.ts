// SPDX-License-Identifier: Apache-2.0
import { addTraceProcessor, setTraceProcessors } from "@openai/agents";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Tessary } from "../src/index.js";
import { instrumentOpenAIAgents } from "../src/openai-agents.js";

vi.mock("@openai/agents", async (importOriginal) => {
  const real = await importOriginal<typeof import("@openai/agents")>();
  return { ...real, addTraceProcessor: vi.fn(), setTraceProcessors: vi.fn() };
});

afterEach(() => vi.clearAllMocks());

describe("OpenAI's hosted trace export (Python's openai_trace_export)", () => {
  const tessary = () => Tessary.create({ endpoint: "https://t.example", token: "t", env: {} });

  it("keeps OpenAI's exporter by default and adds Tessary's processor beside it", () => {
    const processor = instrumentOpenAIAgents(tessary());
    expect(addTraceProcessor).toHaveBeenCalledWith(processor);
    expect(setTraceProcessors).not.toHaveBeenCalled();
  });

  it("replaces the registered processors with Tessary's when openaiTraceExport is false", () => {
    const processor = instrumentOpenAIAgents(tessary(), { openaiTraceExport: false });
    expect(setTraceProcessors).toHaveBeenCalledWith([processor]);
    expect(addTraceProcessor).not.toHaveBeenCalled();
  });
});
