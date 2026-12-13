/**
 * Framing and carrier budgets of the portable envelope (ARCH §6.1, §6.5).
 * Hydrogen design limits, not vendor guarantees; freeze with SDK fixture
 * evidence before release.
 */

/** Frame B = magic (4) ‖ keyVersion (1) ‖ IV (12) ‖ ciphertext ‖ tag (16). */
export const FRAME_LAYOUT = Object.freeze({
  MAGIC_BYTES: 4,
  KEY_VERSION_BYTES: 1,
  IV_BYTES: 12,
  TAG_BYTES: 16,
});

/** Bytes a frame adds around its ciphertext. */
export const FRAME_OVERHEAD_BYTES =
  FRAME_LAYOUT.MAGIC_BYTES + FRAME_LAYOUT.KEY_VERSION_BYTES + FRAME_LAYOUT.IV_BYTES + FRAME_LAYOUT.TAG_BYTES;

const BASE64 = Object.freeze({ GROUP_CHARS: 4, GROUP_BYTES: 3 });
const KIB = 1024;
const MIB = KIB * KIB;

export const ENVELOPE_LIMITS = Object.freeze({
  /** Common maximum encoded size of ONE carrier value in any client slot. */
  MAX_CARRIER_BYTES: 64 * KIB,
  /** Frames per request (ingress) or per generated turn (egress). */
  MAX_FRAMES: 4096,
  /** Fragments of one oversize record. */
  MAX_FRAGMENTS_PER_RECORD: 1024,
  /** Accumulated decoded bytes per request, and pending sealed bytes per generation. */
  MAX_DECODED_BYTES: 25 * MIB,
  /** Plaintext reserved for a fragment's JSON header around its base64 slice. */
  FRAGMENT_HEADER_RESERVE_BYTES: 512,
});

/** Encoded (padded base64) size of a frame carrying `plaintextBytes`: 4 × ceil((N + 33) / 3). */
export function encodedFrameBytes(plaintextBytes: number): number {
  return BASE64.GROUP_CHARS * Math.ceil((plaintextBytes + FRAME_OVERHEAD_BYTES) / BASE64.GROUP_BYTES);
}

/** Largest record plaintext one frame can carry within MAX_CARRIER_BYTES (49,119). */
export const MAX_FRAME_PLAINTEXT_BYTES =
  (ENVELOPE_LIMITS.MAX_CARRIER_BYTES / BASE64.GROUP_CHARS) * BASE64.GROUP_BYTES - FRAME_OVERHEAD_BYTES;

/** Raw record bytes per fragment: the base64 slice must fit beside its header. */
export const FRAGMENT_SLICE_BYTES =
  Math.floor((MAX_FRAME_PLAINTEXT_BYTES - ENVELOPE_LIMITS.FRAGMENT_HEADER_RESERVE_BYTES) / BASE64.GROUP_CHARS) * BASE64.GROUP_BYTES;
