// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/openai-responses-shared.js (normalizeIdPart, the call-id normalizer) (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.). Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.
import type { ContentPart } from "../../ir/content";
import type { PartReplay, ResponsesReplayItemKind } from "../../ir/producer";
import type { ProtocolReplayRules } from "../types";

/**
 * Replay rules of the OpenAI Responses upstream protocol (ARCH §4.2, §5.3).
 * Responses replay is one `responses_item` per canonical part: the native item
 * (reasoning, message or function call) the part came from, grouped so a
 * multi-part item is restored once. Pure: no I/O, no codec import.
 *
 * Group numbering (agreed with card C3): the codec emits a provisional group
 * key per upstream output item; the shared block accumulator / generation
 * stamp rewrites it to the canonical ordinal of the group's first member
 * (`groupedReplay` in core/ir/content.ts). The engine keys a group by
 * generation turn plus that number and validates it as a whole; it never
 * assumes the number equals a particular member's ordinal.
 */

export const RESPONSES_REPLAY = Object.freeze({
  /** pi-ai: OpenAI rejects item and call ids longer than 64 characters. */
  MAX_TOOL_ID_LENGTH: 64,
  /** Characters outside this class become {@link RESPONSES_REPLAY.ID_FILLER}. */
  ID_DISALLOWED: /[^a-zA-Z0-9_-]/g,
  ID_FILLER: "_",
  /** pi-ai strips the filler from the end of a normalized id. */
  TRAILING_FILLER: /_+$/,
  /** Replay validation failures: a 400, or a 404 for an item the upstream does
   * not hold (egress is `store:false`). */
  REJECTION_STATUSES: Object.freeze([400, 404]),
  /** Upstream wording of a rejected replayed item: an unknown/unpersisted item
   * id, encrypted content that does not verify, or an item sent without the
   * reasoning item it was generated with. */
  REJECTION_MESSAGE: /item with id .* not found|reasoning item .*not found|encrypted[_ ]content|without its required .*item/i,
  /** The canonical part kind each replay item kind can be bound to. */
  PART_OF_ITEM: Object.freeze({ reasoning: "reasoning", message: "text", function_call: "tool_use" }) as
    Readonly<Record<ResponsesReplayItemKind, ContentPart["type"]>>,
  /** Item kind whose replay may carry `encryptedContent`, `summary` and `content`. */
  REASONING_ITEM: "reasoning" as ResponsesReplayItemKind,
});

/**
 * A public tool handle normalized for a Responses upstream `call_id` (pi-ai
 * `normalizeIdPart`): disallowed characters become `_`, the id is cut to 64
 * characters and trailing `_` are removed. Modification: Hydrogen keeps the
 * native item id in the replay, never inside the call id, so pi-ai's composite
 * `{call_id}|{item_id}` form does not occur; collisions are the engine's.
 */
export function normalizeResponsesToolId(id: string): string {
  const R = RESPONSES_REPLAY;
  return id.replace(R.ID_DISALLOWED, R.ID_FILLER).slice(0, R.MAX_TOOL_ID_LENGTH).replace(R.TRAILING_FILLER, "");
}

const isPlainObject = (value: unknown): boolean => typeof value === "object" && value !== null && !Array.isArray(value);
const isOptionalList = (value: unknown): boolean => value === undefined || (Array.isArray(value) && value.every(isPlainObject));
const isOptionalText = (value: unknown): boolean => value === undefined || typeof value === "string";

/**
 * Owned `responses_item` replay is valid when the item kind matches the part
 * kind, the group is a canonical ordinal, an item id is a non-empty string, and
 * only a reasoning item carries encrypted content and native subparts (ordered
 * lists of objects). Group completeness is the engine's check.
 */
function isValidResponsesReplay(part: ContentPart, replay: PartReplay): boolean {
  if (replay.kind !== "responses_item") return false;
  const R = RESPONSES_REPLAY;
  if (!Object.hasOwn(R.PART_OF_ITEM, replay.itemKind) || R.PART_OF_ITEM[replay.itemKind] !== part.type) return false;
  if (!Number.isSafeInteger(replay.group) || replay.group < 0) return false;
  if (replay.itemId !== undefined && (typeof replay.itemId !== "string" || !replay.itemId)) return false;
  if (replay.itemKind !== R.REASONING_ITEM) {
    return replay.encryptedContent === undefined && replay.summary === undefined && replay.content === undefined;
  }
  return isOptionalText(replay.encryptedContent) && isOptionalList(replay.summary) && isOptionalList(replay.content);
}

export const RESPONSES_REPLAY_RULES: ProtocolReplayRules = Object.freeze({
  protocol: "openai_responses",
  isValidReplay: isValidResponsesReplay,
  prefixBound: false,
  normalizeToolId: normalizeResponsesToolId,
  maxToolIdLength: RESPONSES_REPLAY.MAX_TOOL_ID_LENGTH,
  foreignReasoningFirst: false,
  needsDummySignature: (): boolean => false,
  isReplayRejection: (status: number, message: string): boolean =>
    RESPONSES_REPLAY.REJECTION_STATUSES.includes(status) && RESPONSES_REPLAY.REJECTION_MESSAGE.test(message),
});
