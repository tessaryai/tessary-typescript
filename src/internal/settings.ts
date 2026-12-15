// SPDX-License-Identifier: Apache-2.0
/** Configuration fallbacks, token hygiene and origin parsing. Not part of the public API. */

export const TRACES_PATH = "/v1/traces";

export type Env = Readonly<Record<string, string | undefined>>;

/** The environment the SDK reads when an option is left out; empty outside Node-like runtimes. */
export function processEnv(): Env {
  const proc = (globalThis as { process?: { env?: Env } }).process;
  return proc?.env ?? {};
}

export function fromEnv(env: Env, name: string): string | undefined {
  const value = env[name];
  return value === undefined || value.trim() === "" ? undefined : value;
}

const WHITESPACE_OR_CONTROL = /[\s\p{Cc}\p{Z}]/u;

/**
 * A key read from a file or a secret store often ends in a newline. Surrounding whitespace is dropped; whitespace or a
 * control character inside the key is refused here, since the HTTP layer would refuse it later with an error that
 * names neither the key nor the fix.
 */
export function bearerToken(value: string | undefined, what: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = trimSpace(value);
  if (WHITESPACE_OR_CONTROL.test(trimmed)) {
    throw new TypeError(`The Tessary ${what} contains whitespace or a control character; check how it was copied`);
  }
  return trimmed === "" ? undefined : trimmed;
}

/** Trims whitespace and space characters, a non-breaking space included, the way the server does. */
export function trimSpace(value: string): string {
  return value.replace(/^[\s\p{Z}]+|[\s\p{Z}]+$/gu, "");
}

/** The instance origin: no trailing slash, and a pasted `/v1/traces` taken off. */
export function origin(endpoint: string | undefined): string {
  if (endpoint === undefined || endpoint.trim() === "") {
    throw new TypeError("No Tessary endpoint: pass endpoint or set TESSARY_ENDPOINT");
  }
  let value = endpoint.trim().replace(/\/+$/, "");
  if (value.endsWith(TRACES_PATH)) {
    value = value.slice(0, -TRACES_PATH.length);
  }
  if (!/^https?:\/\//.test(value)) {
    throw new TypeError("The Tessary endpoint must start with https:// or http://");
  }
  return value;
}
