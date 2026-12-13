import { createHash } from "node:crypto";
import type { Family } from "../ir/params";
import type { AnthropicVersion } from "./anthropicVersion";
import type { ParseOptions, Request, RequestData } from "../ir/request";
import type { Response } from "../ir/response";
import { BlockAccumulator, type BoundBlock, type ResponseData, type StreamContext, type StreamEvent } from "../ir/stream";
import { isPendingBinding, normalizeMessages, type ContentPart, type Message } from "../ir/content";
import type { CarrierRef, EnvelopeBinding } from "../envelope/types";
import type { ReplayEnvelope, RestoreReport } from "../envelope/restore";
import { guardToolArguments } from "../ir/toolArguments";
import { ENVELOPE_MARKERS } from "../envelope/markers";
import { isReservedId } from "../envelope/recognize";
import { genId } from "../../util/ids";

/**
 * Runtime registry of the format subclasses. The base Request/Response classes
 * dispatch across families (e.g. a response parsed from the egress format is
 * rendered into the ingress format) without statically importing the subclasses,
 * which would form an import cycle. Each format module self-registers at load;
 * `core/format/index.ts` imports every codec so the table is populated. A
 * family without a registered codec fails explicitly at dispatch.
 *
 * It is also the client delivery boundary of the replay pipeline (ARCH §4.1):
 * client parsing extracts carriers and restores provenance before anything
 * else sees the history, and every client rendering or stream replaces the
 * producer's native tool-call ids by short public handles (ARCH §5.1, §6.5,
 * §6.6). Native ids stay only inside the seal.
 */

export interface RequestClass {
  new (data: RequestData): Request;
  /** `opts.carriers` collects client carrier values (ARCH §6.4). */
  parse(body: Record<string, unknown>, version?: AnthropicVersion, opts?: ParseOptions): Request;
}

