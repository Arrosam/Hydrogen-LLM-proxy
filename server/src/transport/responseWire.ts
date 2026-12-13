import { historyItems } from "../persistence/conversationHistory";
import type { Family } from "../core/format/family";
import { buildResponse, serializeStream, type PublicCallIds } from "../core/format/registry";
import { stampedBinding, type ContentPart, type Message } from "../core/ir/content";
import type { BlockBinding } from "../core/ir/producer";
import type { Response } from "../core/ir/response";
import { fabricateStream } from "../core/ir/stream";
import { withThinkingFormat, type ThinkingFormat } from "../core/ir/thinkingFormat";
import type { WireItem } from "../persistence/responseRepo";
import { BlockAccumulator, generationBinder, type BoundBlock, type StreamContext, type StreamEvent } from "../core/ir/stream";
import type { ClientReplaySealer } from "../core/envelope/types";
import { responseGeneration, type Generation } from "../execution/modelService";

/** Creates a fresh generation-scoped sealer per delivery of one generation;
 * absent or returning nothing = no private bytes on output (ARCH §6.7). */
export type SealerFor = (generation: Generation) => ClientReplaySealer | undefined;

/** Events on which a serializer seals and places the finalized blocks. */
const CLOSING_EVENTS: ReadonlySet<StreamEvent["type"]> = new Set(["text_stop", "reasoning_stop", "tool_stop", "content_part", "finish"]);

/**
 * The generation's blocks as captured BEFORE client presentation (ARCH O8,
 * §2.5): a presentation filter may hide reasoning from the client, but its
 * record is still sealed for the producer. {@link observe} feeds the unfiltered
 * events to the generation's accumulator; the serializer then receives every
 * block finalized so far with the next event it serializes (so hidden blocks
 * travel as companions) and with `finish` at the latest.
 */
class PresentedBlocks extends BlockAccumulator {
  /** Blocks finalized by the last unfiltered event. */
  private latest: BoundBlock[] = [];
  /** Earlier finalized blocks the serializer has not received yet (hidden ones). */
  private readonly earlier: BoundBlock[] = [];

  constructor(private readonly captured: BlockAccumulator, private readonly calls: PublicCallIds) {
    super(() => undefined);
  }

  /** Tap on the unfiltered event stream. Calls are captured by their native
   * ids: a fabricated stream of a stamped response already shows handles. */
  async *observe(events: AsyncIterable<StreamEvent>): AsyncGenerator<StreamEvent> {
    for await (const ev of events) {
      this.earlier.push(...this.latest);
      this.latest = this.captured.accept(this.calls.nativeEvent(ev));
      yield ev;
    }
  }

  /** Serializers place sealed values on block-closing events only: such an
   * event gets the blocks it closed first (their own carriers), then every
   * earlier block it has not received yet, as companions. */
  override accept(ev: StreamEvent): BoundBlock[] {
    if (!CLOSING_EVENTS.has(ev.type)) return [];
    const blocks = [...this.latest, ...this.earlier.splice(0)];
    this.latest = [];
    return blocks;
  }

  override retainedOrdinals(): number[] {
    return this.captured.retainedOrdinals();
  }
}

/** One generation's client stream delivery: the serializer context and the tap
 * to apply to the events before any presentation filter. */
export interface GenerationDelivery {
  ctx: StreamContext;
  observe(events: AsyncGenerator<StreamEvent>): AsyncGenerator<StreamEvent>;
}

/** The client stream delivery of one generation: its block accumulator (public
 * call handles) and, when a sealer is supplied, its sealed carriers (ARCH §6.3). */
export function generationDelivery(base: StreamContext, generation: Generation | undefined, sealerFor?: SealerFor): GenerationDelivery {
  if (!generation) return { ctx: base, observe: events => events };
  const blocks = new PresentedBlocks(new BlockAccumulator(generationBinder(generation.source, generation.turn)), generation.calls);
  const sealer = sealerFor?.(generation);
  return { ctx: { ...base, blocks, ...(sealer ? { sealer } : {}) }, observe: events => blocks.observe(events) };
}

