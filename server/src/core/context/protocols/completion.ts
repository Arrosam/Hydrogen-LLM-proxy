// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/openai-completions.js (tool-call id normalizer)
// and dist/utils/hash.js (shortHash) (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.).
// Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.
import type { ContentPart } from "../../ir/content";
import type { PartReplay } from "../../ir/producer";
import type { ProtocolReplayRules } from "../types";

/**
 * Replay rules for the OpenAI Chat Completions upstream protocol (ARCH §4.2,
 * §5.2). Chat has no signatures and no prefix binding: its only native replay is
 * the ordered `reasoning_details` array of a reasoning part (`chat_details`).
 */

/** Fixed values of the Chat replay rules. */
export const COMPLETION_REPLAY = Object.freeze({
  /** OpenAI's tool-call id limit (pi-ai: "truncate to 40 chars (OpenAI limit)"). */
  MAX_TOOL_ID_LENGTH: 40,
  /** Characters outside this class become {@link COMPLETION_REPLAY.ID_FILLER}. */
  ID_DISALLOWED: /[^a-zA-Z0-9_-]/g,
  ID_FILLER: "_",
  /** Separator of a Responses-style `{call_id}|{item_id}` composite id. */
  COMPOSITE_ID_SEPARATOR: "|",
  /** Hash characters kept when a composite id must be shortened. */
  COMPOSITE_HASH_CHARS: 8,
  /** Fewest call-id characters kept before the hash suffix. */
  MIN_PREFIX_CHARS: 1,
  /** The HTTP status Chat upstreams answer a replay validation failure with. */
  REJECTION_STATUS: 400,
  /** Rejection wording of Chat upstreams that require reasoning back
   * (DeepSeek thinking-mode tool loops and compatible servers). */
  REJECTION_MESSAGE: /reasoning_content|reasoning_details|must be passed back/i,
});

/** pi-ai `shortHash`: a fast deterministic (non-cryptographic) hash used only
 * to keep a shortened composite id unique. */
const SHORT_HASH = Object.freeze({
  SEED1: 0xdeadbeef, SEED2: 0x41c6ce57,
  MUL1: 2654435761, MUL2: 1597334677, MIX1: 2246822507, MIX2: 3266489909,
  SHIFT_HI: 16, SHIFT_LO: 13, RADIX: 36,
});

function shortHash(str: string): string {
  const H = SHORT_HASH;
  let h1: number = H.SEED1;
  let h2: number = H.SEED2;
  for (let i = 0; i < str.length; i++) {
    const ch = str.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, H.MUL1);
    h2 = Math.imul(h2 ^ ch, H.MUL2);
  }
  h1 = Math.imul(h1 ^ (h1 >>> H.SHIFT_HI), H.MIX1) ^ Math.imul(h2 ^ (h2 >>> H.SHIFT_LO), H.MIX2);
  h2 = Math.imul(h2 ^ (h2 >>> H.SHIFT_HI), H.MIX1) ^ Math.imul(h1 ^ (h1 >>> H.SHIFT_LO), H.MIX2);
  return (h2 >>> 0).toString(H.RADIX) + (h1 >>> 0).toString(H.RADIX);
}

const sanitize = (id: string): string => id.replace(COMPLETION_REPLAY.ID_DISALLOWED, COMPLETION_REPLAY.ID_FILLER);

/**
 * A public tool handle normalized for a Chat upstream. A Responses-style
 * `{call_id}|{item_id}` id keeps item-level uniqueness exactly as pi-ai does
 * (sanitized `call_id_item_id`, or `call_id` prefix + short hash beyond the
 * limit). Modification: every other id is sanitized to the same charset and
 * truncated to the limit for every provider, not only for openai (ARCH §5.2);
 * collisions this creates are resolved by the projection engine (step 6).
 */
export function normalizeCompletionToolId(id: string): string {
  const R = COMPLETION_REPLAY;
  const separator = id.indexOf(R.COMPOSITE_ID_SEPARATOR);
  if (separator < 0) return sanitize(id).slice(0, R.MAX_TOOL_ID_LENGTH);
  const callId = sanitize(id.slice(0, separator));
  const itemId = sanitize(id.slice(separator + 1));
  const combined = itemId ? callId + R.ID_FILLER + itemId : callId;
  if (combined.length <= R.MAX_TOOL_ID_LENGTH) return combined;
  const hash = shortHash(id).slice(0, R.COMPOSITE_HASH_CHARS);
  const prefix = callId.slice(0, Math.max(R.MIN_PREFIX_CHARS, R.MAX_TOOL_ID_LENGTH - hash.length - 1));
  return prefix + R.ID_FILLER + hash;
}

const isPlainObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);

/** Owned `chat_details` replay is valid only on a reasoning part and only as a
 * non-empty ordered array of detail objects (opaque entries included). */
function isValidCompletionReplay(part: ContentPart, replay: PartReplay): boolean {
  return part.type === "reasoning" && replay.kind === "chat_details"
    && Array.isArray(replay.details) && replay.details.length > 0 && replay.details.every(isPlainObject);
}

export const COMPLETION_REPLAY_RULES: ProtocolReplayRules = Object.freeze({
  protocol: "openai_completion",
  isValidReplay: isValidCompletionReplay,
  prefixBound: false,
  normalizeToolId: normalizeCompletionToolId,
  maxToolIdLength: COMPLETION_REPLAY.MAX_TOOL_ID_LENGTH,
  foreignReasoningFirst: false,
  needsDummySignature: (): boolean => false,
  isReplayRejection: (status: number, message: string): boolean =>
    status === COMPLETION_REPLAY.REJECTION_STATUS && COMPLETION_REPLAY.REJECTION_MESSAGE.test(message),
});
