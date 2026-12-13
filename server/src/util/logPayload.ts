/**
 * Serialize request/response payloads for the log store.
 *
 * The store has a per-row character budget (LOG_PAYLOAD_MAX_CHARS). Naively
 * cutting the serialized JSON string at that budget produces invalid JSON that
 * the log viewer can neither parse into a transcript nor pretty-print — the
 * payload shows up "unformatted". Instead we truncate long *string fields*
 * inside the payload, so the stored JSON stays valid (and therefore
 * formattable) while its size is bounded.
 */

/** Pretty-print indentation, shared with the size estimate that must match it. */
const INDENT = 2;
/** Shortest a string field is ever truncated to, in the structured and slim forms. */
const MIN_STRING_CHARS = 200;
const MIN_SLIM_STRING_CHARS = 400;

/** Pretty-print for storage; falls back to a string form on error. */
export function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, INDENT);
  } catch {
    return String(value);
  }
}

// Object keys whose value is a credential, not content — redacted before a
// payload is ever written to the log store.
const REDACT_KEYS = new Set([
  "authorization",
  "api_key",
  "apikey",
  "api-key",
  "x-api-key",
  "x_api_key",
  "access_token",
  "secret",
  "password",
]);

/** Deep-copy `value`, replacing values of credential-named keys with a marker. */
function redactSensitive(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSensitive);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = REDACT_KEYS.has(k.toLowerCase()) ? "[redacted]" : redactSensitive(v);
    }
    return out;
  }
  return value;
}

/** Deep-copy `value`, truncating any string longer than `perStringMax`. */
function truncateStrings(value: unknown, perStringMax: number): unknown {
  if (typeof value === "string") {
    return value.length > perStringMax
      ? `${value.slice(0, perStringMax)}... [+${value.length - perStringMax} chars]`
      : value;
  }
  if (Array.isArray(value)) return value.map((v) => truncateStrings(v, perStringMax));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = truncateStrings(v, perStringMax);
    }
    return out;
  }
  return value;
}

/**
 * A LOWER BOUND on the pretty-printed length, computed by walking the value
 * instead of building the string. Stops once `stopAfter` is passed.
 *
 * It deliberately undercounts -- no escapes, one char for every primitive -- so
 * exceeding the budget is never a false positive. It DOES count the newline and
 * indentation each nested element costs: without that, many tiny deeply nested
 * containers look small here and then pretty-print to many times the budget.
 *
 * `stringCap` counts each string as if already truncated to that length, which
 * answers "can truncating strings ever make this fit?" before any copy is made.
 * Credential-named keys count as one char, so the bound also holds for the
 * redacted form and the walk can run on the raw payload.
 */
function approxLength(value: unknown, stopAfter = Infinity, stringCap = Infinity): number {
  let n = 0;
  const walk = (v: unknown, depth: number): boolean => {
    if (n > stopAfter) return true;
    if (typeof v === "string") {
      n += Math.min(v.length, stringCap) + 2; // quotes; any escaping only adds
      return n > stopAfter;
    }
    const child = 1 + INDENT * (depth + 1); // newline + indentation per element
    if (Array.isArray(v)) {
      n += 2;
      for (const x of v) {
        n += child;
        if (walk(x, depth + 1)) return true;
      }
      return n > stopAfter;
    }
    if (v !== null && typeof v === "object") {
      n += 2;
      // for..in, not Object.entries: no array of pairs is built, so an early
      // stop on an object with a huge number of keys really is early.
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        n += child + k.length + 3; // "key":
        if (REDACT_KEYS.has(k.toLowerCase())) n += 1;
        else if (walk((v as Record<string, unknown>)[k], depth + 1)) return true;
      }
      return n > stopAfter;
    }
    n += 1; // number / boolean / null / undefined, all at least one char
    return n > stopAfter;
  };
  walk(value, 0);
  return n;
}

/**
 * Serialize a payload to VALID JSON no longer than ~maxChars. `maxChars <= 0`
 * means unlimited. Oversized payloads keep their structure (every turn is still
 * visible) with long strings shortened; only the pathological case of a huge
 * number of fields falls back to a small valid envelope.
 *
 * The size is ESTIMATED before anything is built. Pretty-printing the whole
 * payload merely to discover it was too large used to be the largest transient
 * allocation on the serving path — a 1.5 MB request body produced a >1.5 MB
 * string that was immediately discarded, and a Micro Agent repeats that once per
 * stage, so the waste scaled with stage count.
 */
export function serializeForLog(value: unknown, maxChars: number): string {
  if (maxChars <= 0) return safeStringify(redactSensitive(value));

  // Feasibility FIRST, on the raw payload and with an early stop: if it cannot
  // fit even with every string cut to the minimum, its size comes from the
  // number of fields and no amount of copying will help. Deciding that here is
  // what keeps a body of millions of tiny containers from costing several deep
  // copies and pretty-prints (seconds of blocked event loop) just to be dropped.
  if (approxLength(value, maxChars, MIN_STRING_CHARS) <= maxChars) {
    const redacted = redactSensitive(value);
    if (approxLength(redacted, maxChars) <= maxChars) {
      // It almost certainly fits; the length check still guards the estimate's
      // blind spot (escapes).
      const full = safeStringify(redacted);
      if (full.length <= maxChars) return full;
    }

    let prevLen = Infinity;
    for (
      let perString = Math.max(2000, Math.floor(maxChars / 4));
      perString >= MIN_STRING_CHARS;
      perString = Math.floor(perString / 2)
    ) {
      const clamped = safeStringify(truncateStrings(redacted, perString));
      if (clamped.length <= maxChars) return clamped;
      // Shrinking has plateaued: stop wasting deep-copy passes.
      if (clamped.length >= prevLen) break;
      prevLen = clamped.length;
    }
  }

  // Still too large: the bulk is the conversation itself. Keep every small
  // config field (model, thinking, reasoning_effort, max_tokens, ...) visible
  // and replace only the bulky arrays with a size note, so overrides can still
  // be inspected in the log even for a huge request.
  // The reported original size is the walked lower bound rather than an exact
  // character count: knowing it exactly would mean building the very string this
  // function exists to avoid. It is named so nobody reads it as exact.
  const approxChars = approxLength(value);

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const BULKY = new Set(["messages", "input", "content", "choices", "tools"]);
    const slim: Record<string, unknown> = { _truncated: true, _approxOriginalChars: approxChars };
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      slim[k] = BULKY.has(k) && Array.isArray(v) ? `[${v.length} item(s) omitted; ~${approxChars} chars total]` : v;
    }
    const perString = Math.max(MIN_SLIM_STRING_CHARS, Math.floor(maxChars / 8));
    // Same feasibility rule: the remaining fields are only copied when they can fit.
    if (approxLength(slim, maxChars, perString) <= maxChars) {
      const clamped = safeStringify(truncateStrings(redactSensitive(slim), perString));
      if (clamped.length <= maxChars) return clamped;
    }
  }

  const envelope = safeStringify({
    _truncated: true,
    _approxOriginalChars: approxChars,
    note: "payload exceeded LOG_PAYLOAD_MAX_CHARS; raise it to capture full payloads",
  });
  // Honour the budget even for an absurdly small maxChars (< the envelope). A
  // prefix of the marker beats a prefix of the payload: it cannot be mistaken
  // for the real content, and it does not require building that content.
  return envelope.length <= maxChars ? envelope : envelope.slice(0, maxChars);
}
