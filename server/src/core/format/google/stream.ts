// Chunk -> event rules adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-generative-ai.js
// (stream loop: block switching, call id synthesis, usage) and dist/api/google-shared.js
// (mapStopReason) (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.).
// Modified for Hydrogen (content_filter stop, raw REST SSE / JSON array, per-part replay).
// See THIRD_PARTY_NOTICES.md.
import { StringDecoder } from "node:string_decoder";
import { genId, nowSeconds } from "../../../util/ids";
import { isRedactedReasoning, type BindablePart, type StopReason } from "../../ir/content";
import type { PartReplay } from "../../ir/producer";
import { frameData, parseSSE, safeParseJson, type BoundBlock, type StreamContext, type StreamEvent } from "../../ir/stream";
import { MAX_SSE_FRAME_BYTES, MalformedStreamError, UpstreamStreamError } from "../../ir/toolArguments";
import type { Usage } from "../../ir/usage";
import type { ClientReplaySealer } from "../../envelope/types";
import type { BlockAccumulator } from "../../ir/stream";
import { assertStreamFamily, num, numOrUndef, safeJsonParse, strOrUndef } from "../wire";
import { googleErrorEvent, stoppedEvent } from "./errors";
import {
  GOOGLE_PART, isRecord, isTextPart, isThinkingPart, modelPart, partsOf, sealedParts, signatureOf, tailPart, withoutSignature,
  type GooglePart,
} from "./parts";

/** Fixed values of the Google stream codec (ARCH §5.4, §6.3). */
export const GOOGLE_STREAM = Object.freeze({
  STOP: "STOP",
  MAX_TOKENS: "MAX_TOKENS",
  CONTENT_FILTER: new Set(["SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY",
    "IMAGE_PROHIBITED_CONTENT", "IMAGE_RECITATION", "IMAGE_OTHER"]),
  MALFORMED: new Set(["MALFORMED_FUNCTION_CALL", "UNEXPECTED_TOOL_CALL", "TOO_MANY_TOOL_CALLS"]),
  /** Canonical stop -> client `finishReason`; anything unlisted is STOP. */
  TO_CLIENT: Object.freeze({ length: "MAX_TOKENS", content_filter: "SAFETY" }) as Readonly<Partial<Record<NonNullable<StopReason>, string>>>,
  RESPONSE_ID_PREFIX: "resp",
  CALL_ID_PREFIX: "call",
  CANDIDATE_INDEX: 0,
  SSE_DATA: "data: ",
  SSE_END: "\n\n",
  ARRAY_OPEN: "[",
  ARRAY_SEPARATOR: ",\n",
  ARRAY_CLOSE: "]",
  EMPTY_ARRAY: "[]",
  /** JSON-array stream syntax outside an element. */
  OBJECT_OPEN: "{",
  OBJECT_CLOSE: "}",
  LIST_OPEN: "[",
  LIST_CLOSE: "]",
  QUOTE: "\"",
  ESCAPE: "\\",
  ELEMENT_SEPARATOR: ",",
  WHITESPACE: /\s/,
  /** Nesting depth of a top-level array element's own braces. */
  ELEMENT_DEPTH: 2,
  ARRAY_DEPTH: 1,
  MALFORMED_MESSAGE: "Upstream sent a malformed stream frame",
  OVERSIZE_MESSAGE: "Upstream stream element exceeds the 25 MiB limit",
});

/** A Google client stream context: `includeThoughts:false` (Google ingress,
 * ARCH §5.4) hides readable thought parts while their sealed records still
 * travel as companions. */
export interface GoogleStreamContext extends StreamContext {
  includeThoughts?: boolean;
}

const signatureReplay = (thoughtSignature: string): PartReplay => ({ kind: "google_signature", thoughtSignature });

// --- usage ---------------------------------------------------------------