export interface ResponseClass {
  new (data: ResponseData): Response;
  parse(body: Record<string, unknown>): Response;
  parseStream(readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent>;
  serializeStream(events: AsyncGenerator<StreamEvent>, ctx: StreamContext): AsyncGenerator<string>;
  /** Google's default chunked JSON-array client stream (ARCH §8.1); only a
   * family that has one implements it. */
  serializeJsonArrayStream?(events: AsyncGenerator<StreamEvent>, ctx: StreamContext): AsyncGenerator<string>;
}

/** How a client stream is framed on the wire (ARCH §8.1): SSE for every
 * protocol, or Google's chunked JSON array (`:streamGenerateContent` without `alt=sse`). */
export const STREAM_FRAMING = Object.freeze({ SSE: "sse", JSON_ARRAY: "json_array" } as const);
export type StreamFraming = typeof STREAM_FRAMING[keyof typeof STREAM_FRAMING];

const requestClasses: Partial<Record<Family, RequestClass>> = {};
const responseClasses: Partial<Record<Family, ResponseClass>> = {};

export function registerFormat(family: Family, classes: { request: RequestClass; response: ResponseClass }): void {
  requestClasses[family] = classes.request;
  responseClasses[family] = classes.response;
}

function requestClass(family: Family): RequestClass {
  const c = requestClasses[family];
  if (!c) throw new Error(`no request format registered for "${family}"`);
  return c;
}

function responseClass(family: Family): ResponseClass {
  const c = responseClasses[family];
  if (!c) throw new Error(`no response format registered for "${family}"`);
  return c;
}

// --- client ingress: extract, then restore (ARCH §4.1 steps 1-2) -----------

/** The envelope reader and the authenticated client binding of one request.
 * A null binding never restores anything (ARCH §6.7). */
export interface IngressReplay {
  envelope: Pick<ReplayEnvelope, "restoreWithReport">;
  binding: EnvelopeBinding | null;
}

export interface ParsedClientRequest {
  request: Request;
  /** Content-free restore counters; absent when no envelope was supplied. */
  restore?: RestoreReport;
}

/**
 * Parse a client wire request. The codec removes every carrier from the model
 * input and reports the values; with `replay` they are authenticated and the
 * history gets its original producers back, once, before any later stage can
 * reshape it. Without `replay` (bench, internal parses) the values are only
 * discarded.
 */
export function parseClientRequest(family: Family, body: Record<string, unknown>, version?: AnthropicVersion,
  replay?: IngressReplay): ParsedClientRequest {
  const carriers: CarrierRef[] = [];
  // Restore runs on the raw wire messages the carrier runs count, before any
  // same-role merge (ARCH §2.6); normalization follows.
  const parsed = requestClass(family).parse(body, version, { carriers, raw: true });
  const raw = withoutReservedIds(parsed.messages);
  const restored = replay ? replay.envelope.restoreWithReport(raw, carriers, replay.binding) : undefined;
  const request = buildRequest(family, { ...parsed.data(), messages: normalizeMessages(restored?.messages ?? raw) });
  return restored ? { request, restore: restored.report } : { request };
}

/** Deterministic short tool id for a reserved `hy2_` one (ARCH §0.2, §11.4):
 * the same input always maps to the same output, so a call and every result
 * referencing it stay paired. */
export function replacementToolId(id: string): string {
  return digestId(ENVELOPE_MARKERS.REPLACEMENT_TOOL_ID_PREFIX, id, ENVELOPE_MARKERS.REPLACEMENT_TOOL_ID_HASH_CHARS);
}

/** A reserved `hy2_` call id is never issued and never forwarded (ARCH §11.4):
 * the call and every result referencing it get the same deterministic short id. */
function withoutReservedIds(messages: Message[]): Message[] {
  const id = (value: string): string => isReservedId(value) ? replacementToolId(value) : value;
  return messages.map(m => ({ ...m, content: m.content.map(p =>
    p.type === "tool_use" ? { ...p, id: id(p.id) } : p.type === "tool_result" ? { ...p, toolUseId: id(p.toolUseId) } : p) }));
}

/** Parse a client wire request into a canonical Request (no restore). */
export function parseRequest(family: Family, body: Record<string, unknown>, version?: AnthropicVersion): Request {
  return parseClientRequest(family, body, version).request;
}

/** Build an egress Request of `family` from canonical data (for sending upstream). */
export function buildRequest(family: Family, data: RequestData): Request {
  return new (requestClass(family))(data);
}

/** Parse an upstream wire response into a canonical Response. */
export function parseResponse(family: Family, body: Record<string, unknown>): Response {
  return responseClass(family).parse(body);
}

// --- short public tool-call handles (ARCH §5.1, §6.5, §6.6) ----------------

/** Form of a public tool-call handle: prefix plus the leading hex characters of
 * the SHA-256 of the producer's id (28 characters, within every target's id
 * rules and the 40-character public-id budget). Deterministic, so a buffered
 * render and a live stream of the same generation show the same handle. */
export const PUBLIC_CALL_ID = Object.freeze({
  PREFIX: "hyc_",
  HASH: "sha256",
  HASH_CHARS: 24,
  ENCODING: "hex",
});

/** `prefix` plus the leading `hashChars` hex characters of the SHA-256 of
 * `value`: the one short-id form shared by public call handles and reserved-id
 * replacements (each keeps its own prefix and length). */
function digestId(prefix: string, value: string, hashChars: number): string {
  return prefix + createHash(PUBLIC_CALL_ID.HASH).update(value).digest(PUBLIC_CALL_ID.ENCODING).slice(0, hashChars);
}

const PUBLIC_CALL_ID_FORM = new RegExp(`^${PUBLIC_CALL_ID.PREFIX}[0-9a-f]{${PUBLIC_CALL_ID.HASH_CHARS}}$`);

/** The short public handle of a producer's call id; a handle maps to itself. */
export function publicCallId(id: string): string {
  return PUBLIC_CALL_ID_FORM.test(id) ? id : digestId(PUBLIC_CALL_ID.PREFIX, id, PUBLIC_CALL_ID.HASH_CHARS);
}

/** A client call of a generation: produced upstream, neither provider- nor Hydrogen-executed. */
function isClientCall(part: ContentPart): part is Extract<ContentPart, { type: "tool_use" }> {
  return part.type === "tool_use" && !part.serverTool && !part.hydrogenTool;
}

/** A stamped call still showing its producer's id gets its public handle; the
 * native id stays in `binding.call.nativeId` (sealed, never shown). */
function publicCall<P extends ContentPart>(part: P): P {
  if (!isClientCall(part) || !part.binding?.call || isPendingBinding(part.binding) || part.binding.call.publicId !== part.id) return part;
  const id = publicCallId(part.id);
  return { ...part, id, binding: { ...part.binding, call: { ...part.binding.call, publicId: id } } };
}

/**
 * Public handle <-> native id of the calls one client stream shows. Live
 * events register the native ids they replace; a fabricated stream of a
 * stamped response is seeded from its bindings, since its events already carry
 * the handles.
 */
export class PublicCallIds {
  private readonly natives = new Map<string, string>();

  constructor(content: readonly ContentPart[] = []) {
    for (const part of content) {
      const call = isClientCall(part) ? part.binding?.call : undefined;
      if (call?.nativeId !== undefined) this.natives.set(call.publicId, call.nativeId);
    }
  }

