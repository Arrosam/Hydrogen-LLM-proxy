/**
 * serializeForLog: cost and size stay bounded on adversarial input.
 *
 * Black-box regression suite. The earlier suite (logPayload.test.ts) pins what
 * a payload looks like in the log; this one pins what it may COST. A payload
 * built from a huge number of tiny containers has no long string to shorten,
 * so every fallback that "shortens strings and re-serializes" rebuilds the
 * whole multi-megabyte document; deep nesting additionally inflates under
 * pretty-printing. Whatever the input, the call must return quickly, inside
 * the budget, as valid JSON, and without ever leaking a credential.
 *
 * Synthetic data only; nothing touches disk or network.
 */
import { describe, expect, it } from "vitest";
import { serializeForLog } from "../src/util/logPayload";

/** Every literal the suite relies on, named once. */
const L = {
  /** The budget the adversarial cases run under. */
  maxChars: 100_000,
  /** Generous wall-clock bound for one call (the old code took many seconds). */
  maxElapsedMs: 1_500,
  /** A budget far above any small control payload. */
  roomyMaxChars: 100_000,
  /** maxChars values that mean "no limit". */
  unlimited: [0, -1] as const,
  secret: "sk-synthetic-log-budget-secret-7f3a",
  redacted: "[redacted]",
  /** Credential-named keys the serializer must blank, in assorted casing. */
  credentialKeys: [
    "authorization",
    "Authorization",
    "api_key",
    "apikey",
    "api-key",
    "x-api-key",
    "X-API-Key",
    "x_api_key",
    "access_token",
    "secret",
    "password",
    "PASSWORD",
  ] as const,
  manyKeys: { count: 200_000, nestDepth: 6, leaf: 1 },
  manyEmptyArrays: { count: 1_000_000 },
  deepChains: { depth: 2_000, copies: 36 },
  hugeString: { chars: 5 * 1024 * 1024, fill: "y" },
  small: { model: "gpt-synthetic", max_tokens: 64, temperature: 0.2 },
  prettyIndent: 2,
} as const;

const pretty = (value: unknown): string => JSON.stringify(value, null, L.prettyIndent);

/** `leaf` wrapped in `depth` single-element arrays, built without recursion. */
function nest(depth: number, leaf: unknown): unknown {
  let value = leaf;
  for (let i = 0; i < depth; i++) value = [value];
  return value;
}

/** An object of very many keys, each a tiny nested container. No long strings. */
function manyTinyContainers(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < L.manyKeys.count; i++) out[`k${i}`] = nest(L.manyKeys.nestDepth, L.manyKeys.leaf);
  return out;
}

const manyEmptyArrays = (): unknown[][] => Array.from({ length: L.manyEmptyArrays.count }, () => []);

/** The same very deep chain under several keys. */
function deepChains(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (let i = 0; i < L.deepChains.copies; i++) out[`chain${i}`] = nest(L.deepChains.depth, L.manyKeys.leaf);
  return out;
}

/** Run one call and report its output with the wall-clock time it took. */
function timed(value: unknown, maxChars: number): { out: string; elapsedMs: number } {
  const started = performance.now();
  const out = serializeForLog(value, maxChars);
  return { out, elapsedMs: performance.now() - started };
}

/** The invariants every adversarial case shares; returns the parsed output. */
function expectBounded(value: unknown, maxChars: number = L.maxChars): unknown {
  const { out, elapsedMs } = timed(value, maxChars);
  expect(elapsedMs).toBeLessThan(L.maxElapsedMs);
  expect(out.length).toBeLessThanOrEqual(maxChars);
  expect(out).not.toContain(L.secret);
  let parsed: unknown;
  expect(() => { parsed = JSON.parse(out); }).not.toThrow();
  return parsed;
}

// Technique: Equivalence Partitioning -- partitions of "oversized with nothing
// long to shorten": wide object of tiny containers / wide array of empty
// containers / deep chains. One representative each, plus error guessing on a
// credential riding along at the top level and deep inside the bulk.
describe("adversarial payloads stay cheap, bounded and parseable", () => {
  it("an object of ~200k tiny nested containers returns quickly as a truncated envelope within budget", () => {
    const value = manyTinyContainers();
    expect(JSON.stringify(value).length).toBeGreaterThan(L.maxChars);
    const parsed = expectBounded(value) as Record<string, unknown>;
    expect(parsed._truncated).toBe(true);
  });

  it("the same bulk carrying credentials never leaks them, top-level or nested", () => {
    const value: Record<string, unknown> = { authorization: `Bearer ${L.secret}`, ...manyTinyContainers() };
    value.k0 = nest(L.manyKeys.nestDepth, { api_key: L.secret, password: L.secret });
    const parsed = expectBounded(value) as Record<string, unknown>;
    expect(parsed._truncated).toBe(true);
  });

  it("a top-level array of ~1M empty arrays returns quickly within budget", () => {
    expectBounded(manyEmptyArrays());
  });

  it("deep chains (~2000 levels) repeated under dozens of keys respect the budget despite pretty-print inflation", () => {
    expectBounded(deepChains());
  });

  it("deep chains wrapped around a credential do not leak it", () => {
    const value = deepChains();
    value.chain0 = nest(L.deepChains.depth, { secret: L.secret });
    expectBounded(value);
  });
});

