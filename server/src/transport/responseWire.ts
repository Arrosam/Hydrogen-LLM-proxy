import { historyItems } from "../persistence/conversationHistory";
import type { Family } from "../core/format/family";
import { serializeStream } from "../core/format/registry";
import type { Message } from "../core/ir/content";
import type { Response } from "../core/ir/response";
import { fabricateStream } from "../core/ir/stream";
import type { ThinkingFormat } from "../core/ir/thinkingFormat";
import type { WireItem } from "../persistence/responseRepo";
import { BlockAccumulator, generationBinder, type StreamContext } from "../core/ir/stream";
import type { ClientReplaySealer } from "../core/envelope/types";
import { responseGeneration, type Generation } from "../execution/modelService";

/** Creates a fresh generation-scoped sealer per delivery of one generation;
 * absent or returning nothing = no private bytes on output (ARCH §6.7). */
export type SealerFor = (generation: Generation) => ClientReplaySealer | undefined;

/** The client stream context of one generation: its block accumulator (public
 * call handles) and, when a sealer is supplied, its sealed carriers (ARCH §6.3). */
export function generationStreamContext(base: StreamContext, generation: Generation | undefined, sealerFor?: SealerFor): StreamContext {
  if (!generation) return base;
  const sealer = sealerFor?.(generation);
  return { ...base, blocks: new BlockAccumulator(generationBinder(generation.source, generation.turn)), ...(sealer ? { sealer } : {}) };
}

export function messagesToItems(messages: Message[]): WireItem[] {
  return historyItems(messages);
}

/** Render once for both persistence and SSE so response/item identities agree. */
export async function responseWire(response: Response, family: Family, model: string, id: string, extra: WireItem, thinkingFormat?: ThinkingFormat,
  sealerFor?: SealerFor): Promise<{ body: WireItem; events: WireItem[] }> {
  const events: WireItem[] = [];
  const generation = responseGeneration(response.content);
  // Body and events are two deliveries of the same generation: each gets its own sealer.
  const sealer = generation && sealerFor?.(generation);
  let body: WireItem = { ...response.render(family, model, { thinkingFormat, ...(sealer ? { sealer } : {}) }), ...extra, id };
  const ctx = generationStreamContext({ model, thinkingFormat }, generation, sealerFor);
  for await (const frame of serializeStream(family, fabricateStream(response.data(), Infinity), ctx, generation?.calls)) {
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