/** Canonical usage of a cumulative `usageMetadata` (inclusive prompt count). */
export function usageOf(meta: Record<string, unknown>): Usage {
  const promptTokens = num(meta.promptTokenCount) + num(meta.toolUsePromptTokenCount);
  const thoughts = numOrUndef(meta.thoughtsTokenCount);
  const completionTokens = num(meta.candidatesTokenCount) + (thoughts ?? 0);
  const cached = numOrUndef(meta.cachedContentTokenCount);
  return {
    promptTokens, completionTokens, totalTokens: numOrUndef(meta.totalTokenCount) ?? promptTokens + completionTokens,
    ...(cached !== undefined ? { cachedInputTokens: cached } : {}), ...(thoughts !== undefined ? { reasoningTokens: thoughts } : {}),
  };
}

/** The client `usageMetadata` of canonical usage (candidates exclude thoughts). */
export function renderUsage(usage: Usage): Record<string, unknown> {
  const thoughts = usage.reasoningTokens;
  return {
    promptTokenCount: usage.promptTokens, candidatesTokenCount: usage.completionTokens - (thoughts ?? 0), totalTokenCount: usage.totalTokens,
    ...(usage.cachedInputTokens !== undefined ? { cachedContentTokenCount: usage.cachedInputTokens } : {}),
    ...(thoughts !== undefined ? { thoughtsTokenCount: thoughts } : {}),
  };
}

/** The client `finishReason` of a canonical stop. */
export function clientFinishReason(stop: StopReason): string {
  return (stop && GOOGLE_STREAM.TO_CLIENT[stop]) || GOOGLE_STREAM.STOP;
}

// --- upstream: parts -> canonical events --------------------------------

/**
 * Block addressing of ONE upstream generation (ARCH §5.4 "Streaming"). Each
 * thought/text block, call and native part gets the next canonical index (the
 * shared namespace the assembler relies on). Only a true delta -- the first part
 * of a frame, of the open block's kind -- extends an open block; distinct parts
 * of one frame stay distinct. A signature closes its block (signature-only
 * tails close the matching open block), so a later signed part never
 * overwrites a signed sibling. A kind change, call or native part closes too.
 */
class UpstreamBlocks {
  private next = 0;
  private open?: { thought: boolean; index: number };
  private readonly callIds = new Set<string>();
  sawCall = false;

  /** Events of one frame's parts (a buffered body is one frame). */
  *frame(parts: readonly GooglePart[]): Generator<StreamEvent> {
    for (const [position, part] of parts.entries()) yield* this.part(part, position === 0);
  }

  /** Stop event of the open block, with the signature that closes it. */
  *close(signature?: string): Generator<StreamEvent> {
    if (!this.open) return;
    const { thought, index } = this.open;
    this.open = undefined;
    const replay = signature !== undefined ? { replay: signatureReplay(signature) } : {};
    yield thought ? { type: "reasoning_stop", index, ...replay } : { type: "text_stop", index, ...replay };
  }

  private *part(part: GooglePart, continues: boolean): Generator<StreamEvent> {
    const signature = signatureOf(part);
    const call = part[GOOGLE_PART.FUNCTION_CALL];
    if (isRecord(call)) { yield* this.close(); yield* this.call(call, signature); return; }
    if (isTextPart(part)) { yield* this.text(part[GOOGLE_PART.TEXT] as string, isThinkingPart(part), signature, continues); return; }
    const value = withoutSignature(part);
    if (Object.keys(value).length === 0) {
      // A bare signature part: the tail of whatever block is open.
      if (signature !== undefined) yield* this.tail(signature, this.open?.thought ?? false);
      return;
    }
    yield* this.close();
    yield { type: "content_part", index: this.next++, part: { type: "opaque", family: GOOGLE_PART.FAMILY, value },
      ...(signature !== undefined ? { replay: signatureReplay(signature) } : {}) };
  }

