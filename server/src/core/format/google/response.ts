// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-generative-ai.js (buffered use of the stream
// loop's chunk -> event rules, via ./stream) and dist/api/google-shared.js (mapStopReason)
// (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.). Modified for Hydrogen.
// See THIRD_PARTY_NOTICES.md.
import { isPendingBinding, type BoundPart, type ContentPart } from "../../ir/content";
import { Response, type RenderOptions } from "../../ir/response";
import { collectEvents, type StreamEvent } from "../../ir/stream";
import type { ClientReplaySealer } from "../../envelope/types";
import { assertContentFamily } from "../wire";
import { GoogleResponseError } from "./errors";
import { GOOGLE_PART, modelPart, sealedParts, type GooglePart } from "./parts";
import {
  clientFinishReason, GOOGLE_STREAM, parseGoogleStream, renderUsage, serializeGoogleJsonArray, serializeGoogleSse, UpstreamChunks,
  type GoogleStreamContext,
} from "./stream";

/** Google render options: `includeThoughts:false` (Google ingress, ARCH §5.4)
 * hides readable thought parts; their sealed records travel as companions. */
export interface GoogleRenderOptions extends RenderOptions {
  includeThoughts?: boolean;
}

/**
 * Buffered client parts with every stamped block sealed (ARCH §6.2): the first
 * value on the block's own part, the rest and every hidden block's values as
 * companions, then the end record. Parts without a stamped binding are
 * presented with no private bytes.
 */
function sealedContent(content: readonly ContentPart[], sealer: ClientReplaySealer, show: boolean): GooglePart[] {
  const retained: number[] = [];
  const parts = content.flatMap(part => {
    const binding = (part as BoundPart).binding;
    // Only a stamped generation has a producer to seal; a pending binding does not.
    const values = binding && !isPendingBinding(binding) ? sealer.closeBlock(part, binding) : [];
    if (values.length) retained.push(binding!.ordinal);
    return sealedParts(modelPart(part, show), values);
  });
  return retained.length ? [...parts, ...sealedParts(undefined, sealer.finish(retained))] : parts;
}

export class GoogleResponse extends Response {
  readonly family = GOOGLE_PART.FAMILY;

  /** Parse a buffered upstream `GenerateContentResponse`. It is one chunk of the
   * same event mapping streams use, assembled by the shared collector. A failed
   * body (in-body error, failing stop) throws {@link GoogleResponseError}. */
  static parse(body: Record<string, unknown>): GoogleResponse {
    const chunks = new UpstreamChunks();
    const { data, failure } = collectEvents([...chunks.chunk(body), ...chunks.end()]);
    if (failure) throw new GoogleResponseError(failure);
    return new GoogleResponse(data);
  }

  renderSelf(model: string, opts?: GoogleRenderOptions): Record<string, unknown> {
    assertContentFamily(this.content, this.family);
    const show = opts?.includeThoughts !== false;
    const parts = opts?.sealer ? sealedContent(this.content, opts.sealer, show) : this.content.flatMap(part => sealedParts(modelPart(part, show), []));
    return {
      candidates: [{ content: { role: GOOGLE_PART.ROLE_MODEL, parts }, finishReason: clientFinishReason(this.stopReason), index: GOOGLE_STREAM.CANDIDATE_INDEX }],
      usageMetadata: renderUsage(this.usage),
      modelVersion: model,
      responseId: this.id,
    };
  }

  static parseStream(readable: AsyncIterable<Buffer | string>): AsyncGenerator<StreamEvent> {
    return parseGoogleStream(readable);
  }

  /** The registered client stream: SSE (`alt=sse`). */
  static serializeStream(events: AsyncGenerator<StreamEvent>, ctx: GoogleStreamContext): AsyncGenerator<string> {
    return serializeGoogleSse(events, ctx);
  }

  /** Google's default chunked JSON-array client stream (no `alt`); card C11's
   * route selects it. */
  static serializeJsonArrayStream(events: AsyncGenerator<StreamEvent>, ctx: GoogleStreamContext): AsyncGenerator<string> {
    return serializeGoogleJsonArray(events, ctx);
  }
}
