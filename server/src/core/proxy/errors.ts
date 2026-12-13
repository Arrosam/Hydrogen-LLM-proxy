import type { Family } from "../format/family";
import { STREAM_FRAMING, type StreamFraming } from "../format/registry";
import type { AttemptFailure } from "../../execution/steps";

/** Google client error envelopes and stream frames (ARCH §5.4, §7). */
export const GOOGLE_CLIENT_ERRORS = Object.freeze({
  FAMILY: "google_generative_ai" as Family,
  /** HTTP status -> google.rpc status name of the client envelope. */
  STATUS_NAMES: Object.freeze({
    400: "INVALID_ARGUMENT", 401: "UNAUTHENTICATED", 403: "PERMISSION_DENIED", 404: "NOT_FOUND", 409: "ABORTED",
    429: "RESOURCE_EXHAUSTED", 499: "CANCELLED", 500: "INTERNAL", 501: "UNIMPLEMENTED", 503: "UNAVAILABLE", 504: "DEADLINE_EXCEEDED",
  }) as Readonly<Record<number, string>>,
  /** Unlisted statuses: a client error is an invalid argument, a server error internal. */
  CLIENT_FALLBACK: "INVALID_ARGUMENT",
  SERVER_FALLBACK: "INTERNAL",
  SERVER_ERROR_MIN: 500,
  /** JSON-array stream syntax: the error is the final element, then the close. */
  ARRAY_OPEN: "[",
  ARRAY_SEPARATOR: ",\n",
  ARRAY_CLOSE: "]",
  /** JSON-array keep-alive: whitespace between elements, skipped by every parser. */
  ARRAY_PING: "\n",
});

/** The google.rpc status name of an HTTP status. */
function googleStatusName(status: number): string {
  const g = GOOGLE_CLIENT_ERRORS;
  return g.STATUS_NAMES[status] ?? (status >= g.SERVER_ERROR_MIN ? g.SERVER_FALLBACK : g.CLIENT_FALLBACK);
}

/** HTTP status a failed run maps to: the upstream's 4xx/5xx, else 502. */
export function failureStatus(f: AttemptFailure): number {
  return f.status >= 400 ? f.status : 502;
}

/** The public message of a failed run: Hydrogen's own text or, for an upstream
 * failure, its classification (ARCH §7). Never the upstream body. */
export function failureMessage(f: AttemptFailure): string {
  return f.message;
}

/** The operator log text of a failed run: the public message plus the redacted
 * upstream detail when there is one. */
export function failureLogMessage(f: Pick<AttemptFailure, "message" | "detail">): string {
  return f.detail ? `${f.message} (upstream: ${sanitizeUpstreamText(f.detail)})` : f.message;
}

/** Defense in depth for operator-visible upstream text (logs, attempt paths):
 * an opaque-looking token -- a run of base64 characters long enough to be a
 * signature, encrypted content, key or id and mixing letters with digits -- is
 * masked. This is NOT the public boundary: clients never receive upstream text
 * (core/upstream/providerError.ts publicFailureMessage), and the attempt's known
 * private values are redacted by exact value first (PrivateValues). */
export const UPSTREAM_TEXT_REDACTION = Object.freeze({
  MIN_TOKEN_CHARS: 20,
  TOKEN_CHARS: "A-Za-z0-9+/=",
  LETTER: /[A-Za-z]/,
  DIGIT: /[0-9]/,
  REPLACEMENT: "[redacted]",
});

const OPAQUE_TOKEN = new RegExp(`[${UPSTREAM_TEXT_REDACTION.TOKEN_CHARS}]{${UPSTREAM_TEXT_REDACTION.MIN_TOKEN_CHARS},}`, "g");

/** Upstream text as Hydrogen may reflect it to a client, log or progress feed. */
export function sanitizeUpstreamText(text: string): string {
  const r = UPSTREAM_TEXT_REDACTION;
  return text.replace(OPAQUE_TOKEN, token => r.LETTER.test(token) && r.DIGIT.test(token) ? r.REPLACEMENT : token);
}

/** A human message from an upstream error body, sanitized for reflection. */
export function extractUpstreamMessage(body: unknown): string | null {
  const message = upstreamMessage(body);
  return message === null ? null : sanitizeUpstreamText(message);
}