  private *start(thought: boolean): Generator<StreamEvent> {
    const index = this.next++;
    this.open = { thought, index };
    yield thought ? { type: "reasoning_start", index } : { type: "text_start", index };
  }

  private *text(text: string, thought: boolean, signature: string | undefined, continues: boolean): Generator<StreamEvent> {
    if (!text) {
      if (signature !== undefined) yield* this.tail(signature, thought);
      return;
    }
    if (!continues || this.open?.thought !== thought) {
      yield* this.close();
      yield* this.start(thought);
    }
    const index = this.open!.index;
    yield thought ? { type: "reasoning_delta", index, text } : { type: "text_delta", index, text };
    if (signature !== undefined) yield* this.close(signature);
  }

  /** An empty signed part closes the open block of its kind, else stands alone. */
  private *tail(signature: string, thought: boolean): Generator<StreamEvent> {
    if (this.open?.thought !== thought) {
      yield* this.close();
      yield* this.start(thought);
    }
    yield* this.close(signature);
  }

  /** A call arrives whole: start, its arguments, stop with the signature. A
   * missing or repeated id gets a synthesized one (pi-ai). */
  private *call(call: Record<string, unknown>, signature: string | undefined): Generator<StreamEvent> {
    this.sawCall = true;
    const provided = strOrUndef(call.id);
    const id = provided !== undefined && !this.callIds.has(provided) ? provided : genId(GOOGLE_STREAM.CALL_ID_PREFIX);
    this.callIds.add(id);
    const index = this.next++;
    yield { type: "tool_start", index, id, name: String(call.name ?? ""), family: GOOGLE_PART.FAMILY };
    yield { type: "tool_args_delta", index, delta: JSON.stringify(call.args ?? {}) };
    yield { type: "tool_stop", index, ...(signature !== undefined ? { replay: signatureReplay(signature) } : {}) };
  }
}

/**
 * Canonical events of ONE upstream generation, fed chunk by chunk (a buffered
 * body is one chunk). `end` closes it: open blocks close only after a finish
 * reason; EOF without one is a truncated stream.
 */
export class UpstreamChunks {
  private readonly blocks = new UpstreamBlocks();
  private started = false;
  private terminated = false;
  private stopReason: StopReason = null;
  private usage: Usage | undefined;
  /** A terminal failure event was emitted; nothing may follow it. */
  failed = false;

  *chunk(chunk: Record<string, unknown>): Generator<StreamEvent> {
    if (this.failed) return;
    if (chunk.error != null) { this.failed = true; yield googleErrorEvent(chunk.error, this.usage); return; }
    if (!this.started) {
      this.started = true;
      yield { type: "start", id: strOrUndef(chunk.responseId) ?? genId(GOOGLE_STREAM.RESPONSE_ID_PREFIX),
        model: String(chunk.modelVersion ?? ""), created: nowSeconds() };
    }
    const candidates = Array.isArray(chunk.candidates) ? chunk.candidates : [];
    const candidate = isRecord(candidates[GOOGLE_STREAM.CANDIDATE_INDEX]) ? candidates[GOOGLE_STREAM.CANDIDATE_INDEX] as Record<string, unknown> : undefined;
    if (candidate) yield* this.blocks.frame(partsOf(candidate.content));
    if (isRecord(chunk.usageMetadata)) {
      this.usage = usageOf(chunk.usageMetadata);
      yield { type: "usage", usage: this.usage };
    }
    const reason = strOrUndef(candidate?.finishReason);
    if (reason !== undefined) yield* this.finishReason(reason);
    else if (!candidate && isRecord(chunk.promptFeedback) && chunk.promptFeedback.blockReason != null) {
      // A blocked prompt has no candidate: a content-filter stop with no content.
      this.stopReason = "content_filter";
      this.terminated = true;
    }
  }