/**
 * The buffered counterpart of {@link PresentedBlocks}: the client body renders
 * the presented copy, but every record is sealed from the captured content
 * (ARCH §2.5, §6.3 "Fabricated streams and direct JSON must restore the same
 * retained blocks"). A shown block is sealed with its captured value; at
 * finish, each captured block the client does not see travels as a companion
 * and the end record covers them all.
 */
class PresentedSealer implements ClientReplaySealer {
  /** Captured bound blocks not sealed yet, by ordinal, in canonical order. */
  private readonly unsealed = new Map<number, { part: ContentPart; binding: BlockBinding }>();

  constructor(private readonly inner: ClientReplaySealer, captured: readonly ContentPart[]) {
    for (const part of captured) {
      const binding = stampedBinding(part);
      if (binding) this.unsealed.set(binding.ordinal, { part, binding });
    }
  }

  closeBlock(part: ContentPart, binding: BlockBinding): readonly string[] {
    const captured = this.unsealed.get(binding.ordinal);
    this.unsealed.delete(binding.ordinal);
    return captured ? this.inner.closeBlock(captured.part, captured.binding) : this.inner.closeBlock(part, binding);
  }

  finish(retainedOrdinals: readonly number[]): readonly string[] {
    const hidden = [...this.unsealed.values()];
    this.unsealed.clear();
    return [...hidden.flatMap(({ part, binding }) => this.inner.closeBlock(part, binding)),
      ...this.inner.finish([...retainedOrdinals, ...hidden.map(({ binding }) => binding.ordinal)])];
  }
}

/** The sealer of a buffered render of `presented`, a presentation copy of
 * `captured`: unchanged content seals as rendered. */
export function presentedSealer(sealer: ClientReplaySealer, captured: Response, presented: Response): ClientReplaySealer {
  return presented === captured ? sealer : new PresentedSealer(sealer, buildResponse(captured.family, captured.data()).content);
}

/** Public conversation/input items of `messages` as presented under `thinkingFormat`. */
export function messagesToItems(messages: Message[], thinkingFormat?: ThinkingFormat): WireItem[] {
  return historyItems(messages, thinkingFormat);
}

/**
 * Render once for both persistence and SSE so response/item identities agree.
 * `captured` is the canonical response: the client is shown its presentation
 * under `thinkingFormat`, while every record is sealed from the captured
 * content, as on the stateless buffered and live paths (ARCH §2.5, §6.3).
 */
export async function responseWire(captured: Response, family: Family, model: string, id: string, extra: WireItem, thinkingFormat?: ThinkingFormat,
  sealerFor?: SealerFor): Promise<{ body: WireItem; events: WireItem[] }> {
  const events: WireItem[] = [];
  const presented = captured.withThinkingFormat(thinkingFormat);
  const generation = responseGeneration(captured.content);
  // Body and events are two deliveries of the same generation: each gets its own sealer.
  const sealer = generation && sealerFor?.(generation);
  let body: WireItem = { ...presented.render(family, model, { thinkingFormat, ...(sealer ? { sealer: presentedSealer(sealer, captured, presented) } : {}) }), ...extra, id };
  const delivery = generationDelivery({ model, thinkingFormat }, generation, sealerFor);
  const shown = withThinkingFormat(delivery.observe(fabricateStream(captured.data(), Infinity)), thinkingFormat);
  for await (const frame of serializeStream(family, shown, delivery.ctx, generation?.calls)) {
    const data = frame.split("\n").filter(s => s.startsWith("data:")).map(s => s.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    const event = JSON.parse(data) as WireItem;
    if (family === "openai_responses") {
      if (event.response) {
        event.response = { ...(event.response as WireItem), ...extra, id };
        if (event.type === "response.completed" || event.type === "response.incomplete") body = event.response as WireItem;
      }
      if (event.type === "response.created" || event.type === "response.in_progress") continue;
    } else if (family === "anthropic" && event.type === "message_start") {
      event.message = { ...(event.message as WireItem), id, hydrogen: extra.hydrogen };
    }
    events.push(event);
  }
  return { body, events };
}