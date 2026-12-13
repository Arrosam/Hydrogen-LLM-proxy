import { buildRequest, buildResponse, parseClientRequest, type IngressReplay } from "../core/format/registry";
import { isPendingBinding, normalizeMessages, type ContentPart, type Message } from "../core/ir/content";
import { ZERO_USAGE } from "../core/ir/usage";
import { LEGACY_V1 } from "../core/envelope/legacy";
import { applyThinkingFormat, type ThinkingFormat } from "../core/ir/thinkingFormat";

export type HistoryItem = Record<string, unknown>;

/** Data class of the private conversation history (ARCH §9.1). */
export const CONVERSATION_HISTORY = Object.freeze({
  /** Private item field holding the canonical snapshot; never public, never client-supplied. */
  CANONICAL_FIELD: "__hydrogenCanonicalMessages",
  /** Reasoning fields deleted by O5; without a v2 binding they prove nothing (D3). */
  LEGACY_REASONING_FIELDS: LEGACY_V1.PART_FIELDS,
  /** Placeholder model/service/id of the internal renders below; never public. */
  RENDER_NAME: "history",
});
const CANONICAL = CONVERSATION_HISTORY.CANONICAL_FIELD;
const RENDER_NAME = CONVERSATION_HISTORY.RENDER_NAME;

/**
 * Serialized-size ceiling for one conversation's replayed history, in bytes.
 *
 * This names the CONTEXT limit only. It is kept separate from the transport body
 * cap (core/upstream/body.ts), the SSE frame cap and the tool-argument cap. Those
 * are different rules that share the value 25 MiB today, so they keep their own
 * names and a change to one does not silently change another.
 */
export const MAX_HISTORY_CONTEXT_BYTES = 25 * 1024 * 1024;

/** History content wrapped in a Responses response: reuses the client renderer
 * and the public call handles of the delivery boundary (registry.buildResponse). */
function historyResponse(content: ContentPart[]) {
  return buildResponse("openai_responses", { id: RENDER_NAME, model: RENDER_NAME, created: 0, content, stopReason: "stop", usage: { ...ZERO_USAGE } });
}

/** The generation turn a part is bound to (none for unbound or pending parts). */
function boundTurn(part: ContentPart): string | undefined {
  return "binding" in part && part.binding && !isPendingBinding(part.binding) ? part.binding.turn : undefined;
}

/** A part as public wire items may show it: no binding and no legacy replay
 * field, so no native id, signature or encrypted byte reaches a public read. */
function publicPart(part: ContentPart): ContentPart {
  if (!("binding" in part) || !part.binding) return part;
  const shown: Record<string, unknown> = { ...part };
  delete shown.binding;
  for (const field of CONVERSATION_HISTORY.LEGACY_REASONING_FIELDS) delete shown[field];
  return shown as unknown as ContentPart;
}

/** The public wire items of one presented part. */
function publicItems(message: Message, part: ContentPart): HistoryItem[] {
  const { source: _source, ...shownMessage } = message;
  const shown = publicPart(part);
  let wire: HistoryItem[];
  if (shown.type === "reasoning") {
    wire = historyResponse([shown]).renderSelf(RENDER_NAME).output as HistoryItem[];
  } else {
    try { wire = buildRequest("openai_responses", { requestedService: RENDER_NAME, messages: [{ ...shownMessage, content: [shown] }], params: {}, stream: false }).render({ upstreamModel: RENDER_NAME }).input as HistoryItem[]; }
    catch { wire = []; } // A foreign opaque/file handle is still replayable canonically.
  }
  return wire.length ? wire : [{ type: "message", role: message.role, content: [] }];
}

/** A message's content as its client was shown it under `format` (ARCH §6.4,
 * §9.1); the content array itself when the presentation changes nothing. */
function presentedContent(message: Message, format: ThinkingFormat | undefined): ContentPart[] {
  if (message.role !== "assistant") return message.content;
  const presented = applyThinkingFormat(message.content, format);
  return presented.length === message.content.length && presented.every((part, i) => part === message.content[i]) ? message.content : presented;
}

/**
 * Public wire items are a presentation, never the source of truth for replay.
 * The private snapshot retains each part with its binding (ARCH §9.1); the
 * public fields show only what the service's thinking `format` delivered, never
 * reconstructed from unrestricted canonical reasoning.
 */
export function historyItems(messages: Message[], format?: ThinkingFormat): HistoryItem[] {
  return messages.flatMap(message => {
    const presented = presentedContent(message, format);
    const reshaped = presented !== message.content;
    const items: HistoryItem[] = presented.flatMap(part => publicItems(message, part).map((item, i) => ({ ...item,
      [CANONICAL]: !reshaped && i === 0 ? [{ ...message, content: [structuredClone(part)] }] : [] })));
    if (!message.anthropic && !reshaped) return items;
    // A native message (or one whose presentation merged or hid parts) is an
    // append-only boundary, not one message per public part. Retain it exactly
    // once so multi-block, hidden and empty turns replay intact.
    if (!items.length) items.push({ type: "message", role: message.role, content: [] });
    return items.map((item, i) => ({ ...item, [CANONICAL]: i === 0 ? [structuredClone(message)] : [] }));
  });
}
export function publicHistoryItem(item: HistoryItem): HistoryItem {
  const result = { ...item };
  delete result[CANONICAL];
  return result;
}

