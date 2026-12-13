import { ENVELOPE_MARKERS as M } from "./markers";

/**
 * The one recognizer of the rewrite's client envelope values (ARCH §6.1, §11.4).
 * Recognition is by marker only: nothing is decrypted and no key is read. The
 * C0 strip (core/format/forwardEnvelope.ts) and every codec import it from here.
 */

const RECOGNIZER = Object.freeze({
  /** Standard base64 alphabet, padding allowed only at the end. */
  BASE64_PREFIX: /^[A-Za-z0-9+/]+={0,2}$/,
  /** Encoded characters inspected: the padded base64 quantum covering the magic. */
  MAGIC_CHARS: Math.ceil(M.MAGIC.length / 3) * 4,
  /** Fewest characters that still decode every magic byte (an unpadded or truncated tail). */
  MAGIC_MIN_CHARS: Math.ceil((M.MAGIC.length * 4) / 3),
  MAGIC_ENCODING: "latin1",
} as const);

/** Standard base64 whose decoded bytes start with the magic. Only the bounded
 * prefix is inspected, so truncated, oversize or corrupted tails still match. */
export function isEnvelopeValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const head = value.slice(0, RECOGNIZER.MAGIC_CHARS);
  if (head.length < RECOGNIZER.MAGIC_MIN_CHARS || !RECOGNIZER.BASE64_PREFIX.test(head)) return false;
  return Buffer.from(head, "base64").subarray(0, M.MAGIC.length).toString(RECOGNIZER.MAGIC_ENCODING) === M.MAGIC;
}

/** A reserved `hy2_` id, optionally after one Responses item-id prefix. */
export function isReservedId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const wrapper = M.ID_WRAPPER_PREFIXES.find(prefix => value.startsWith(prefix + M.ID_PREFIX));
  return value.startsWith(M.ID_PREFIX, wrapper?.length ?? 0);
}
