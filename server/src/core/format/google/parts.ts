// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-shared.js (isThinkingPart,
// supportsMultimodalFunctionResponse and the part rules of convertMessages)
// (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.). Modified for Hydrogen.
// See THIRD_PARTY_NOTICES.md.
import { isRedactedReasoning, type ContentPart } from "../../ir/content";
import { geminiMajorVersion, GOOGLE_REPLAY } from "../../context/protocols/google";

/**
 * Gemini `Part` rules shared by the request, response and stream codecs
 * (ARCH §5.4). A part is one JSON object; `thoughtSignature` is legal on any
 * part and is never merged or moved across parts.
 */
export const GOOGLE_PART = Object.freeze({
  FAMILY: "google_generative_ai" as const,
  ROLE_MODEL: "model",
  ROLE_USER: "user",
  SIGNATURE: "thoughtSignature",
  /** Keys of the parts the codec models; any other part is native (opaque). */
  TEXT: "text",
  THOUGHT: "thought",
  FUNCTION_CALL: "functionCall",
  FUNCTION_RESPONSE: "functionResponse",
  INLINE_DATA: "inlineData",
  FILE_DATA: "fileData",
});

export type GooglePart = Record<string, unknown>;

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** The parts of a `Content`-shaped value; anything else yields none. */
export function partsOf(content: unknown): GooglePart[] {
  const parts = isRecord(content) ? content.parts : undefined;
  return Array.isArray(parts) ? parts.filter(isRecord) : [];
}

/** pi-ai `isThinkingPart`: `thought: true` is the only thinking marker. */
export function isThinkingPart(part: GooglePart): boolean {
  return part[GOOGLE_PART.THOUGHT] === true;
}

/** A part's signature when it carries a non-empty one. */
export function signatureOf(part: GooglePart): string | undefined {
  const value = part[GOOGLE_PART.SIGNATURE];
  return typeof value === "string" && value ? value : undefined;
}

/** The part without its signature (the public structure). */
export function withoutSignature(part: GooglePart): GooglePart {
  const { [GOOGLE_PART.SIGNATURE]: _signature, ...rest } = part;
  return rest;
}

/** A text-bearing part (thought or answer), as opposed to calls and native parts. */
export function isTextPart(part: GooglePart): boolean {
  return typeof part[GOOGLE_PART.TEXT] === "string";
}

/** pi-ai `supportsMultimodalFunctionResponse`: Gemini >= 3 and non-Gemini models
 * nest result images in `functionResponse.parts`. */
export function supportsMultimodalFunctionResponse(model: string): boolean {
  const major = geminiMajorVersion(model);
  return major === undefined || major >= GOOGLE_REPLAY.GEMINI_ID_MAJOR;
}

/** An inline base64 media part. */
export function inlineData(mimeType: string, data: string): GooglePart {
  return { [GOOGLE_PART.INLINE_DATA]: { mimeType, data } };
}

/** A carrier-only part: no public content, one sealed value (ARCH §6.2). */
export function companionPart(value: string): GooglePart {
  return { [GOOGLE_PART.TEXT]: "", [GOOGLE_PART.SIGNATURE]: value };
}

/** The empty same-kind tail that closes a streamed thought/text block with its
 * sealed value (ARCH §6.3). */
export function tailPart(thought: boolean): GooglePart {
  return { [GOOGLE_PART.TEXT]: "", ...(thought ? { [GOOGLE_PART.THOUGHT]: true } : {}) };
}

/**
 * The client wire part of one canonical assistant part, without any signature;
 * undefined when the part has nothing public for this client (redacted or
 * hidden thinking, another protocol's native content, an empty thought).
 */
export function modelPart(part: ContentPart, showThoughts: boolean): GooglePart | undefined {
  switch (part.type) {
    case "reasoning":
      return showThoughts && part.text && !isRedactedReasoning(part) ? { [GOOGLE_PART.THOUGHT]: true, [GOOGLE_PART.TEXT]: part.text } : undefined;
    case "text":
      return { [GOOGLE_PART.TEXT]: part.text };
    case "tool_use":
      return { [GOOGLE_PART.FUNCTION_CALL]: { id: part.id, name: part.name, args: part.input ?? {} } };
    case "opaque":
      return part.family === GOOGLE_PART.FAMILY && isRecord(part.value) ? part.value : undefined;
    case "image":
      return part.source.kind === "base64" ? inlineData(part.source.mediaType, part.source.data) : undefined;
    default:
      return undefined;
  }
}

/**
 * Wire parts of one block with its sealed values placed (ARCH §6.2): the first
 * value on the block's own part, every further value (fragments) as a
 * companion after it; without a public part, every value is a companion.
 */
export function sealedParts(part: GooglePart | undefined, values: readonly string[]): GooglePart[] {
  if (!part) return values.map(companionPart);
  const [first, ...rest] = values;
  return [first === undefined ? part : { ...part, [GOOGLE_PART.SIGNATURE]: first }, ...rest.map(companionPart)];
}
