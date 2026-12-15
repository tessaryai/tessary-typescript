// SPDX-License-Identifier: Apache-2.0
import { VERSION } from "../version.js";
import { PromptApiError, type PromptError, PromptNotFoundError, PromptTransportError } from "./errors.js";

export const RETRY_AFTER_CAP_MS = 30_000;
const JITTER_MS = 250;

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;
export type Sleep = (ms: number) => Promise<void>;

/** The prompt a request is about, for PromptNotFoundError. */
export interface Ref {
  name: string;
  version?: number | undefined;
  label?: string | undefined;
}

export interface RequestOptions {
  query?: Readonly<Record<string, string>> | undefined;
  body?: unknown;
  maxRetries?: number | undefined;
  timeoutMs?: number | undefined;
}

/** The HTTP leg: fetch, bounded retries, a deadline that covers the body, and no redirect ever followed. */
export class Transport {
  constructor(
    private readonly origin: string,
    private readonly fetchImpl: Fetch,
    private readonly timeoutMs: number,
    private readonly maxRetries: number,
    private readonly backoffMs: number,
    private readonly sleep: Sleep,
    private readonly random: () => number = Math.random,
  ) {}

  /** Sends one call with retries and returns the envelope's `data` object. */
  async request(
    method: string,
    path: string,
    token: string,
    ref: Ref,
    options: RequestOptions = {},
  ): Promise<Record<string, unknown>> {
    const query =
      options.query && Object.keys(options.query).length > 0 ? `?${new URLSearchParams(options.query)}` : "";
    const url = this.origin + path + query.replaceAll("+", "%20");
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
      "User-Agent": `tessary-typescript/${VERSION}`,
    };
    let body: string | undefined;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["Content-Type"] = "application/json";
    }
    const isRead = method === "GET";
    const attempts = 1 + (options.maxRetries ?? this.maxRetries);
    const timeoutMs = options.timeoutMs ?? this.timeoutMs;
    for (let attempt = 1; ; attempt++) {
      let error: PromptError;
      let retryable: boolean;
      let wait: number;
      // The signal covers the whole exchange, body read included.
      const signal = AbortSignal.timeout(timeoutMs);
      try {
        const init: RequestInit = { method, headers, redirect: "manual", signal };
        if (body !== undefined) init.body = body;
        const response = await this.fetchImpl(url, init);
        const text = await response.text();
        const status = response.status;
        if (status >= 200 && status < 300) {
          return data(text);
        }
        if (status === 404) {
          throw new PromptNotFoundError(errorParts(status, text, "not found")[1], ref);
        }
        if (status < 400 || status >= 600) {
          throw new PromptTransportError(`Unexpected HTTP ${status}; redirects are not followed`);
        }
        const [code, message] = errorParts(status, text, `HTTP ${status}`);
        error = new PromptApiError(status, code, message);
        retryable = status === 429 || (status >= 500 && isRead);
        wait = this.waitFor(response.headers.get("Retry-After"));
      } catch (failure) {
        if (failure instanceof PromptNotFoundError || failure instanceof PromptTransportError) {
          throw failure;
        }
        const kind = failure instanceof Error ? failure.name : typeof failure;
        error = new PromptTransportError(`${method} ${path} failed: ${kind}`, { cause: failure });
        retryable = isRead;
        wait = this.waitFor(null);
      }
      if (!retryable || attempt >= attempts) {
        throw error;
      }
      await this.sleep(wait);
    }
  }

  private waitFor(retryAfter: string | null): number {
    if (retryAfter !== null && /^\d+$/.test(retryAfter)) {
      return Math.min(Number(retryAfter) * 1000, RETRY_AFTER_CAP_MS);
    }
    return this.backoffMs + Math.floor(this.random() * JITTER_MS);
  }
}

/** Code and message from either error shape: the envelope's `meta.error`, or a filter's `error`. */
export function errorParts(status: number, raw: string, reason: string): [string, string] {
  try {
    const doc = JSON.parse(raw) as { meta?: { error?: unknown }; error?: unknown };
    const error = (doc?.meta?.error ?? doc?.error) as { code?: unknown; message?: unknown } | undefined;
    if (error && error.code != null && error.message != null) {
      return [String(error.code), String(error.message)];
    }
  } catch {
    // not JSON
  }
  return [`http_${status}`, reason];
}

function data(raw: string): Record<string, unknown> {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch (cause) {
    throw new PromptTransportError("The server answered 2xx with an unreadable body", { cause });
  }
  const value = (doc as { data?: unknown } | null)?.data;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PromptTransportError("The server answered 2xx with an unreadable body");
  }
  return value as Record<string, unknown>;
}