/** A history with its legacy replay fields removed, plus what changed. */
export interface LegacyFreeHistory {
  messages: Message[];
  rewritten: number;
  removed: number;
}

/** A reasoning part without a v2 binding: its legacy fields prove nothing. */
function unboundReasoning(part: ContentPart): part is Extract<ContentPart, { type: "reasoning" }> {
  return part.type === "reasoning" && !part.binding;
}

function hasLegacyField(part: object): boolean {
  return CONVERSATION_HISTORY.LEGACY_REASONING_FIELDS.some(field => Object.hasOwn(part, field));
}

/**
 * The D3 rule (ARCH §9.1 step 2): every reasoning part without a v2 binding
 * loses `origin`, `signature`, `itemId` and `redacted`; a redacted or empty one
 * is removed, any other becomes `{type:"reasoning", text}`. No `source` is
 * invented and every other field stays untouched. Bound (v2) parts are never
 * changed, so the rule is idempotent and safe on rows written by any version,
 * including rows written during a rollback after the migration marker was set
 * (they are normalized on load and on the next write). A message emptied only
 * by removals is dropped with them. Returns the input array itself when
 * nothing changed.
 */
export function withoutLegacyReplay(messages: Message[]): LegacyFreeHistory {
  let rewritten = 0, removed = 0;
  const result = messages.flatMap(message => {
    let changed = false;
    const content = message.content.flatMap((part): ContentPart[] => {
      if (!unboundReasoning(part)) return [part];
      if (part.redacted || !part.text) { removed++; changed = true; return []; }
      if (!hasLegacyField(part)) return [part];
      rewritten++; changed = true;
      return [{ type: "reasoning", text: part.text }];
    });
    if (!changed) return [message];
    return content.length ? [{ ...message, content }] : [];
  });
  return { messages: rewritten || removed ? result : messages, rewritten, removed };
}

/** Trusted, scoped private history as continuation input: legacy fields of
 * rows without v2 proof become text once (ARCH §9.1, D3). */
export function trustedHistory(messages: Message[]): Message[] {
  return withoutLegacyReplay(messages).messages;
}

/**
 * Canonical history of conversation items. Private snapshots are trusted
 * (they were written by this server under the owning key); public items a
 * client appended are parsed like client input, so their carriers restore only
 * under `replay` (the authenticated client binding) and never otherwise.
 */
export function historyMessages(items: HistoryItem[], replay?: IngressReplay): Message[] {
  const messages: Message[] = [];
  let legacy: HistoryItem[] = [];
  const flush = () => {
    if (legacy.length) messages.push(...parseClientRequest("openai_responses", { model: RENDER_NAME, input: legacy }, undefined, replay).request.messages);
    legacy = [];
  };
  for (const item of items) {
    if (Array.isArray(item[CANONICAL])) { flush(); messages.push(...structuredClone(item[CANONICAL] as Message[])); }
    else legacy.push(item);
  }
  flush();
  return normalizeMessages(trustedHistory(messages));
}

/** History as stored after a turn: each client call keeps the public handle its
 * client was shown (its native id stays in the binding), exactly as a sealed
 * carrier restores it, so a continuation's results match and projection
 * restores the native id only for the exact owner (ARCH §5, §6.4). */
export function storedHistory(messages: Message[]): Message[] {
  return messages.map(message => message.role === "assistant" ? { ...message, content: historyResponse(message.content).content } : message);
}

/**
 * New client input without the generations the scoped history already retains
 * (ARCH §9.1): an echoed authenticated generation is not added a second time.
 * Only bound parts are compared, by their random generation turn; unbound
 * client content is never matched by text.
 */
export function withoutRetainedGenerations(history: Message[], input: Message[]): Message[] {
  const retained = new Set(history.flatMap(message => message.content.flatMap(part => boundTurn(part) ?? [])));
  if (!retained.size) return input;
  return input.flatMap(message => {
    if (message.role !== "assistant") return [message];
    const content = message.content.filter(part => !retained.has(boundTurn(part) ?? ""));
    if (content.length === message.content.length) return [message];
    return content.length ? [{ ...message, content }] : [];
  });
}

export function hasPrivateHistoryField(item: HistoryItem): boolean {
  return Object.prototype.hasOwnProperty.call(item, CANONICAL);
}

/** Change only an existing trusted canonical snapshot. Public wire data never
 * establishes local tool execution state. */
export function withHistoryMessages(item: HistoryItem, messages: Message[]): HistoryItem {
  if (!hasPrivateHistoryField(item)) throw new Error("Conversation item has no private history");
  return { ...item, [CANONICAL]: structuredClone(messages) };
}

export function privateHistoryMessages(item: HistoryItem): Message[] {
  return Array.isArray(item[CANONICAL]) ? structuredClone(item[CANONICAL] as Message[]) : [];
}