// Technique: Decision Table.
//   bulk location            | small top-level fields | expected
//   non-bulky key (metadata) | model, max_tokens      | valid JSON in budget;
//                            |                        | fields kept OR envelope
//   same + credential        | model, max_tokens      | as above, secret absent
describe("adversarial bulk hidden under a non-bulky key", () => {
  const hidden = (extra: Record<string, unknown> = {}) => ({ ...L.small, ...extra, metadata: manyTinyContainers() });

  it("returns valid JSON within budget; small fields are either intact or absent, never mangled", () => {
    const parsed = expectBounded(hidden()) as Record<string, unknown>;
    expect(parsed).toBeTypeOf("object");
    expect(parsed).not.toBeNull();
    if ("model" in parsed) expect(parsed.model).toBe(L.small.model);
    if ("max_tokens" in parsed) expect(parsed.max_tokens).toBe(L.small.max_tokens);
  });

  it("does not leak a credential that sits beside the hidden bulk", () => {
    const parsed = expectBounded(hidden({ "x-api-key": L.secret })) as Record<string, unknown>;
    if ("x-api-key" in parsed) expect(parsed["x-api-key"]).toBe(L.redacted);
  });

  it("an array wrapper around the hidden bulk is bounded too", () => {
    expectBounded({ ...L.small, extra: [manyEmptyArrays()] });
  });
});

// Technique: Equivalence Partitioning -- the partitions that must keep working
// exactly as before: fits / one long string / credential keys / unlimited.
describe("controls: ordinary payloads are unaffected", () => {
  it("a small payload round-trips exactly as pretty JSON", () => {
    const value = { ...L.small, messages: [{ role: "user", content: "hi" }] };
    expect(serializeForLog(value, L.roomyMaxChars)).toBe(pretty(value));
  });

  it("a payload with one huge string keeps its structure with the string shortened", () => {
    const content = L.hugeString.fill.repeat(L.hugeString.chars);
    const value = { ...L.small, authorization: L.secret, messages: [{ role: "user", content }] };
    const parsed = expectBounded(value) as { model: string; max_tokens: number; authorization: string; messages: Array<{ role: string; content: string }> };
    expect(parsed.model).toBe(L.small.model);
    expect(parsed.max_tokens).toBe(L.small.max_tokens);
    expect(parsed.authorization).toBe(L.redacted);
    expect(parsed.messages).toHaveLength(1);
    expect(parsed.messages[0].role).toBe("user");
    expect(parsed.messages[0].content.length).toBeLessThan(content.length);
    expect(parsed.messages[0].content.startsWith(L.hugeString.fill)).toBe(true);
  });

  it.each(L.credentialKeys)("redacts the credential-named key %s at the top level, nested, and inside arrays", (key) => {
    const value = { [key]: L.secret, nested: { deeper: { [key]: L.secret } }, list: [{ [key]: L.secret }], kept: "visible" };
    const out = serializeForLog(value, L.roomyMaxChars);
    expect(out).not.toContain(L.secret);
    expect(JSON.parse(out)).toEqual({
      [key]: L.redacted,
      nested: { deeper: { [key]: L.redacted } },
      list: [{ [key]: L.redacted }],
      kept: "visible",
    });
  });

  it.each(L.unlimited)("maxChars %i means unlimited: a payload far over the usual budget is stored whole", (maxChars) => {
    const value = { messages: [{ role: "user", content: "q".repeat(L.maxChars * 2) }] };
    expect(serializeForLog(value, maxChars)).toBe(pretty(value));
  });

  it.each(L.unlimited)("maxChars %i still redacts credentials", (maxChars) => {
    const out = serializeForLog({ password: L.secret, kept: 1 }, maxChars);
    expect(out).toBe(pretty({ password: L.redacted, kept: 1 }));
  });
});

// Technique: Boundary Value Analysis on maxChars around the exact pretty
// length of a small payload: len - 1 (does not fit) | len | len + 1 (fit).
describe("maxChars boundary at the exact pretty length", () => {
  const value = { ...L.small, messages: [{ role: "user", content: "boundary" }], note: { a: [1, 2, 3] } };
  const exact = pretty(value);

  it.each([
    ["exactly the pretty length", 0],
    ["one more than the pretty length", 1],
  ])("budget of %s stores the payload byte for byte", (_label, delta) => {
    expect(serializeForLog(value, exact.length + delta)).toBe(exact);
  });

  it("budget one less than the pretty length does not overflow and stays valid JSON", () => {
    const budget = exact.length - 1;
    const out = serializeForLog(value, budget);
    expect(out).not.toBe(exact);
    expect(out.length).toBeLessThanOrEqual(budget);
    expect(() => JSON.parse(out)).not.toThrow();
  });
});
