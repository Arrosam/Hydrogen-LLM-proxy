// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/anthropic-messages.js (normalizeToolCallId) (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.). Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.
import type { ContentPart } from "../../ir/content";
import type { NativeReplayFields, PartReplay } from "../../ir/producer";
import type { ProtocolReplayRules } from "../types";

/**
 * Replay rules of the Anthropic Messages upstream protocol (ARCH §4.2, §5.1)
 * and the allowlist of provider-private fields inside supported native blocks
 * (ARCH §2.4 `NativeReplayFields`). Pure: no I/O, no codec import.
 */

type Json = Record<string, unknown>;

export const ANTHROPIC_REPLAY = Object.freeze({
  /** Characters Anthropic rejects in `tool_use.id` (pattern `^[a-zA-Z0-9_-]+$`). */
  TOOL_ID_INVALID_CHARS: /[^a-zA-Z0-9_-]/g,
  TOOL_ID_REPLACEMENT: "_",
  MAX_TOOL_ID_LENGTH: 64,
  /** Replay validation failures are request errors on this wire. */
  REPLAY_REJECTION_STATUS: 400,
  /** Messages of a 400 that reject replayed thinking: signature validation,
   * modified or misplaced thinking blocks, a signature bound to another prefix,
   * and compatible servers that demand thinking back (DeepSeek 4028). */
  REPLAY_REJECTION_PATTERNS: Object.freeze([
    /signature/i,
    /thinking blocks?\b/i,
    /redacted_thinking/i,
    /bound to a different conversation/i,
    /must be passed back/i,
  ]),
  /** Provider-private fields of supported native blocks, per native block type:
   * dotted paths relative to the block, `*` = any array index. Everything else
   * in such a block is public structure. */
  NATIVE_PRIVATE_FIELDS: Object.freeze({
    web_search_tool_result: Object.freeze(["content.*.encrypted_content"]),
    text: Object.freeze(["citations.*.encrypted_index"]),
  }) as Readonly<Record<string, readonly string[]>>,
  PATH_SEPARATOR: ".",
  PATH_WILDCARD: "*",
  /** Native block type of a canonical text part. */
  TEXT_BLOCK_TYPE: "text",
});

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null;
}

function segmentsOf(path: string): string[] {
  return path.split(ANTHROPIC_REPLAY.PATH_SEPARATOR);
}

function patternsOf(blockType: string): readonly string[] {
  return Object.hasOwn(ANTHROPIC_REPLAY.NATIVE_PRIVATE_FIELDS, blockType) ? ANTHROPIC_REPLAY.NATIVE_PRIVATE_FIELDS[blockType]! : [];
}

/** True when the concrete dotted `path` is allowlisted for `blockType`. */
export function isPrivateNativePath(blockType: string, path: string): boolean {
  const concrete = segmentsOf(path);
  return patternsOf(blockType).some(pattern => {
    const wanted = segmentsOf(pattern);
    return wanted.length === concrete.length && wanted.every((segment, i) =>
      segment === ANTHROPIC_REPLAY.PATH_WILDCARD ? ARRAY_INDEX.test(concrete[i]!) : segment === concrete[i]);
  });
}

/** The existing container of the last segment of `path` inside `root`. */
function parentOf(root: unknown, path: string): { parent: Json; key: string } | undefined {
  const parts = segmentsOf(path);
  let node: unknown = root;
  for (const segment of parts.slice(0, -1)) {
    if (!isObject(node) || !Object.hasOwn(node, segment)) return undefined;
    node = node[segment];
  }
  return isObject(node) ? { parent: node, key: parts[parts.length - 1]! } : undefined;
}

/** Concrete paths of a pattern whose field exists in `node`, in array order. */
function concretePaths(node: unknown, pattern: readonly string[], prefix: readonly string[] = []): string[] {
  if (!isObject(node) || pattern.length === 0) return [];
  const [head, ...rest] = pattern as [string, ...string[]];
  const keys = head === ANTHROPIC_REPLAY.PATH_WILDCARD
    ? (Array.isArray(node) ? node.map((_, i) => String(i)) : [])
    : (Object.hasOwn(node, head) ? [head] : []);
  return keys.flatMap(key => rest.length
    ? concretePaths(node[key], rest, [...prefix, key])
    : [[...prefix, key].join(ANTHROPIC_REPLAY.PATH_SEPARATOR)]);
}

