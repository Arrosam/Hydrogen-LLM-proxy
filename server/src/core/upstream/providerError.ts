// Adapted from @deepseek-ai/dsh-llm@0.2.2-rc.5 src/error.ts (context-window and
// oversized-request detectors), MIT, Copyright (c) 2026 DeepSeek. Modified for
// Hydrogen (status mapping, Google error envelopes, replay rejection). See THIRD_PARTY_NOTICES.md.
import type { StreamEvent } from "../ir/stream";

export interface ProviderFailure {
  message: string;
  status: number;
  retryable: boolean;
  /** The provider rejected replayed thinking, signatures or item ids (ARCH §7).
   * Informational for the operator: it never triggers a retry. */
  replayRejected?: boolean;
}

/** Google API status names and their HTTP statuses (Gemini API troubleshooting,
 * google.rpc.Code), for envelopes that carry a name but no numeric code. */
const GOOGLE_STATUS: Readonly<Record<string, number>> = Object.freeze({
  INVALID_ARGUMENT: 400, FAILED_PRECONDITION: 400, OUT_OF_RANGE: 400, UNAUTHENTICATED: 401,
  PERMISSION_DENIED: 403, NOT_FOUND: 404, RESOURCE_EXHAUSTED: 429, INTERNAL: 500,
  UNAVAILABLE: 503, DEADLINE_EXCEEDED: 504,
});

/** HTTP error statuses a provider can report in its envelope. */
const ERROR_STATUS = Object.freeze({ MIN: 400, MAX: 599 });

/** The first field that holds an HTTP error status: a numeric status (Google
 * puts it in `code`) or a Google status name. */
function suppliedStatus(error: Record<string, unknown>): number | undefined {
  for (const value of [error.status, error.status_code, error.code]) {
    const status = typeof value === "string" && Object.hasOwn(GOOGLE_STATUS, value) ? GOOGLE_STATUS[value] : Number(value);
    if (Number.isInteger(status) && status! >= ERROR_STATUS.MIN && status! <= ERROR_STATUS.MAX) return status;
  }
  return undefined;
}

/** Context-window and oversized-request conditions. The pattern set follows the
 * wordings DSH recognizes in `llm/src/error.ts:54-88`, because providers put the
 * decisive fact in the message when the structured fields are generic
 * (`type:"error"`); DSH classifies the same cases into canonical codes instead of
 * letting them surface as retryable server errors. */
const CONTEXT_WINDOW = new RegExp(
  String.raw`(?:^|[^a-z0-9])context[\s_-](?:length|window)[\s_-](?:exceed(?:ed|s)?|overflow(?:ed)?|limit[\s_-]exceeded)(?:$|[^a-z0-9])`
  + String.raw`|\b(?:maximum|max)(?:\s+(?:allowed|supported))?\s+context\s+(?:length|window)\b`
  + String.raw`|\b(?:request|prompt|input|messages?)\s+(?:is\s+|are\s+)?too\s+(?:large|long)\s+for\s+(?:(?:this|the)\s+)?(?:model(?:'s)?\s+)?context(?:\s+window)?\b`
  + String.raw`|\b(?:input|prompt|request)\s+(?:is\s+)?too\s+(?:long|large)\s+for\s+(?:this|the)\s+model\b`
  + String.raw`|\bprompt\s+is\s+too\s+long\b`,
  "i",
);
const REQUEST_TOO_LARGE = /\b413\b|payload too large|request (?:body|entity|too) too large|request_too_large|request too large|maximum request size|request size exceeds/;

function fieldText(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

/** Normalize provider error envelopes without treating deterministic rejection
 * as an opaque, retryable 502. Never include the whole upstream payload. */
export function providerFailure(value: unknown): ProviderFailure {
  const outer = value && typeof value === "object" ? value as Record<string, unknown> : {};
  // Callers normally pass the inner error object, but a whole provider envelope
  // is accepted too: an `{error:{...}}` wrapper must not turn a classified
  // rejection into an anonymous 502.
  const error = outer.error && typeof outer.error === "object" && !Array.isArray(outer.error)
    ? outer.error as Record<string, unknown> : outer;
  const message = typeof error.message === "string" && error.message ? error.message.slice(0, 2000)
    : typeof value === "string" && value ? value.slice(0, 2000) : "Upstream reported an in-stream error";
  // A specific `code` is more precise than a generic `type` ("error",
  // "invalid_request_error"), so both are searched. The message decides only
  // context-window / oversized-request cases: providers put those facts in the
  // message alone, while a bare message like "provider unavailable" must stay
  // the unclassified 502 the envelope-less path has always produced.
  const taxonomy = `${fieldText(error.code)} ${fieldText(error.type)}`.toLowerCase();
  const withMessage = `${taxonomy} ${message}`.toLowerCase();
  const status = suppliedStatus(error)
    ?? (CONTEXT_WINDOW.test(withMessage) ? 400
    : REQUEST_TOO_LARGE.test(withMessage) ? 413
    : /rate_limit|too_many_requests/.test(taxonomy) ? 429
    : /overload|unavailable|server_error|internal_error/.test(taxonomy) ? 503
    : /authentication|invalid_api_key/.test(taxonomy) ? 401
    : /permission|forbidden/.test(taxonomy) ? 403
    : /invalid_request|invalid_argument|bad_request|validation|not_found|billing|insufficient_quota/.test(taxonomy) ? 400 : 502);
  return { message, status, retryable: status === 429 || status >= 500 && status !== 502 };
}

/** The failure with the protocol's replay-rejection verdict (ARCH §7). */
export function withReplayRejection(failure: ProviderFailure, isReplayRejection: (status: number, message: string) => boolean): ProviderFailure {
  return isReplayRejection(failure.status, failure.message) ? { ...failure, replayRejected: true } : failure;
}

export function providerErrorEvent(value: unknown, usage?: Extract<StreamEvent, { type: "finish" }>["usage"]): Extract<StreamEvent, { type: "finish" }> {
  const failure = providerFailure(value);
  return { type: "finish", stopReason: null, error: failure.message, failure, usage, incomplete: true };
}