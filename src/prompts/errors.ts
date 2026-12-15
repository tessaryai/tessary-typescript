// SPDX-License-Identifier: Apache-2.0

/** Base class of every prompt failure: catch this to handle them all. */
export class PromptError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PromptError";
  }
}

/** The server answered 404: no prompt with that name, version, or label. */
export class PromptNotFoundError extends PromptError {
  readonly promptName: string;
  readonly version: number | undefined;
  readonly label: string | undefined;

  constructor(message: string, ref: { name: string; version?: number | undefined; label?: string | undefined }) {
    super(message);
    this.name = "PromptNotFoundError";
    this.promptName = ref.name;
    this.version = ref.version;
    this.label = ref.label;
  }
}

/** The server refused the request: any non-2xx answer other than 404 and a redirect. */
export class PromptApiError extends PromptError {
  readonly status: number;
  readonly code: string;
  readonly serverMessage: string;

  constructor(status: number, code: string, serverMessage: string) {
    super(`${status} ${code}: ${serverMessage}`);
    this.name = "PromptApiError";
    this.status = status;
    this.code = code;
    this.serverMessage = serverMessage;
  }
}

/** No usable answer: a timeout, a connection failure, a redirect, or an unreadable body. */
export class PromptTransportError extends PromptError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "PromptTransportError";
  }
}
