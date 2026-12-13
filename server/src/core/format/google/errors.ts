import { providerErrorEvent, providerFailure, type ProviderFailure } from "../../upstream/providerError";
import type { StreamEvent } from "../../ir/stream";
import { UpstreamStreamError } from "../../ir/toolArguments";

/**
 * Google error envelopes and failure classification (ARCH §5.4 "Errors", §7).
 * Gemini answers `{error:{code, message, status}}` with the HTTP status as a
 * number and a gRPC-style status name; both are mapped to the HTTP status the
 * shared {@link providerFailure} classifies (retry rules stay in execution).
 */
export const GOOGLE_ERRORS = Object.freeze({
  /** Google status names -> HTTP status. RESOURCE_EXHAUSTED is the retryable 429. */
  STATUS: Object.freeze({
    INVALID_ARGUMENT: 400, FAILED_PRECONDITION: 400, OUT_OF_RANGE: 400, UNAUTHENTICATED: 401, PERMISSION_DENIED: 403,
    NOT_FOUND: 404, RESOURCE_EXHAUSTED: 429, CANCELLED: 499, INTERNAL: 500, UNAVAILABLE: 503, DEADLINE_EXCEEDED: 504,
  }) as Readonly<Record<string, number>>,
  MIN_HTTP_STATUS: 400,
  MAX_HTTP_STATUS: 599,
  /** A 200 body whose candidate stopped for a reason that is a failure. */
  MALFORMED_STATUS: 502,
  MALFORMED_MESSAGE: "Upstream returned a malformed function call",
  STOPPED_MESSAGE: "upstream stopped: ",
});

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The HTTP status a Google error names: a numeric `code` in the HTTP range,
 * else its status name; undefined lets the shared classifier decide. */
function httpStatusOf(error: Record<string, unknown>): number | undefined {
  const code = error.code;
  if (typeof code === "number" && code >= GOOGLE_ERRORS.MIN_HTTP_STATUS && code <= GOOGLE_ERRORS.MAX_HTTP_STATUS) return code;
  return typeof error.status === "string" ? GOOGLE_ERRORS.STATUS[error.status] : undefined;
}

/** A Google error value (inner object or whole envelope) in the shape the
 * shared classifier reads: its message and the HTTP status it names. */
function normalizedError(value: unknown): Record<string, unknown> {
  const error = isRecord(value) && isRecord(value.error) ? value.error : isRecord(value) ? value : {};
  const status = httpStatusOf(error);
  return { message: error.message, ...(status !== undefined ? { status } : {}) };
}

/** A Google error value as a classified failure. */
export function googleFailure(value: unknown): ProviderFailure {
  return providerFailure(normalizedError(value));
}

/** The terminal failure event of an in-stream Google error. */
export function googleErrorEvent(value: unknown, usage?: Extract<StreamEvent, { type: "finish" }>["usage"]): Extract<StreamEvent, { type: "finish" }> {
  return providerErrorEvent(normalizedError(value), usage);
}

/** The terminal failure event of a candidate that stopped for a non-success
 * reason: a malformed response (fallback steps may advance), never an answer. */
export function stoppedEvent(reason: string, malformed: boolean, usage?: Extract<StreamEvent, { type: "finish" }>["usage"]): Extract<StreamEvent, { type: "finish" }> {
  return providerErrorEvent({ message: malformed ? GOOGLE_ERRORS.MALFORMED_MESSAGE : GOOGLE_ERRORS.STOPPED_MESSAGE + reason,
    status: GOOGLE_ERRORS.MALFORMED_STATUS }, usage);
}

/** A buffered Google body that failed (an in-body error or a failing stop):
 * thrown by the buffered parse, carrying the classified failure. Its message
 * is the sanitized failure message only. */
export class GoogleResponseError extends UpstreamStreamError {
  constructor(readonly failure: ProviderFailure) {
    super(failure.message);
    this.name = "GoogleResponseError";
  }
}