function upstreamMessage(body: unknown): string | null {
  if (!body || typeof body !== "object") {
    return typeof body === "string" && body ? body.slice(0, 500) : null;
  }
  const b = body as Record<string, unknown>;
  const err = b.error;
  if (typeof err === "string") return err;
  if (err && typeof err === "object") {
    const m = (err as Record<string, unknown>).message;
    if (typeof m === "string") return m;
  }
  if (typeof b.message === "string") return b.message;
  // Laya's FastAPI server uses detail for HTTPException and validation errors.
  // Keep diagnostics bounded and do not echo validation `input`/`ctx` fields.
  if (typeof b.detail === "string") return b.detail.slice(0, 500);
  if (Array.isArray(b.detail)) {
    const messages: string[] = [];
    for (const item of b.detail.slice(0, 10)) {
      if (!item || typeof item !== "object" || typeof item.msg !== "string") continue;
      const loc = Array.isArray(item.loc)
        ? item.loc.slice(0, 10).filter((v: unknown) => typeof v === "string" || typeof v === "number").join(".").slice(0, 200)
        : "";
      messages.push(`${loc ? `${loc}: ` : ""}${item.msg.slice(0, 500)}`);
    }
    if (messages.length) return messages.join("; ").slice(0, 500);
  }
  return null;
}

/** Build an error response body in the client's wire format. */
export function buildErrorBody(family: Family, status: number, message: string): Record<string, unknown> {
  if (family === "anthropic") {
    return { type: "error", error: { type: anthropicErrorType(status), message } };
  }
  // Google's envelope carries only the numeric code, message and status name.
  if (family === GOOGLE_CLIENT_ERRORS.FAMILY) return { error: { code: status, message, status: googleStatusName(status) } };
  return { error: { message, type: openaiErrorType(status), code: null, param: null } };
}

/**
 * The same error as an in-stream SSE frame, for a response whose 200 has
 * already been committed (the keep-alive path). Anthropic documents mid-stream
 * `error` events and its SDKs raise on them; OpenAI SDK stream parsers raise on
 * a chunk carrying an `error` key. The frame is the terminal signal — no
 * [DONE] / message_stop follows it, so a failed run can never be mistaken for
 * a completed answer.
 */
export function buildErrorFrame(family: Family, status: number, message: string, framing: StreamFraming = STREAM_FRAMING.SSE,
  opened = false): string {
  return errorFrame(family, buildErrorBody(family, status, message), framing, opened);
}

/**
 * An error body as the terminal in-stream frame. SSE: an `error` event
 * (Anthropic, Responses) or a bare `data:` frame. Google's JSON-array stream:
 * the error is the final array element followed by the close; `opened` says
 * whether the array's `[` is already on the wire.
 */
export function errorFrame(family: Family, body: Record<string, unknown>, framing: StreamFraming = STREAM_FRAMING.SSE,
  opened = false): string {
  const json = JSON.stringify(body);
  if (framing === STREAM_FRAMING.JSON_ARRAY) {
    const g = GOOGLE_CLIENT_ERRORS;
    return (opened ? g.ARRAY_SEPARATOR : g.ARRAY_OPEN) + json + g.ARRAY_CLOSE;
  }
  if (family === "anthropic" || family === "openai_responses") return `event: error\ndata: ${json}\n\n`;
  return `data: ${json}\n\n`;
}

/**
 * A keep-alive frame that conforming clients ignore. Anthropic's wire protocol
 * has a first-class ping event (its API emits them routinely); the OpenAI
 * and Google SSE streams have none, so those get an SSE comment line, which
 * the spec requires parsers to skip. Google's JSON-array stream gets whitespace.
 */
export function pingFrame(family: Family, framing: StreamFraming = STREAM_FRAMING.SSE): string {
  if (framing === STREAM_FRAMING.JSON_ARRAY) return GOOGLE_CLIENT_ERRORS.ARRAY_PING;
  if (family === "anthropic") return `event: ping\ndata: {"type":"ping"}\n\n`;
  return `: ping\n\n`;
}

function openaiErrorType(status: number): string {
  if (status === 401 || status === 403) return "authentication_error";
  if (status === 429) return "rate_limit_error";
  if (status >= 500) return "server_error";
  if (status >= 400) return "invalid_request_error";
  return "api_error";
}

function anthropicErrorType(status: number): string {
  switch (status) {
    case 400:
      return "invalid_request_error";
    case 401:
      return "authentication_error";
    case 403:
      return "permission_error";
    case 404:
      return "not_found_error";
    case 429:
      return "rate_limit_error";
    case 529:
      return "overloaded_error";
    default:
      return status >= 500 ? "api_error" : "invalid_request_error";
  }
}
