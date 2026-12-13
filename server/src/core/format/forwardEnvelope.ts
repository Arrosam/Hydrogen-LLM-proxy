import { createHash } from "node:crypto";
import type { Family } from "../ir/params";
import { ENVELOPE_MARKERS as M } from "../envelope/markers";

/**
 * Forward compatibility (2.3.2, ARCH §11.4): remove the protocol-mode rewrite's
 * client envelopes from the slots a 2.3.x client protocol echoes, before the
 * request is parsed, so a rollback never forwards Hydrogen-sealed bytes or
 * reserved ids upstream. Recognition is by marker only: nothing is decrypted
 * and no key is read, so a forged marker can only remove the sender's own data.
 * Copy-on-write: a body without envelopes is returned as the same object, and
 * the caller's body is never mutated.
 */

type Json = Record<string, unknown>;
/** Returns the replacement item, the same item when unchanged, or null to drop it. */
type ItemRule = (item: Json) => Json | null;

/** Wire names of the echoed slots this module inspects. */
const WIRE = {
  messages: "messages",
  content: "content",
  input: "input",
  anthropic: { thinking: "thinking", redacted: "redacted_thinking", toolUse: "tool_use", toolResult: "tool_result",
    signature: "signature", data: "data", id: "id", toolUseId: "tool_use_id" },
  chat: { details: "reasoning_details", toolCalls: "tool_calls", data: "data", format: "format", id: "id", toolCallId: "tool_call_id" },
  responses: { reasoning: "reasoning", functionCall: "function_call", message: "message", defaultType: "message",
    encrypted: "encrypted_content", id: "id" },
} as const;

const BASE64_PREFIX = /^[A-Za-z0-9+/]+={0,2}$/;
/** Encoded characters inspected: the padded base64 quantum covering the magic. */
const MAGIC_CHARS = Math.ceil(M.MAGIC.length / 3) * 4;
/** Fewest characters that still decode every magic byte (an unpadded or truncated tail). */
const MAGIC_MIN_CHARS = Math.ceil((M.MAGIC.length * 4) / 3);
const HASH = { algorithm: "sha256", encoding: "hex", magicEncoding: "latin1" } as const;

/** Standard base64 whose decoded bytes start with the magic. Only the bounded
 * prefix is inspected, so truncated, oversize or corrupted tails still match. */
export function isEnvelopeValue(value: unknown): boolean {
  if (typeof value !== "string") return false;
  const head = value.slice(0, MAGIC_CHARS);
  if (head.length < MAGIC_MIN_CHARS || !BASE64_PREFIX.test(head)) return false;
  return Buffer.from(head, "base64").subarray(0, M.MAGIC.length).toString(HASH.magicEncoding) === M.MAGIC;
}

/** A reserved `hy2_` id, optionally after one Responses item-id prefix. */
export function isReservedId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const wrapper = M.ID_WRAPPER_PREFIXES.find(prefix => value.startsWith(prefix + M.ID_PREFIX));
  return value.startsWith(M.ID_PREFIX, wrapper?.length ?? 0);
}

/** Deterministic short tool id for a reserved one; the same input always maps to
 * the same output, so a call and every result referencing it stay paired. */
export function replacementToolId(id: string): string {
  const digest = createHash(HASH.algorithm).update(id, "utf8").digest(HASH.encoding);
  return M.REPLACEMENT_TOOL_ID_PREFIX + digest.slice(0, M.REPLACEMENT_TOOL_ID_HASH_CHARS);
}

function isObject(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Set (or, for undefined, delete) one key, returning `obj` itself when nothing changes. */
function patch(obj: Json, key: string, value: unknown): Json {
  if (obj[key] === value) return obj;
  const out = { ...obj };
  if (value === undefined) delete out[key];
  else out[key] = value;
  return out;
}

/** Apply `rule` to the object entries of `obj[key]`. An array emptied by the
 * rule is removed when `dropEmptied`. Unchanged input is returned as is. */
function mapList(obj: Json, key: string, rule: ItemRule, dropEmptied = false): Json {
  const list = obj[key];
  if (!Array.isArray(list)) return obj;
  const out: unknown[] = [];
  for (const item of list) {
    const next = isObject(item) ? rule(item) : item;
    if (next !== null || !isObject(item)) out.push(next);
  }
  if (out.length === list.length && out.every((item, i) => item === list[i])) return obj;
  return patch(obj, key, dropEmptied && out.length === 0 ? undefined : out);
}

function replaceIdField(obj: Json, key: string): Json {
  const id = obj[key];
  return isReservedId(id) ? patch(obj, key, replacementToolId(id)) : obj;
}

/** Apply `rule` to `obj[key]`; null when the rule empties a list that had
 * entries (a message left with no content is invalid upstream). */
function mapOrDrop(obj: Json, key: string, rule: ItemRule): Json | null {
  const next = mapList(obj, key, rule, true);
  return next !== obj && next[key] === undefined ? null : next;
}

const A = WIRE.anthropic;
function anthropicBlock(block: Json): Json | null {
  switch (block.type) {
    // The envelope owns the whole block. Readable thinking is dropped with it: an
    // unsigned thinking block is invalid on first-party Anthropic ("signature:
    // Field required"), and 2.3.x has no per-provider replay policy.
    case A.redacted: return isEnvelopeValue(block[A.data]) ? null : block;
    case A.thinking: return isEnvelopeValue(block[A.signature]) ? null : block;
    case A.toolUse: return replaceIdField(block, A.id);
    case A.toolResult: return replaceIdField(block, A.toolUseId);
    default: return block;
  }
}

const C = WIRE.chat;
function chatDetail(detail: Json): Json | null {
  return isEnvelopeValue(detail[C.data]) || detail[C.format] === M.CHAT_DETAIL_FORMAT ? null : detail;
}
function chatMessage(message: Json): Json {
  const stripped = mapList(message, C.details, chatDetail, true);
  return replaceIdField(mapList(stripped, C.toolCalls, call => replaceIdField(call, C.id)), C.toolCallId);
}

const R = WIRE.responses;
function responsesItem(item: Json): Json | null {
  switch (item.type ?? R.defaultType) {
    // Removed whole even with a readable summary: without encrypted_content the
    // item is unsigned thinking on an Anthropic upstream and an unresolvable
    // item id on a store:false OpenAI upstream.
    case R.reasoning: return isEnvelopeValue(item[R.encrypted]) ? null : item;
    // call_id is never an envelope and is untouched.
    case R.functionCall:
    case R.message: return isReservedId(item[R.id]) ? patch(item, R.id, undefined) : item;
    default: return item;
  }
}

const STRIPPERS: Record<Family, (body: Json) => Json> = {
  // A turn emptied by the strip is removed, as normalizeMessages already does
  // for the other families; Anthropic combines the consecutive same-role turns.
  anthropic: body => mapList(body, WIRE.messages, message => mapOrDrop(message, WIRE.content, anthropicBlock)),
  openai_completion: body => mapList(body, WIRE.messages, chatMessage),
  openai_responses: body => mapList(body, WIRE.input, responsesItem),
  // No 2.3.x client speaks Google and no Google parser is registered yet; the
  // rewrite's Google ingress restores carriers instead of stripping them (C9).
  google_generative_ai: body => body,
};

/** Remove or replace forward-format envelopes in `family`'s echoed slots. */
export function stripForwardEnvelopes(family: Family, body: Json): Json {
  return STRIPPERS[family](body);
}
