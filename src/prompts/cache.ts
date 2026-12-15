// SPDX-License-Identifier: Apache-2.0
import { PromptNotFoundError } from "./errors.js";
import type { Prompt } from "./prompt.js";

export const REFRESH_BACK_OFF_MS = 5_000;

interface Entry {
  prompt: Prompt;
  storedAt: number;
}

interface Stamp {
  epoch: number;
  generation: number;
}

const same = (a: Stamp, b: Stamp) => a.epoch === b.epoch && a.generation === b.generation;

/**
 * In-process prompt cache. A fresh entry is served; a stale entry is served at once and refreshed in the background, one
 * refresh per key; concurrent misses on one key share one load when they ask for the same per-call retries and
 * timeout. A write bumps its name's generation and a clear bumps the cache's epoch, so a load or refresh that started
 * before either stores nothing. A failed refresh keeps the stale entry and backs off for a few seconds.
 */
export class PromptCache {
  private readonly entries = new Map<string, Entry>();
  private readonly loading = new Map<string, Promise<Prompt>>();
  // key -> token of the refresh in flight, so an old refresh never unmarks a newer one
  private readonly refreshing = new Map<string, object>();
  private readonly generations = new Map<string, number>();
  private epoch = 0;

  constructor(
    private readonly now: () => number,
    private readonly schedule: (job: () => Promise<void>) => void,
  ) {}

  /** Names cannot hold `|`, so a key's name is everything before the first one. */
  static key(name: string, version?: number, label?: string): string {
    return version !== undefined ? `${name}|version:${version}` : `${name}|label:${label ?? "production"}`;
  }

  private static nameOf(key: string): string {
    return key.slice(0, key.indexOf("|"));
  }

  private stamp(key: string): Stamp {
    return { epoch: this.epoch, generation: this.generations.get(PromptCache.nameOf(key)) ?? 0 };
  }

  /**
   * `reload` refreshes a stale entry in the background without retrying. `share` names the caller's per-call retries
   * and timeout: a cold miss joins only a load started with the same ones.
   */
  get(
    key: string,
    ttlMs: number,
    load: () => Promise<Prompt>,
    reload: () => Promise<Prompt>,
    share?: string,
  ): Promise<Prompt> {
    if (ttlMs === 0) {
      return load();
    }
    const stamp = this.stamp(key);
    const entry = this.entries.get(key);
    if (entry !== undefined) {
      if (this.now() - entry.storedAt >= ttlMs && !this.refreshing.has(key)) {
        const token = {};
        this.refreshing.set(key, token);
        this.schedule(() => this.refresh(key, reload, stamp, token, ttlMs));
      }
      return Promise.resolve(entry.prompt);
    }
    // The suffix keeps the name prefix, so evictName still drops the load.
    const loadKey = share === undefined ? key : `${key}|${share}`;
    const inFlight = this.loading.get(loadKey);
    if (inFlight !== undefined) {
      return inFlight;
    }
    const promise = load().then(
      (prompt) => {
        if (same(this.stamp(key), stamp)) {
          this.entries.set(key, { prompt, storedAt: this.now() });
        }
        if (this.loading.get(loadKey) === promise) this.loading.delete(loadKey);
        return prompt;
      },
      (error: unknown) => {
        if (this.loading.get(loadKey) === promise) this.loading.delete(loadKey);
        throw error;
      },
    );
    this.loading.set(loadKey, promise);
    return promise;
  }

  private async refresh(
    key: string,
    reload: () => Promise<Prompt>,
    stamp: Stamp,
    token: object,
    ttlMs: number,
  ): Promise<void> {
    try {
      const prompt = await reload();
      if (same(this.stamp(key), stamp)) {
        this.entries.set(key, { prompt, storedAt: this.now() });
      }
    } catch (error) {
      if (error instanceof PromptNotFoundError) {
        this.evict(key);
      } else {
        // Served as fresh for a short back-off, so a failing server sees one refresh per key every few seconds.
        const entry = this.entries.get(key);
        if (entry !== undefined && same(this.stamp(key), stamp)) {
          this.entries.set(key, {
            prompt: entry.prompt,
            storedAt: this.now() - ttlMs + Math.min(ttlMs, REFRESH_BACK_OFF_MS),
          });
        }
      }
    } finally {
      if (this.refreshing.get(key) === token) this.refreshing.delete(key);
    }
  }

  /** Drops one key after a 404; the name's other selectors keep storing their results. */
  evict(key: string): void {
    this.entries.delete(key);
  }

  /** Drops every entry, load and refresh mark for `name`, so nothing read before a write is served after it. */
  evictName(name: string): void {
    const prefix = `${name}|`;
    this.generations.set(name, (this.generations.get(name) ?? 0) + 1);
    for (const table of [this.entries, this.loading, this.refreshing] as Map<string, unknown>[]) {
      for (const key of [...table.keys()]) {
        if (key.startsWith(prefix)) table.delete(key);
      }
    }
  }

  /** Drops everything, and stops every load and refresh in flight from storing its value. */
  clear(): void {
    this.epoch++;
    this.entries.clear();
    this.loading.clear();
    this.refreshing.clear();
  }

  get size(): number {
    return this.entries.size;
  }
}
