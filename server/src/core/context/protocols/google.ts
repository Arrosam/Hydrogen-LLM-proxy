// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-shared.js (isValidThoughtSignature,
// requiresToolCallId, getGeminiMajorVersion and the tool-call id normalizer of convertMessages)
// (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.). Modified for Hydrogen.
// See THIRD_PARTY_NOTICES.md.
import type { ContentPart } from "../../ir/content";
import type { PartReplay } from "../../ir/producer";
import type { ProtocolReplayRules } from "../types";

/**
 * Replay rules of the Google Gemini API upstream protocol
 * (`google_generative_ai`, ARCH §4.2, §5.4). Gemini's only native replay is the
 * `thoughtSignature` a part carries; it is legal on ANY part (thought, text,
 * function call and native parts), never prefix-bound. Pure: no I/O, no codec.
 */
export const GOOGLE_REPLAY = Object.freeze({
  /** Thought signatures are protobuf bytes: standard padded base64 on JSON. */
  SIGNATURE_BASE64: /^[A-Za-z0-9+/]+={0,2}$/,
  SIGNATURE_QUANTUM: 4,
  /** Gemini model ids: `gemini-<major>…` or `gemini-live-<major>…`. */
  GEMINI_MAJOR: /^gemini(?:-live)?-(\d+)/,
  DECIMAL_RADIX: 10,
  /** First Gemini major with function-call ids, dummy signatures and
   * multimodal function responses. */
  GEMINI_ID_MAJOR: 3,
  /** Non-Gemini model families served by Google APIs that need call ids. */
  ID_MODEL_PREFIXES: Object.freeze(["claude-", "gpt-oss-"]),
  TOOL_ID_INVALID_CHARS: /[^a-zA-Z0-9_-]/g,
  TOOL_ID_REPLACEMENT: "_",
  MAX_TOOL_ID_LENGTH: 64,
  /** Canonical part kinds a thought signature may be replayed on. */
  SIGNED_PART_KINDS: Object.freeze(["reasoning", "text", "tool_use", "opaque"] as const),
  REJECTION_STATUS: 400,
  /** Gemini's rejection of a missing or invalid replayed signature. */
  REJECTION_MESSAGE: /thought_?signature/i,
});

/** pi-ai `isValidThoughtSignature`: non-empty standard base64 with padding. */
export function isValidThoughtSignature(signature: unknown): signature is string {
  return typeof signature === "string" && signature.length > 0 && signature.length % GOOGLE_REPLAY.SIGNATURE_QUANTUM === 0 &&
    GOOGLE_REPLAY.SIGNATURE_BASE64.test(signature);
}

/** pi-ai `getGeminiMajorVersion`: the Gemini major of a model id, if it is one. */
export function geminiMajorVersion(model: string): number | undefined {
  const match = GOOGLE_REPLAY.GEMINI_MAJOR.exec(model.toLowerCase());
  return match ? Number.parseInt(match[1]!, GOOGLE_REPLAY.DECIMAL_RADIX) : undefined;
}

/** Gemini at or above the major that introduced call ids and signature checks. */
export function isGeminiAtLeastIdMajor(model: string): boolean {
  const major = geminiMajorVersion(model);
  return major !== undefined && major >= GOOGLE_REPLAY.GEMINI_ID_MAJOR;
}

/** pi-ai `requiresToolCallId`: models that need explicit function-call ids. */
export function requiresToolCallId(model: string): boolean {
  return GOOGLE_REPLAY.ID_MODEL_PREFIXES.some(prefix => model.startsWith(prefix)) || isGeminiAtLeastIdMajor(model);
}

/** pi-ai's Google tool-call id rule: invalid characters become `_`, at most 64. */
export function normalizeGoogleToolId(id: string): string {
  return id.replace(GOOGLE_REPLAY.TOOL_ID_INVALID_CHARS, GOOGLE_REPLAY.TOOL_ID_REPLACEMENT).slice(0, GOOGLE_REPLAY.MAX_TOOL_ID_LENGTH);
}

/** Step 3: an owned thought signature is valid base64 on a signable part
 * (native parts only of this protocol). */
function isValidGoogleReplay(part: ContentPart, replay: PartReplay): boolean {
  if (replay.kind !== "google_signature" || !isValidThoughtSignature(replay.thoughtSignature)) return false;
  if (part.type === "opaque") return part.family === "google_generative_ai";
  return (GOOGLE_REPLAY.SIGNED_PART_KINDS as readonly string[]).includes(part.type);
}

export const GOOGLE_REPLAY_RULES: ProtocolReplayRules = Object.freeze({
  protocol: "google_generative_ai",
  isValidReplay: isValidGoogleReplay,
  prefixBound: false,
  normalizeToolId: normalizeGoogleToolId,
  maxToolIdLength: GOOGLE_REPLAY.MAX_TOOL_ID_LENGTH,
  foreignReasoningFirst: false,
  needsDummySignature: isGeminiAtLeastIdMajor,
  isReplayRejection: (status: number, message: string): boolean =>
    status === GOOGLE_REPLAY.REJECTION_STATUS && GOOGLE_REPLAY.REJECTION_MESSAGE.test(message),
});
