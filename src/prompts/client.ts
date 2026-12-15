// SPDX-License-Identifier: Apache-2.0
import { bearerToken, type Env, fromEnv, origin, processEnv, trimSpace } from "../internal/settings.js";
import { PromptCache } from "./cache.js";
import { PromptError, PromptNotFoundError } from "./errors.js";
import { type ChatItem, ChatPrompt, type Prompt, TextPrompt } from "./prompt.js";
import { type Fetch, type Ref, type Sleep, Transport } from "./transport.js";
import { chatToWire, type PromptPage, pageFrom, promptFrom } from "./wire.js";

export const MAX_RETRIES_CAP = 4;

export interface PromptClientOptions {
  /** The instance origin, such as `https://app.tessary.ai`. Else `TESSARY_ENDPOINT`. */
  endpoint?: string;
  /** A project ingest key, which reads prompts. Else `TESSARY_TOKEN`. */
  apiKey?: string;
  /** An admin key for writes. Else `TESSARY_ADMIN_TOKEN`, read at each write. */
  adminToken?: string;
  /** The deadline of each attempt, body included. Defaults to 5 000 ms. */
  timeoutMs?: number;
  /** How long a prompt is served before a background refresh. Defaults to 60 000 ms; 0 turns caching off. */
  cacheTtlMs?: number;
  /** Retries of a read after a 429, a 5xx or a connection failure, 0 to 4. Defaults to 2. */
  maxRetries?: number;
  /** The base wait between attempts, plus up to 250 ms of jitter. Defaults to 500 ms. */
  retryBackoffMs?: number;
  /** A fetch to use instead of the global one. */
  fetch?: Fetch;
  /** @internal */
  env?: Env;
  /** @internal */
  now?: () => number;
  /** @internal */
  sleep?: Sleep;
  /** @internal Runs background refreshes; defaults to a fire-and-forget microtask. */
  schedule?: (job: () => Promise<void>) => void;
}

export interface GetOptions {
  /** A version by number, at least 1. Not with `label`. */
  version?: number;
  /** The version a label points at, such as `staging` or `latest`. Not with `version`. */
  label?: string;
  /** Overrides the client's cache TTL for this call. */
  cacheTtlMs?: number;
  /**
   * Returned instead of an error when the fetch fails and nothing is cached: text, or chat messages. It has version 0,
   * is never cached, and links nothing.
   */
  fallback?: string | readonly ChatItem[];
  /** Retries for this call, 0 to 4. */
  maxRetries?: number;
  /** The deadline of each attempt for this call. */
  fetchTimeoutMs?: number;
}

export interface ListOptions {
  /** The prompt with exactly this name. */
  name?: string;
  /** Prompts with a version carrying this label. */
  label?: string;
  tag?: string;
  /** The page, from 1. */
  page?: number;
  /** Prompts per page. */
  limit?: number;
  fromUpdatedAt?: Date | string;
  toUpdatedAt?: Date | string;
}

export interface CreatePromptOptions {
  /** Defaults to the body's shape: a string is text, an array is chat. */
  type?: "text" | "chat";
  config?: Readonly<Record<string, unknown>>;
  /** Labels to move onto the new version, such as `staging`. */
  labels?: readonly string[];
  tags?: readonly string[];
  commitMessage?: string;
}

/** 0 to 4 retries; NaN or Infinity is refused before it gets here, so attempts always end. */
const bounded = (retries: number) => Math.max(0, Math.min(Math.trunc(retries), MAX_RETRIES_CAP));

function checkCount(value: number | undefined, what: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new TypeError(`${what} must be a finite number of at least 0`);
  }
}

function checkFallback(fallback: unknown): void {
  if (fallback === undefined) return;
  if (typeof fallback === "string") return;
  if (!Array.isArray(fallback)) {
    throw new TypeError("fallback must be a string (text) or an array of messages (chat)");
  }
  checkChat(fallback as ChatItem[]);
}

/** Trims the way the server does, so cache keys match the stored name. */
export function checkName(name: string): string {
  if (typeof name !== "string") throw new TypeError("name must be a string");
  const trimmed = trimSpace(name);
  if (trimmed === "") throw new TypeError("name must not be blank");
  if (trimmed.includes("|")) throw new TypeError("name must not contain |");
  return trimmed;
}

function checkVersion(version: number): void {
  if (!Number.isInteger(version) || version < 1) throw new TypeError("version must be an integer of at least 1");
}

function checkLabel(label: string): string {
  const trimmed = trimSpace(label);
  if (trimmed === "") throw new TypeError("label must not be blank");
  return trimmed;
}

function checkChat(body: readonly ChatItem[]): void {
  for (const item of body) {
    const value = item as unknown as Record<string, unknown>;
    const ok =
      value.type === "placeholder"
        ? typeof value.name === "string" && value.name !== ""
        : typeof value.role === "string" && typeof value.content === "string";
    if (!ok) throw new TypeError("each chat item is a {role, content} message or a {type: 'placeholder', name}");
  }
}