  private *finishReason(reason: string): Generator<StreamEvent> {
    const S = GOOGLE_STREAM;
    if (reason === S.STOP || reason === S.MAX_TOKENS || S.CONTENT_FILTER.has(reason)) {
      this.stopReason = reason === S.STOP ? "stop" : reason === S.MAX_TOKENS ? "length" : "content_filter";
      this.terminated = true;
      return;
    }
    this.failed = true;
    yield stoppedEvent(reason, S.MALFORMED.has(reason), this.usage);
  }

  /** Close the generation: stops of open blocks and the finish event. */
  *end(): Generator<StreamEvent> {
    if (this.failed) return;
    if (!this.terminated) { yield { type: "finish", stopReason: null, usage: this.usage, incomplete: true }; return; }
    yield* this.blocks.close();
    const stopReason = this.stopReason === "stop" && this.blocks.sawCall ? "tool_use" : this.stopReason;
    yield { type: "finish", stopReason, usage: this.usage };
  }
}

// --- upstream wire: SSE (alt=sse) or chunked JSON array -------------------

/** Re-yield the already read head chunks, then the rest of the stream. */
async function* chained(head: readonly (Buffer | string)[], rest: AsyncIterator<Buffer | string>): AsyncGenerator<Buffer | string> {
  yield* head;
  for (let r = await rest.next(); !r.done; r = await rest.next()) yield r.value;
}

/** The elements of a streamed top-level JSON array of objects, each parsed as
 * soon as it closes. Bounded per element; an unclosed array simply ends. */
async function* arrayElements(readable: AsyncIterable<Buffer | string>): AsyncGenerator<Record<string, unknown>> {
  const S = GOOGLE_STREAM;
  const decoder = new StringDecoder("utf8");
  let depth = 0;
  let inString = false;
  let escaped = false;
  let pieces: string[] = [];
  let bytes = 0;
  const keep = (piece: string): void => {
    bytes += Buffer.byteLength(piece);
    if (bytes > MAX_SSE_FRAME_BYTES) throw new UpstreamStreamError(S.OVERSIZE_MESSAGE);
    pieces.push(piece);
  };
  function* consume(text: string): Generator<Record<string, unknown>> {
    let start = depth >= S.ELEMENT_DEPTH ? 0 : -1;
    for (let i = 0; i < text.length; i++) {
      const c = text[i]!;
      if (inString) {
        if (escaped) escaped = false;
        else if (c === S.ESCAPE) escaped = true;
        else if (c === S.QUOTE) inString = false;
        continue;
      }
      if (depth >= S.ELEMENT_DEPTH) {
        if (c === S.QUOTE) inString = true;
        else if (c === S.OBJECT_OPEN || c === S.LIST_OPEN) depth++;
        else if (c === S.OBJECT_CLOSE || c === S.LIST_CLOSE) {
          if (--depth > S.ARRAY_DEPTH) continue;
          keep(text.slice(start, i + 1));
          const element = safeParseJson(pieces.join(""));
          pieces = []; bytes = 0; start = -1;
          if (!isRecord(element)) throw new MalformedStreamError(S.MALFORMED_MESSAGE);
          yield element;
        }
        continue;
      }
      if (S.WHITESPACE.test(c) || depth === S.ARRAY_DEPTH && c === S.ELEMENT_SEPARATOR) continue;
      if (depth === 0 && c === S.LIST_OPEN) depth = S.ARRAY_DEPTH;
      else if (depth === S.ARRAY_DEPTH && c === S.OBJECT_OPEN) { depth = S.ELEMENT_DEPTH; start = i; }
      else if (depth === S.ARRAY_DEPTH && c === S.LIST_CLOSE) depth = -1;
      else throw new MalformedStreamError(S.MALFORMED_MESSAGE);
    }
    if (start >= 0) keep(text.slice(start));
  }
  for await (const chunk of readable) yield* consume(typeof chunk === "string" ? chunk : decoder.write(chunk));
  yield* consume(decoder.end());
}