  /** The handle shown for `id`, remembering the native id it replaces. */
  publicOf(id: string): string {
    const handle = publicCallId(id);
    if (handle !== id) this.natives.set(handle, id);
    return handle;
  }

  /** The native id behind a shown handle (the id itself when unknown). */
  nativeOf(id: string): string {
    return this.natives.get(id) ?? id;
  }

  /** The event with a shown call handle mapped back to its native id: what a
   * generation's accumulator binds, even for a fabricated stream of a response
   * that already shows handles. */
  nativeEvent(ev: StreamEvent): StreamEvent {
    return mapCallEvent(ev, id => this.nativeOf(id));
  }
}

/** The event with its client call id mapped by `map`. */
function mapCallEvent(ev: StreamEvent, map: (id: string) => string): StreamEvent {
  if (ev.type === "tool_start") return { ...ev, id: map(ev.id) };
  if (ev.type === "content_part" && isClientCall(ev.part)) return { ...ev, part: { ...ev.part, id: map(ev.part.id) } };
  return ev;
}

/** Shows handles to the serializer while the generation's accumulator binds the
 * native ids it must seal: each finalized call is then shown by its handle with
 * `call = {publicId: handle, nativeId}`. */
class PublicCallBlocks extends BlockAccumulator {
  constructor(private readonly inner: BlockAccumulator, private readonly calls: PublicCallIds) {
    super(() => undefined);
  }

  override accept(ev: StreamEvent): BoundBlock[] {
    return this.inner.accept(this.calls.nativeEvent(ev)).map(block => {
      const part = publicCall({ ...block.part, binding: block.binding });
      const { binding, ...shown } = part;
      return { part: shown as BoundBlock["part"], binding: binding! };
    });
  }

  override retainedOrdinals(): number[] {
    return this.inner.retainedOrdinals();
  }
}

async function* publicEvents(events: AsyncGenerator<StreamEvent>, calls: PublicCallIds): AsyncGenerator<StreamEvent> {
  for await (const ev of events) yield mapCallEvent(ev, id => calls.publicOf(id));
}

/** Prefix of the local response id each client wire shows (ARCH §6.6: never
 * the upstream response id). */
export const LOCAL_RESPONSE_ID_PREFIX: Readonly<Record<Family, string>> = Object.freeze({
  openai_completion: "chatcmpl", anthropic: "msg", openai_responses: "resp", google_generative_ai: "resp",
});

/** A fresh local response id for a client of `family`. */
export function localResponseId(family: Family): string {
  return genId(LOCAL_RESPONSE_ID_PREFIX[family]);
}

/** The client's events: the stream start carries a local response id. */
async function* localResponseEvents(events: AsyncGenerator<StreamEvent>, family: Family): AsyncGenerator<StreamEvent> {
  for await (const ev of events) yield ev.type === "start" ? { ...ev, id: localResponseId(family) } : ev;
}

/** Build a Response of `family` from canonical data (for rendering to a client).
 * Stamped calls show their public handles. */
export function buildResponse(family: Family, data: ResponseData): Response {
  return new (responseClass(family))({ ...data, content: data.content.map(publicCall) });
}

/** Parse an upstream SSE stream (of `family`) into canonical events. */
export function parseStream(family: Family, readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent> {
  return guardToolArguments(responseClass(family).parseStream(readable));
}

/** Serialize canonical events into a client stream (of `family`; SSE unless
 * `framing` selects Google's JSON array). With a
 * generation context (`ctx.blocks`) client calls show public handles, like a
 * stamped buffered render; `calls` seeds the natives of a fabricated stream. */
export function serializeStream(
  family: Family,
  events: AsyncGenerator<StreamEvent>,
  ctx: StreamContext,
  calls: PublicCallIds = new PublicCallIds(),
  framing: StreamFraming = STREAM_FRAMING.SSE,
): AsyncGenerator<string> {
  const serialize = streamSerializer(family, framing);
  const local = localResponseEvents(events, family);
  if (!ctx.blocks) return serialize(local, ctx);
  return serialize(publicEvents(local, calls), { ...ctx, blocks: new PublicCallBlocks(ctx.blocks, calls) });
}

/** The one framing selection point: a family without the requested framing fails explicitly. */
function streamSerializer(family: Family, framing: StreamFraming): ResponseClass["serializeStream"] {
  const c = responseClass(family);
  if (framing === STREAM_FRAMING.SSE) return c.serializeStream.bind(c);
  if (!c.serializeJsonArrayStream) throw new Error(`no ${framing} stream format registered for "${family}"`);
  return c.serializeJsonArrayStream.bind(c);
}