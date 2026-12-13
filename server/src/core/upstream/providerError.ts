// Adapted from @deepseek-ai/dsh-llm@0.2.2-rc.5 src/error.ts (context-window and
// oversized-request detectors), MIT, Copyright (c) 2026 DeepSeek. Modified for
// Hydrogen (status mapping, Google error envelopes, replay rejection). See THIRD_PARTY_NOTICES.md.
import type { StreamEvent } from "../ir/stream";
import type { Message } from "../ir/content";

export interface ProviderFailure {
  /** The provider's own text: classification input. Reflected only through
   * {@link PrivateValues.reflect}. */
  message: string;
  status: number;
  retryable: boolean;
  /** The provider rejected replayed thinking, signatures or item ids (ARCH §7).
   * Informational for the operator: it never triggers a retry. */
  replayRejected?: boolean;
}

/** Reflection of upstream text (ARCH §6.6, §7). */
export const UPSTREAM_TEXT_REDACTION = Object.freeze({
  MIN_TOKEN_CHARS: 20,
  /** A run this long is masked even without digits: longer than natural-language
   * words, so a letters-only provider-invented value is caught too. */
  MIN_UNMIXED_TOKEN_CHARS: 32,
  TOKEN_CHARS: "A-Za-z0-9+/=",
  LETTER: /[A-Za-z]/,
  DIGIT: /[0-9]/,
  REPLACEMENT: "[redacted]",
  /** Discriminator keys of replay records: protocol vocabulary, not private values. */
  VOCABULARY_KEYS: Object.freeze(new Set(["kind", "itemKind", "type", "group", "index", "format"])) as ReadonlySet<string>,
});

const OPAQUE_TOKEN = new RegExp(`[${UPSTREAM_TEXT_REDACTION.TOKEN_CHARS}]{${UPSTREAM_TEXT_REDACTION.MIN_TOKEN_CHARS},}`, "g");

/** Defense in depth only: an opaque-looking token -- a run of base64 characters
 * long enough to be a signature, encrypted content, key or id and mixing
 * letters with digits, or longer than any natural-language word -- is masked.
 * It is not the boundary: it cannot recognize every private value a provider
 * may invent (a short letters-only one passes), so the values Hydrogen holds
 * are removed by exact value first ({@link PrivateValues}). */
export function sanitizeUpstreamText(text: string): string {
  const r = UPSTREAM_TEXT_REDACTION;
  return text.replace(OPAQUE_TOKEN, token =>
    token.length >= r.MIN_UNMIXED_TOKEN_CHARS || r.LETTER.test(token) && r.DIGIT.test(token) ? r.REPLACEMENT : token);
}

/**
 * The exact private values one upstream attempt holds: the replay bytes and
 * native ids it sent or received, the upstream response id, and its
 * credentials (ARCH §6.6). Upstream text is reflected to clients, logs and
 * progress only through {@link reflect}: these values removed by exact value,
 * whatever their alphabet, never by guessing which tokens look opaque.
 */
export class PrivateValues {
  private readonly values = new Set<string>();

  /** Every string leaf of a private field (replay record, id, credential). */
  add(value: unknown, key?: string): void {
    if (typeof value === "string") { if (value && !(key && UPSTREAM_TEXT_REDACTION.VOCABULARY_KEYS.has(key))) this.values.add(value); }
    else if (Array.isArray(value)) for (const item of value) this.add(item);
    else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) this.add(v, k);
  }

  /** The replay data and native call ids an attempt's history carries. */
  addMessages(messages: readonly Message[]): void {
    for (const message of messages) for (const part of message.content) {
      if ("binding" in part && part.binding) { this.add(part.binding.replay); this.add(part.binding.call?.nativeId); }
      if (part.type === "reasoning") { this.add(part.signature); this.add(part.itemId); }
    }
  }

  /** The private fields of one upstream stream event. */
  addEvent(ev: StreamEvent): void {
    if ("replay" in ev) this.add(ev.replay);
    if (ev.type === "start" || ev.type === "tool_start") this.add(ev.id);
    else if (ev.type === "reasoning_start" || ev.type === "reasoning_stop") { this.add(ev.id); this.add(ev.signature); }
  }

  /** `text` without any known private value. */
  redact(text: string): string {
    let out = text;
    for (const value of [...this.values].sort((a, b) => b.length - a.length)) out = out.split(value).join(UPSTREAM_TEXT_REDACTION.REPLACEMENT);
    return out;
  }

  /** A JSON value with every known private value removed from its strings. */
  redactJson(value: unknown): unknown {
    if (typeof value === "string") return this.redact(value);
    if (Array.isArray(value)) return value.map(item => this.redactJson(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, this.redactJson(v)]));
    return value;
  }

  /** Upstream text as Hydrogen may reflect it (client, log, progress). */
  reflect(text: string): string {
    return sanitizeUpstreamText(this.redact(text));
  }
}

/** Upstream events with every in-stream provider failure behind the same
 * boundary as a buffered one: the classification (status, retry, replay
 * rejection) was made from the provider's text; the client-facing `error` and
 * the retained `failure.message` are its reflection. */
export async function* withPublicFailures(events: AsyncIterable<StreamEvent>, values: PrivateValues): AsyncGenerator<StreamEvent> {
  for await (const ev of events) {
    values.addEvent(ev);
    if (ev.type !== "finish" || !ev.failure) { yield ev; continue; }
    const message = values.reflect(ev.failure.message);
    yield { ...ev, error: message, failure: { ...ev.failure, message } };
  }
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