/** The upstream's response chunks: `:streamGenerateContent?alt=sse` frames, or
 * Google's default chunked JSON array when the body opens with `[`. */
export async function* upstreamChunks(readable: AsyncIterable<Buffer | string>): AsyncGenerator<Record<string, unknown>> {
  const it = readable[Symbol.asyncIterator]();
  const head: (Buffer | string)[] = [];
  let first = "";
  while (!first) {
    const r = await it.next();
    if (r.done) return;
    head.push(r.value);
    first = (typeof r.value === "string" ? r.value : r.value.toString("latin1")).trimStart().charAt(0);
  }
  const body = chained(head, it);
  if (first === GOOGLE_STREAM.LIST_OPEN) { yield* arrayElements(body); return; }
  for await (const frame of parseSSE(body)) {
    const data = frameData(frame);
    if (data) yield data;
  }
}

/** Canonical events of an upstream Google stream (SSE or JSON array). */
export async function* parseGoogleStream(readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent> {
  const chunks = new UpstreamChunks();
  for await (const chunk of upstreamChunks(readable)) {
    yield* chunks.chunk(chunk);
    if (chunks.failed) return;
  }
  yield* chunks.end();
}

// --- client: canonical events -> response chunks ------------------------

type ClientChunk = Record<string, unknown>;

/** The generation's writer plus the shared accumulator, or undefined: render
 * unsealed, as before (no private bytes). */
function sealingOf(ctx: StreamContext): { sealer: ClientReplaySealer; blocks: BlockAccumulator } | undefined {
  return ctx.sealer && ctx.blocks ? { sealer: ctx.sealer, blocks: ctx.blocks } : undefined;
}

/** A call buffered until its stop: Google emits a functionCall whole. */
type PendingCall = { id: string; name: string; args: string[] };

function callPart(call: PendingCall): GooglePart {
  return modelPart({ type: "tool_use", id: call.id, name: call.name, input: safeJsonParse(call.args.join("") || "{}") }, true)!;
}

/**
 * The client chunks of one canonical stream (ARCH §6.3 "Google SSE / JSON
 * array"). Thought/text fragments stream as they arrive; each finalized block's
 * sealed values follow on a same-kind empty tail, a call is emitted whole at
 * its stop with its value, a native part carries its value directly; pending
 * companions and the end record precede the `finishReason` chunk. Returns
 * true only after a successful terminal chunk.
 */
async function* clientChunks(events: AsyncGenerator<StreamEvent>, ctx: GoogleStreamContext): AsyncGenerator<ClientChunk, boolean> {
  let id = genId(GOOGLE_STREAM.RESPONSE_ID_PREFIX);
  const show = ctx.includeThoughts !== false;
  const seal = sealingOf(ctx);
  const calls = new Map<number, PendingCall>();
  const chunk = (parts: GooglePart[], candidate: Record<string, unknown> = {}, top: Record<string, unknown> = {}): ClientChunk => ({
    candidates: [{ content: { role: GOOGLE_PART.ROLE_MODEL, parts }, ...candidate, index: GOOGLE_STREAM.CANDIDATE_INDEX }],
    ...top, modelVersion: ctx.model, responseId: id,
  });
  /** Parts of the blocks an event finalized, with their sealed values placed. */
  const placed = (bound: readonly BoundBlock[], complete: boolean): GooglePart[] => bound.flatMap(({ part, binding }) => {
    const values = seal!.sealer.closeBlock(part, binding);
    return sealedParts(publicCarrierPart(part, show, complete), values);
  });

  for await (const ev of events) {
    assertStreamFamily(ev, GOOGLE_PART.FAMILY);
    const bound = seal ? seal.blocks.accept(ev) : [];
    const parts: GooglePart[] = [];
    switch (ev.type) {
      case "start":
        id = ev.id || id;
        break;
      case "text_start":
        if (ev.part?.text) parts.push({ [GOOGLE_PART.TEXT]: ev.part.text });
        break;
      case "text_delta":
        if (ev.text) parts.push({ [GOOGLE_PART.TEXT]: ev.text });
        break;
      case "reasoning_delta":
        if (show && ev.text) parts.push({ [GOOGLE_PART.THOUGHT]: true, [GOOGLE_PART.TEXT]: ev.text });
        break;
      case "tool_start":
        calls.set(ev.index, { id: ev.id, name: ev.name, args: [] });
        break;
      case "tool_args_delta":
        calls.get(ev.index)?.args.push(ev.delta);
        break;
      case "tool_stop": {
        const call = calls.get(ev.index);
        calls.delete(ev.index);
        if (call && !bound.length) parts.push(callPart(call));
        break;
      }
      case "content_part":
        if (!bound.length) parts.push(...sealedParts(modelPart(ev.part, show), []));
        break;
      case "finish": {
        // A failed or truncated upstream never gets a terminal chunk: the
        // transport ends the stream as an error instead.
        if (ev.incomplete || ev.error) return false;
        // Unsealed, a call the stream never stopped is emitted unless the turn was truncated.
        const late = seal ? placed(bound, false) : ev.stopReason === "length" ? [] : [...calls.values()].map(callPart);
        const end = seal ? sealedParts(undefined, seal.sealer.finish(seal.blocks.retainedOrdinals())) : [];
        if (late.length || end.length) yield chunk([...late, ...end]);
        yield chunk([], { finishReason: clientFinishReason(ev.stopReason) }, ev.usage ? { usageMetadata: renderUsage(ev.usage) } : {});
        return true;
      }
    }
    if (seal) parts.push(...placed(bound, ev.type === "content_part" || ev.type === "tool_stop"));
    if (parts.length) yield chunk(parts);
  }
  return false;
}

/**
 * The public part a finalized block's first sealed value rides on: a whole
 * part for a block emitted complete (calls, native parts), else the same-kind
 * empty tail of a streamed thought/text block (hidden thoughts have none).
 */
function publicCarrierPart(part: BindablePart, show: boolean, complete: boolean): GooglePart | undefined {
  if (part.type === "reasoning" && !complete) return show && !isRedactedReasoning(part) ? tailPart(true) : undefined;
  if (part.type === "text" && !complete) return tailPart(false);
  return modelPart(part, show);
}

/** Drain a chunk generator, framing each chunk; `close` (if any) runs only
 * after a successful terminal chunk. */
async function* framed(chunks: AsyncGenerator<ClientChunk, boolean>, frame: (chunk: ClientChunk, first: boolean) => string,
  close?: (empty: boolean) => string): AsyncGenerator<string> {
  let first = true;
  for (let r = await chunks.next(); ; r = await chunks.next()) {
    if (r.done) { if (r.value && close) yield close(first); return; }
    yield frame(r.value, first);
    first = false;
  }
}

/** Client stream as SSE (`alt=sse`): one `data:` frame per chunk. */
export function serializeGoogleSse(events: AsyncGenerator<StreamEvent>, ctx: GoogleStreamContext): AsyncGenerator<string> {
  const S = GOOGLE_STREAM;
  return framed(clientChunks(events, ctx), chunk => S.SSE_DATA + JSON.stringify(chunk) + S.SSE_END);
}

/** Client stream as Google's default chunked JSON array (no `alt`). The array
 * is closed only after a successful terminal chunk. */
export function serializeGoogleJsonArray(events: AsyncGenerator<StreamEvent>, ctx: GoogleStreamContext): AsyncGenerator<string> {
  const S = GOOGLE_STREAM;
  return framed(clientChunks(events, ctx), (chunk, first) => (first ? S.ARRAY_OPEN : S.ARRAY_SEPARATOR) + JSON.stringify(chunk),
    empty => (empty ? S.EMPTY_ARRAY : S.ARRAY_CLOSE));
}
