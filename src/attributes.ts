// SPDX-License-Identifier: Apache-2.0
/**
 * The span attributes the SDK writes. Session, user and conversation use the OpenTelemetry semantic-convention names;
 * the call site and the prompt link have no convention, so Tessary defines them under `tessary.*`.
 */
export const SESSION_ID = "session.id";
export const USER_ID = "user.id";
export const CONVERSATION_ID = "gen_ai.conversation.id";
export const CALL_SITE_ID = "tessary.call_site.id";
export const PROMPT_NAME = "tessary.prompt.name";
export const PROMPT_VERSION = "tessary.prompt.version";
