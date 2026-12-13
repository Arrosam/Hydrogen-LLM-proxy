/**
 * Input-migration reader of pre-rewrite v1 client values (ARCH §9.3, D3).
 * It yields readable text only: never a producer, never replay bytes, and
 * nothing is ever written in v1 form. The text then follows the single
 * foreign-thinking route (ARCH §4.2 step 5). Removal criterion: two preview
 * releases after the rewrite ships, or earlier on owner instruction.
 */

export const LEGACY_V1 = Object.freeze({
  REASONING_PREFIX: "hydrogen-reasoning-v1:",
  REDACTED_PREFIX: "hydrogen-redacted-thinking-v1:",
  PAYLOAD_ENCODING: "base64",
  TEXT_ENCODING: "utf8",
  REASONING_TYPE: "reasoning",
  /** Pre-rewrite reasoning-part replay fields deleted by O5 (ARCH §2.4); a
   * value in one of them proves nothing about its producer (D3). */
  PART_FIELDS: Object.freeze(["origin", "signature", "itemId", "redacted"] as const),
});

/** Whether a client value is a v1 envelope of either kind. */
export function isLegacyValue(value: unknown): value is string {
  return typeof value === "string" && (value.startsWith(LEGACY_V1.REASONING_PREFIX) || value.startsWith(LEGACY_V1.REDACTED_PREFIX));
}

/**
 * The readable reasoning text of a v1 value, or null when there is none: a
 * redacted v1 value has no text (it is removed), and anything malformed or not
 * v1 is ignored. Never throws.
 */
export function legacyReasoningText(value: unknown): string | null {
  if (typeof value !== "string" || !value.startsWith(LEGACY_V1.REASONING_PREFIX)) return null;
  try {
    const payload = Buffer.from(value.slice(LEGACY_V1.REASONING_PREFIX.length), LEGACY_V1.PAYLOAD_ENCODING)
      .toString(LEGACY_V1.TEXT_ENCODING);
    const parsed = JSON.parse(payload) as { type?: unknown; text?: unknown };
    return parsed.type === LEGACY_V1.REASONING_TYPE && typeof parsed.text === "string" && parsed.text !== "" ? parsed.text : null;
  } catch {
    return null;
  }
}
