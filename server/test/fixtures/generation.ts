/**
 * Expectation helpers for the protocol-mode rewrite (ARCH revision 3). Shared by
 * the existing suites whose expectations the rewrite changed:
 *  - execution stamps every upstream-produced part of ONE generation with a
 *    binding to its producer (ARCH 2.2, 2.3, 4.1 step 4);
 *  - clients receive only sealed carriers, never raw provider bytes (ARCH 0.2
 *    "Raw client signatures", 6.1, 6.2).
 */
import { expect } from "vitest";
import { isEnvelopeValue } from "../../src/core/envelope/recognize";
import { parseRecord, type EnvelopeRecord } from "../../src/core/envelope/records";
import { EnvelopeCipher } from "../../src/core/envelope/seal";
import type { ReplayKeyring } from "../../src/security/replayKeys";
import type { ContentPart } from "../../src/core/ir/content";

/** Test data class of the rewrite expectation helpers. */
export const GENERATION = Object.freeze({
  /** A generation turn id: 128 random bits as lower-case hex (ARCH 6.1). */
  TURN: /^[0-9a-f]{32}$/,
  /** Provider key of a target built without the catalog keyring (test-built
   * targets only; never sealed, never equal to a real "p1_" key, ARCH 3). */
  UNKEYED_PROVIDER: "",
});

/** The producer of a stamped generation, as execution resolved it. */
export interface ProducerFields { protocol: string; model: string; provider?: string }

/**
 * `parts` as execution returns them for one generation: each part bound to the
 * producer at its canonical ordinal under one random turn id. Extra binding
 * fields (replay, call) of a part are merged from `extras[ordinal]`.
 */
export function stamped(parts: readonly object[], producer: ProducerFields, extras: Record<number, object> = {}): object[] {
  const source = { provider: GENERATION.UNKEYED_PROVIDER, ...producer };
  return parts.map((part, ordinal) => ({ ...part, binding: { source, turn: expect.stringMatching(GENERATION.TURN), ordinal, ...extras[ordinal] } }));
}

/** Every stamped part of `content` belongs to the same single generation. */
export function expectOneGeneration(content: readonly ContentPart[]): void {
  const turns = new Set(content.map(part => (part as { binding?: { turn: string } }).binding?.turn).filter(Boolean));
  expect(turns.size).toBe(1);
}

/** An Anthropic client block that is a sealed companion (ARCH 6.2 row 1). */
export function isAnthropicCompanion(block: Record<string, unknown>): boolean {
  return block.type === "thinking" && block.thinking === "" && typeof block.signature === "string";
}

/**
 * Anthropic client content of one sealed generation: the visible blocks in
 * order, followed after each by its sealed companion, plus the end record
 * (ARCH 6.1 "one record for each retained assistant block ... End", 6.2).
 * Asserts the visible blocks equal `visible` exactly, that there is one
 * companion per visible block plus one end record, that the last block is a
 * companion and that every companion value is a v2 envelope.
 */
export function expectSealedAnthropicContent(content: readonly Record<string, unknown>[], visible: readonly unknown[]): void {
  const companions = content.filter(isAnthropicCompanion);
  expect(content.filter(block => !isAnthropicCompanion(block))).toEqual(visible);
  expect(companions).toHaveLength(visible.length + 1);
  expect(isAnthropicCompanion(content.at(-1)!)).toBe(true);
  for (const companion of companions) expect(isEnvelopeValue(companion.signature as string)).toBe(true);
}

/** The synthetic token a test created: its row id and stored key hash. */
export interface SealedFor { id: number; keyHash: string }

/**
 * Open carrier values with the test container's own keyring for the token that
 * received them, the way restore does (ARCH 6.1, 6.4 step 2). Test-only: it
 * lets a suite assert WHICH records were sealed. Every value must open.
 */
export function openCarriers(keyring: ReplayKeyring, token: SealedFor, values: readonly string[]): EnvelopeRecord[] {
  const cipher = new EnvelopeCipher(keyring);
  const binding = keyring.clientBinding(token.id, token.keyHash);
  return values.map(value => {
    const plaintext = cipher.open(value, binding);
    expect(plaintext, "carrier does not open for its token").not.toBeNull();
    const record = parseRecord(plaintext!);
    expect(record, "carrier is not a v2 record").not.toBeNull();
    return record!;
  });
}

/** Kinds of the sealed records in order: a block kind, or "end". */
export function recordKinds(records: readonly EnvelopeRecord[]): string[] {
  return records.map(record => record.type === "block" ? record.kind : record.type);
}

/** A reasoning part as the pre-rewrite fields describe it (coexist until C13). */
type LegacyPart = Record<string, unknown> & { type: string; text?: string; binding?: unknown };
const LEGACY_REPLAY_FIELDS = Object.freeze(["origin", "signature", "itemId", "redacted"]);

/**
 * Oracle of ARCH 9.1 step 2 / D3 for history that has no v2 proof: an unbound
 * reasoning part loses its legacy replay fields and keeps only its readable
 * text; an unbound reasoning part with no readable text (redacted, signed-empty)
 * is removed. Bound parts and every other part are untouched.
 */
export function legacyAsText<M extends { content: readonly unknown[] }>(messages: readonly M[]): M[] {
  return messages.map(message => ({ ...message, content: (message.content as LegacyPart[]).flatMap(part => {
    if (part.type !== "reasoning" || part.binding) return [part];
    if (!part.text) return [];
    return [Object.fromEntries(Object.entries(part).filter(([key]) => !LEGACY_REPLAY_FIELDS.includes(key)))];
  }) }));
}
