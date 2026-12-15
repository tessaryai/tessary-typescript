// SPDX-License-Identifier: Apache-2.0
import { PromptTransportError } from "./errors.js";
import { type ChatItem, ChatPrompt, type Prompt, TextPrompt } from "./prompt.js";

/** One prompt in a PromptPage. */
export interface PromptSummary {
  readonly name: string;
  readonly type: "text" | "chat";
  /** Every version number, ascending. */
  readonly versions: readonly number[];
  /** Every label on any version, sorted, with `latest`. */
  readonly labels: readonly string[];
  readonly tags: readonly string[];
  /** When the prompt last changed, as the server sent it (ISO-8601). */
  readonly updatedAt: string;
  /** The newest version's configuration. */
  readonly latestConfig: Readonly<Record<string, unknown>>;
}

/** One page of a project's prompts, ordered by name. `total` counts every prompt matching the filters. */
export interface PromptPage {
  readonly items: readonly PromptSummary[];
  readonly page: number;
  readonly limit: number;
  readonly total: number;
}

const unusable = () => new PromptTransportError("The server answered 2xx without a usable name, version, type or body");

/** A prompt from a PublicPrompt object; anything unusable is a transport error, so a fetch falls back. */
export function promptFrom(data: Record<string, unknown>): Prompt {
  const { name, version, type, body } = data;
  if (
    typeof name !== "string" ||
    typeof version !== "number" ||
    !Number.isInteger(version) ||
    version < 0 ||
    (type !== "text" && type !== "chat")
  ) {
    throw unusable();
  }
  const metadata = {
    name,
    version,
    config: record(data.config),
    labels: strings(data.labels),
    tags: strings(data.tags),
    commitMessage: typeof data.commit_message === "string" ? data.commit_message : undefined,
    isFallback: false,
  };
  if (type === "text") {
    if (typeof body !== "string") throw unusable();
    return new TextPrompt(metadata, body);
  }
  if (!Array.isArray(body)) throw unusable();
  return new ChatPrompt(
    metadata,
    body.map((item) => chatItem(item) ?? throwUnusable()),
  );
}

function throwUnusable(): never {
  throw unusable();
}

function chatItem(item: unknown): ChatItem | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const value = item as Record<string, unknown>;
  if (value.type === "placeholder") {
    return typeof value.name === "string" && value.name !== "" ? { type: "placeholder", name: value.name } : undefined;
  }
  if (typeof value.role === "string" && typeof value.content === "string") {
    return { role: value.role, content: value.content };
  }
  return undefined;
}

export function chatToWire(items: readonly ChatItem[]): Record<string, string>[] {
  return items.map((item) =>
    "type" in item && item.type === "placeholder"
      ? { type: "placeholder", name: item.name }
      : { role: (item as { role: string }).role, content: (item as { content: string }).content },
  );
}

export function pageFrom(data: Record<string, unknown>): PromptPage {
  if (!Array.isArray(data.items)) throw unusable();
  const items = data.items.map((raw): PromptSummary => {
    const item = (raw ?? {}) as Record<string, unknown>;
    if (typeof item.name !== "string") throw unusable();
    return Object.freeze({
      name: item.name,
      type: item.type === "chat" ? "chat" : "text",
      versions: Object.freeze(Array.isArray(item.versions) ? item.versions.filter((v) => Number.isInteger(v)) : []),
      labels: strings(item.labels),
      tags: strings(item.tags),
      updatedAt: typeof item.updated_at === "string" ? item.updated_at : "",
      latestConfig: record(item.latest_config),
    });
  });
  const num = (value: unknown, otherwise: number) => (typeof value === "number" ? value : otherwise);
  return Object.freeze({
    items: Object.freeze(items),
    page: num(data.page, 1),
    limit: num(data.limit, items.length),
    total: num(data.total, items.length),
  });
}

function strings(value: unknown): readonly string[] {
  return Object.freeze(Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : []);
}

function record(value: unknown): Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? Object.freeze({ ...(value as Record<string, unknown>) })
    : Object.freeze({});
}