/**
 * Fetches, caches, and writes the managed prompts of one Tessary project over `/v1/prompts`. Reads use a project
 * ingest key; writes need an admin key. Share one per project.
 *
 * ```ts
 * const prompt = await prompts.get("refund-triage", { fallback: "You handle refunds for {{store}}." });
 * ```
 */
export class PromptClient {
  private readonly transport: Transport;
  // ECMAScript private: invisible to console.log, util.inspect and error reporters that serialise objects.
  readonly #apiKey: string;
  readonly #adminToken: string | undefined;
  private readonly env: Env;
  private readonly cacheTtlMs: number;
  private readonly cache: PromptCache;

  constructor(options: PromptClientOptions = {}) {
    this.env = options.env ?? processEnv();
    const host = origin(options.endpoint ?? fromEnv(this.env, "TESSARY_ENDPOINT"));
    const key = bearerToken(options.apiKey ?? fromEnv(this.env, "TESSARY_TOKEN"), "api key");
    if (key === undefined) throw new TypeError("No Tessary key: pass apiKey or set TESSARY_TOKEN");
    const timeoutMs = options.timeoutMs ?? 5_000;
    const cacheTtlMs = options.cacheTtlMs ?? 60_000;
    if (!(timeoutMs > 0) || !Number.isFinite(timeoutMs)) throw new TypeError("timeoutMs must be a positive number");
    if (!(cacheTtlMs >= 0)) throw new TypeError("cacheTtlMs must not be negative");
    checkCount(options.maxRetries, "maxRetries");
    checkCount(options.retryBackoffMs, "retryBackoffMs");
    const fetchImpl = options.fetch ?? ((input: string, init: RequestInit) => globalThis.fetch(input, init));
    const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    this.transport = new Transport(
      host,
      fetchImpl,
      timeoutMs,
      bounded(options.maxRetries ?? 2),
      options.retryBackoffMs ?? 500,
      sleep,
    );
    this.#apiKey = key;
    this.#adminToken = bearerToken(options.adminToken, "admin token");
    this.cacheTtlMs = cacheTtlMs;
    const schedule =
      options.schedule ??
      ((job: () => Promise<void>) => {
        void job().catch(() => undefined);
      });
    this.cache = new PromptCache(options.now ?? (() => performance.now()), schedule);
  }

