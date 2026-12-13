/** Header names whose value is a credential; replaced before a log is written. */
const REDACT_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "cookie",
  "set-cookie",
  "proxy-authorization",
  "api-key",
  // Google client and upstream API key (ARCH §8.2).
  "x-goog-api-key",
]);

/** Whether a header's value is a credential. */
export function isCredentialHeader(name: string): boolean {
  return REDACT_HEADERS.has(name.toLowerCase());
}

/**
 * Lowercase and redact credential headers, flattening array values. Used to
 * capture the full HTTP request/response headers in the log while never storing
 * the client token or provider key.
 */
export function redactHeaders(headers: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers)) {
    const key = k.toLowerCase();
    const val = Array.isArray(v) ? v.join(", ") : v == null ? "" : String(v);
    out[key] = isCredentialHeader(key) ? "[redacted]" : val;
  }
  return out;
}
