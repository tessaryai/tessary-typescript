// SPDX-License-Identifier: Apache-2.0
import { type Span, trace } from "@opentelemetry/api";
import { PROMPT_NAME, PROMPT_VERSION } from "../attributes.js";
import { withContext } from "../context.js";
import { render, scan } from "./templates.js";

/** A chat message: a role such as `system`, `user` or `assistant`, and its text. */
export interface ChatMessage {
  readonly role: string;
  readonly content: string;
}

/** A slot a list of messages fills at compile time, such as a conversation's history. */
export interface Placeholder {
  readonly type: "placeholder";
  readonly name: string;
}

export type ChatItem = ChatMessage | Placeholder;

export function isPlaceholder(item: ChatItem): item is Placeholder {
  return (item as Placeholder).type === "placeholder";
}

export interface PromptMetadata {
  readonly name: string;
  readonly version: number;
  readonly config: Readonly<Record<string, unknown>>;
  readonly labels: readonly string[];
  readonly tags: readonly string[];
  readonly commitMessage: string | undefined;
  readonly isFallback: boolean;
}

/** One version of a managed prompt, or a fallback built from your own text when `isFallback` is true. */
abstract class BasePrompt implements PromptMetadata {
  readonly name: string;
  /** The version number; 0 for a fallback. */
  readonly version: number;
  /** The model configuration stored with the version, such as `model` or `temperature`. */
  readonly config: Readonly<Record<string, unknown>>;
  /** The labels on this version, including `latest` on the highest one. */
  readonly labels: readonly string[];
  readonly tags: readonly string[];
  readonly commitMessage: string | undefined;
  readonly isFallback: boolean;

  protected constructor(metadata: PromptMetadata) {
    this.name = metadata.name;
    this.version = metadata.version;
    this.config = Object.freeze({ ...metadata.config });
    this.labels = Object.freeze([...metadata.labels]);
    this.tags = Object.freeze([...metadata.tags]);
    this.commitMessage = metadata.commitMessage;
    this.isFallback = metadata.isFallback;
  }

  /** The `{{variable}}` names in first-seen order, each once. */
  abstract variables(): string[];

  /** The span attributes that link a call to this version; empty for a fallback. */
  spanAttributes(): Readonly<Record<string, string>> {
    if (this.isFallback) {
      return {};
    }
    return { [PROMPT_NAME]: this.name, [PROMPT_VERSION]: String(this.version) };
  }

  /**
   * Runs `fn` with every span started inside it linked to this version, on Tessary's copy. A fallback links nothing,
   * even inside another prompt's block.
   */
  linked<T>(fn: () => T): T {
    return withContext({ prompt: this }, fn);
  }

  /** Sets the link attributes on `span`, by default the active one, and returns it. */
  link(span: Span | undefined = trace.getActiveSpan()): Span | undefined {
    if (span !== undefined) {
      span.setAttributes(this.spanAttributes());
    }
    return span;
  }
}

/** A text prompt: one template string. */
export class TextPrompt extends BasePrompt {
  readonly type = "text" as const;
  /** The template, with `{{variables}}` as written. */
  readonly body: string;

  constructor(metadata: PromptMetadata, body: string) {
    super(metadata);
    this.body = body;
  }

  /** A fallback built from your own text: version 0, never cached, never linked. */
  static fallback(name: string, body: string): TextPrompt {
    return new TextPrompt(fallbackMetadata(name), body);
  }

  /** The template with each given variable replaced; a variable not given stays as written. */
  compile(variables: Readonly<Record<string, unknown>> = {}): string {
    return render(this.body, variables);
  }

  variables(): string[] {
    const seen: string[] = [];
    scan(this.body, seen);
    return seen;
  }
}

/** A chat prompt: messages and placeholders. */
export class ChatPrompt extends BasePrompt {
  readonly type = "chat" as const;
  /** The messages and placeholders, with `{{variables}}` as written. */
  readonly body: readonly ChatItem[];

  constructor(metadata: PromptMetadata, body: readonly ChatItem[]) {
    super(metadata);
    this.body = Object.freeze(body.map((item) => Object.freeze({ ...item })));
  }

  /** A fallback built from your own messages: version 0, never cached, never linked. */
  static fallback(name: string, body: readonly ChatItem[]): ChatPrompt {
    return new ChatPrompt(fallbackMetadata(name), body);
  }

  /**
   * Every message with each given variable replaced. A placeholder whose variable is an array of messages is replaced
   * by those messages, compiled too; any other placeholder stays in the result.
   */
  compile(variables: Readonly<Record<string, unknown>> = {}): ChatItem[] {
    const out: ChatItem[] = [];
    for (const item of this.body) {
      if (!isPlaceholder(item)) {
        out.push({ role: item.role, content: render(item.content, variables) });
        continue;
      }
      const fill = Object.hasOwn(variables, item.name) ? variables[item.name] : undefined;
      if (!Array.isArray(fill)) {
        out.push({ type: "placeholder", name: item.name });
        continue;
      }
      for (const entry of fill) {
        if (!isMessage(entry)) {
          throw new TypeError(`The value for placeholder '${item.name}' must be an array of {role, content} messages`);
        }
        out.push({ role: entry.role, content: render(entry.content, variables) });
      }
    }
    return out;
  }

  /** `compile()` for a caller that needs plain messages; throws when a placeholder is left unfilled. */
  compileMessages(variables: Readonly<Record<string, unknown>> = {}): ChatMessage[] {
    return this.compile(variables).map((item) => {
      if (isPlaceholder(item)) {
        throw new TypeError(`Placeholder '${item.name}' has no message array value`);
      }
      return item;
    });
  }

  variables(): string[] {
    const seen: string[] = [];
    for (const item of this.body) {
      if (!isPlaceholder(item)) {
        scan(item.content, seen);
      }
    }
    return seen;
  }
}

export type Prompt = TextPrompt | ChatPrompt;

function isMessage(value: unknown): value is ChatMessage {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as ChatMessage).role === "string" &&
    typeof (value as ChatMessage).content === "string"
  );
}

function fallbackMetadata(name: string): PromptMetadata {
  if (typeof name !== "string" || name.trim() === "") {
    throw new TypeError("name must not be blank");
  }
  return {
    name: name.trim(),
    version: 0,
    config: {},
    labels: [],
    tags: [],
    commitMessage: undefined,
    isFallback: true,
  };
}