  /**
   * The version by number, by label, or the `production` label when neither is given. A stale cached prompt is
   * returned at once and refreshed in the background. When the fetch fails and nothing is cached, `fallback` is
   * returned instead of an error.
   */
  async get(name: string, options: GetOptions = {}): Promise<Prompt> {
    const checked = checkName(name);
    const { version } = options;
    const label = options.label === undefined ? undefined : checkLabel(options.label);
    if (version !== undefined) checkVersion(version);
    if (version !== undefined && label !== undefined) throw new TypeError("Give a version or a label, not both");
    if (options.cacheTtlMs !== undefined && !(options.cacheTtlMs >= 0)) {
      throw new TypeError("cacheTtlMs must not be negative");
    }
    if (
      options.fetchTimeoutMs !== undefined &&
      !(Number.isFinite(options.fetchTimeoutMs) && options.fetchTimeoutMs > 0)
    ) {
      throw new TypeError("fetchTimeoutMs must be a positive, finite number");
    }
    checkCount(options.maxRetries, "maxRetries");
    // Checked now, not when the server is down, which is the one time the fallback is used.
    checkFallback(options.fallback);
    const retries = options.maxRetries === undefined ? undefined : bounded(options.maxRetries);
    const query: Record<string, string> = { name: checked };
    if (version !== undefined) query.version = String(version);
    if (label !== undefined) query.label = label;
    const key = PromptCache.key(checked, version, label);
    const ref: Ref = { name: checked, version, label };
    const fetchPrompt = (maxRetries: number | undefined) => async () =>
      promptFrom(
        await this.transport.request("GET", "/v1/prompts/fetch", this.#apiKey, ref, {
          query,
          maxRetries,
          timeoutMs: options.fetchTimeoutMs,
        }),
      );
    // Callers on the client's values share one cold load; a caller with its own shares only with its peers.
    const share =
      retries === undefined && options.fetchTimeoutMs === undefined
        ? undefined
        : `${retries}:${options.fetchTimeoutMs}`;
    try {
      return await this.cache.get(
        key,
        options.cacheTtlMs ?? this.cacheTtlMs,
        fetchPrompt(retries),
        fetchPrompt(0),
        share,
      );
    } catch (error) {
      if (error instanceof PromptNotFoundError) this.cache.evict(key);
      if (options.fallback === undefined || !(error instanceof PromptError)) throw error;
      return typeof options.fallback === "string"
        ? TextPrompt.fallback(checked, options.fallback)
        : ChatPrompt.fallback(checked, options.fallback);
    }
  }

  /**
   * `get()` for a prompt you expect to be text.
   *
   * @throws TypeError when the prompt is a chat prompt
   */
  async getText(name: string, options: GetOptions = {}): Promise<TextPrompt> {
    const prompt = await this.get(name, options);
    if (prompt instanceof TextPrompt) return prompt;
    throw new TypeError(`Prompt '${name}' is a chat prompt, not text`);
  }

  /**
   * `get()` for a prompt you expect to be chat.
   *
   * @throws TypeError when the prompt is a text prompt
   */
  async getChat(name: string, options: GetOptions = {}): Promise<ChatPrompt> {
    const prompt = await this.get(name, options);
    if (prompt instanceof ChatPrompt) return prompt;
    throw new TypeError(`Prompt '${name}' is a text prompt, not chat`);
  }

  /** One page of the project's prompts, ordered by name. Never cached. */
  async list(options: ListOptions = {}): Promise<PromptPage> {
    const query: Record<string, string> = {};
    if (options.name !== undefined) query.name = options.name;
    if (options.label !== undefined) query.label = options.label;
    if (options.tag !== undefined) query.tag = options.tag;
    if (options.page !== undefined) {
      if (!Number.isInteger(options.page) || options.page < 1) throw new TypeError("page starts at 1");
      query.page = String(options.page);
    }
    if (options.limit !== undefined) {
      if (!Number.isInteger(options.limit) || options.limit < 1) throw new TypeError("limit must be at least 1");
      query.limit = String(options.limit);
    }
    const instant = (value: Date | string) => (value instanceof Date ? value.toISOString() : value);
    if (options.fromUpdatedAt !== undefined) query.fromUpdatedAt = instant(options.fromUpdatedAt);
    if (options.toUpdatedAt !== undefined) query.toUpdatedAt = instant(options.toUpdatedAt);
    const ref: Ref = { name: options.name ?? "", label: options.label };
    return pageFrom(await this.transport.request("GET", "/v1/prompts", this.#apiKey, ref, { query }));
  }

  /** Creates a prompt, or a new version of an existing one. Needs an admin key. */
  async create(name: string, body: string | readonly ChatItem[], options: CreatePromptOptions = {}): Promise<Prompt> {
    const checked = checkName(name);
    const type = options.type ?? (typeof body === "string" ? "text" : "chat");
    if (type === "text" ? typeof body !== "string" : !Array.isArray(body)) {
      throw new TypeError("a text prompt is a string and a chat prompt is an array of messages");
    }
    if (type === "chat") checkChat(body as readonly ChatItem[]);
    const payload: Record<string, unknown> = {
      name: checked,
      type,
      body: type === "text" ? body : chatToWire(body as readonly ChatItem[]),
    };
    if (options.config !== undefined) payload.config = options.config;
    if (options.labels !== undefined) payload.labels = options.labels;
    if (options.tags !== undefined) payload.tags = options.tags;
    if (options.commitMessage !== undefined) payload.commit_message = options.commitMessage;
    return promptFrom(await this.write("POST", "/v1/prompts", { name: checked }, { body: payload }));
  }

  /**
   * Moves each of `newLabels` onto the version, off any other version, then takes each of `removeLabels` off it. Needs
   * an admin key.
   */
  async updateLabels(
    name: string,
    version: number,
    labels: { newLabels?: readonly string[]; removeLabels?: readonly string[] },
  ): Promise<Prompt> {
    const checked = checkName(name);
    checkVersion(version);
    const body: Record<string, unknown> = { name: checked, version };
    if (labels.newLabels !== undefined) body.new_labels = labels.newLabels;
    if (labels.removeLabels !== undefined) body.remove_labels = labels.removeLabels;
    return promptFrom(await this.write("PATCH", "/v1/prompts/labels", { name: checked, version }, { body }));
  }

  /**
   * Deletes one version by number, the version a label points at, or with neither the whole prompt. Deleting the last
   * version deletes the prompt. Needs an admin key; never retried.
   */
  async delete(name: string, options: { version?: number; label?: string } = {}): Promise<boolean> {
    const checked = checkName(name);
    const label = options.label === undefined ? undefined : checkLabel(options.label);
    if (options.version !== undefined) checkVersion(options.version);
    if (options.version !== undefined && label !== undefined) {
      throw new TypeError("Give a version or a label, not both");
    }
    const query: Record<string, string> = { name: checked };
    if (options.version !== undefined) query.version = String(options.version);
    if (label !== undefined) query.label = label;
    const data = await this.write(
      "DELETE",
      "/v1/prompts",
      { name: checked, version: options.version, label },
      { query },
    );
    return data.deleted === true;
  }

  /** Drops every cached prompt, so the next read of each one goes to the server. */
  clearCache(): void {
    this.cache.clear();
  }

  private async write(
    method: string,
    path: string,
    ref: Ref,
    options: { body?: unknown; query?: Record<string, string> },
  ): Promise<Record<string, unknown>> {
    // Read at each write, so a key set after the client was built is still used.
    const token = this.#adminToken ?? bearerToken(fromEnv(this.env, "TESSARY_ADMIN_TOKEN"), "admin token");
    if (token === undefined) {
      throw new TypeError(
        "Prompt writes need an admin key: pass adminToken or set TESSARY_ADMIN_TOKEN; the ingest key only reads prompts",
      );
    }
    try {
      return await this.transport.request(method, path, token, ref, options);
    } finally {
      // Also when the answer is lost: the write may have committed, so nothing read before it is served after.
      this.cache.evictName(ref.name);
    }
  }
}