/**
 * Split a native block into its public structure and its allowlisted private
 * fields: a deep copy without those fields plus the typed replay, or the block
 * itself and no replay when it has none. Never mutates its input.
 */
export function extractNativeFields(block: Json): { value: Json; native?: NativeReplayFields } {
  const blockType = String(block.type ?? "");
  const paths = patternsOf(blockType).flatMap(pattern => concretePaths(block, segmentsOf(pattern)));
  if (!paths.length) return { value: block };
  const value = structuredClone(block);
  const fields: Record<string, unknown> = {};
  for (const path of paths) {
    const slot = parentOf(value, path)!;
    fields[path] = slot.parent[slot.key];
    delete slot.parent[slot.key];
  }
  return { value, native: { blockType, fields } };
}

/**
 * Put allowlisted private fields back into a block of the same native type.
 * Paths outside the allowlist, or whose container no longer exists, are ignored:
 * replay never adds structure. Returns a copy; never mutates its input.
 */
export function mergeNativeFields(block: Json, native: NativeReplayFields): Json {
  if (String(block.type ?? "") !== native.blockType) return block;
  const value = structuredClone(block);
  for (const [path, field] of Object.entries(native.fields)) {
    const slot = isPrivateNativePath(native.blockType, path) ? parentOf(value, path) : undefined;
    if (slot) slot.parent[slot.key] = field;
  }
  return value;
}

/** The native block a canonical part replays as (text citations, opaque blocks). */
export function nativeBlockOf(part: ContentPart): Json | undefined {
  if (part.type === "text") return { type: ANTHROPIC_REPLAY.TEXT_BLOCK_TYPE, ...(part.citations ? { citations: part.citations } : {}) };
  if (part.type === "opaque" && part.family === "anthropic" && isObject(part.value) && !Array.isArray(part.value)) return part.value as Json;
  return undefined;
}

function isValidNative(part: ContentPart, native: NativeReplayFields): boolean {
  const block = nativeBlockOf(part);
  if (!block || !isObject(native.fields) || String(block.type ?? "") !== native.blockType) return false;
  const entries = Object.entries(native.fields);
  return entries.length > 0 && entries.every(([path, field]) =>
    typeof field === "string" && isPrivateNativePath(native.blockType, path) && parentOf(block, path) !== undefined);
}

/** Step 3: one owned replay is natively valid on one part for this protocol. */
function isValidReplay(part: ContentPart, replay: PartReplay): boolean {
  switch (replay.kind) {
    case "anthropic_signature":
      // An empty signature is still replay data (MERGE-NOTES rule).
      return part.type === "reasoning" && typeof replay.signature === "string";
    case "anthropic_redacted":
      return part.type === "reasoning" && part.text === "" && typeof replay.data === "string" && replay.data !== "";
    case "anthropic_native":
      return isValidNative(part, replay.fields);
    default:
      return false;
  }
}

/** The pi-ai Anthropic tool-id rule: invalid characters become `_`, at most 64. */
export function normalizeAnthropicToolId(id: string): string {
  return id.replace(ANTHROPIC_REPLAY.TOOL_ID_INVALID_CHARS, ANTHROPIC_REPLAY.TOOL_ID_REPLACEMENT)
    .slice(0, ANTHROPIC_REPLAY.MAX_TOOL_ID_LENGTH);
}

export const ANTHROPIC_REPLAY_RULES: ProtocolReplayRules = Object.freeze({
  protocol: "anthropic",
  isValidReplay,
  prefixBound: true,
  normalizeToolId: normalizeAnthropicToolId,
  maxToolIdLength: ANTHROPIC_REPLAY.MAX_TOOL_ID_LENGTH,
  foreignReasoningFirst: true,
  needsDummySignature: () => false,
  isReplayRejection: (status: number, message: string) =>
    status === ANTHROPIC_REPLAY.REPLAY_REJECTION_STATUS && ANTHROPIC_REPLAY.REPLAY_REJECTION_PATTERNS.some(pattern => pattern.test(message)),
});
