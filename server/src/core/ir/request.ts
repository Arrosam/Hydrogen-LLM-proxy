import type { Family, GenerationParams, RequestOverrides } from "./params";
import type { AnthropicVersion } from "../format/anthropicVersion";
import { mergeParams } from "./params";
import {
  normalizeMessages,
  stripStaleReasoning,
  type Message,
  type Tool,
  type ToolChoice,
} from "./content";
import type { SendTarget, Transport } from "../upstream/transport";
import type { RelayResult, SendResult } from "../upstream/outcome";
import type { CarrierRef } from "../envelope/types";
import type { ReplayPolicy } from "../context/policy";

/** The canonical, format-independent request the proxy carries internally. */
export interface RequestData {
  /** Ingress contract identity; upstream version is independently configured. */
  anthropicVersion?: AnthropicVersion;
  /** The model field as sent by the client (a Model Service / Micro Agent name). */
  requestedService: string;
  system?: string;
  /**
   * The Anthropic `system` exactly as the client sent it, when it sent a block
   * array rather than a string. Flattening it to `system` text loses each
   * block's `cache_control`, and with it the prompt-cache breakpoint on what is
   * usually the largest, most stable part of the request.
   *
   * Only an Anthropic egress can use these; every other family renders the
   * flattened `system` text as before. They are advisory, never authoritative:
   * the renderer replays them ONLY while they still flatten to the current
   * `system` string, so any override, stage rebuild, or appended tool reference
   * that changed the prompt automatically discards them instead of silently
   * resurrecting the prompt the client originally sent.
   */
  systemBlocks?: unknown[];
  messages: Message[];
  tools?: Tool[];
  toolChoice?: ToolChoice;
  /** All sampling/generation knobs (temperature, thinking, response_format, ...). */
  params: GenerationParams;
  stream: boolean;
}

/** What a render needs beyond the canonical data: the concrete upstream target. */
export interface RenderTarget {
  upstreamModel: string;
  anthropicVersion?: AnthropicVersion;
  /** The provider's hard output-token cap; thinking budgets fit under it. */
  providerMaxOutputTokens?: number;
  /** The target provider's resolved replay policy; the Chat renderer reads
   * `chatReasoningField` from it (ARCH §5.2). Absent = the defaults. */
  replayPolicy?: Readonly<ReplayPolicy>;
}

/** What a client request parse may hand back besides the canonical request. */
export interface ParseOptions {
  /** Sink for carrier values extracted from declared carrier positions before
   * normalization (ARCH §6.4 step 1). Absent = the parser still removes carrier
   * syntax but reports nothing. */
  carriers?: CarrierRef[];
}

/**
 * Base class for a request in canonical form. The whole proxy pipeline operates
 * on this shape; the three wire adapters ({@link OpenAICompletionRequest},
 * {@link AnthropicRequest}, {@link OpenAIResponsesRequest}) add `static parse`
 * (wire -> canonical) and `render` (canonical -> their wire), and share the
 * outbound steps through `WireRequest`. A ModelService/MicroAgent chooses the
 * egress adapter at send time from the resolved provider.
 */
export abstract class Request implements RequestData {
  anthropicVersion?: AnthropicVersion;
  requestedService: string;
  system?: string;
  systemBlocks?: unknown[];
  messages: Message[];
  tools?: Tool[];
  toolChoice?: ToolChoice;
  params: GenerationParams;
  stream: boolean;

  constructor(data: RequestData) {
    this.anthropicVersion = data.anthropicVersion;
    this.requestedService = data.requestedService;
    this.system = data.system;
    this.systemBlocks = data.systemBlocks;
    this.messages = data.messages;
    this.tools = data.tools;
    this.toolChoice = data.toolChoice;
    this.params = data.params;
    this.stream = data.stream;
  }

  /** The wire family this subclass renders to. */
  abstract readonly family: Family;

  /** Render this canonical request into its wire body for the given upstream. */
  abstract render(target: RenderTarget): Record<string, unknown>;

  /**
   * Emit this request and buffer the reply into one complete Response. Abstract
   * here because a canonical Request must first be `construct`ed into a concrete
   * format subclass (which knows how to render and how to parse its own reply);
   * the subclasses implement it as a thin call to the shared round-trip.
   */
  abstract send(transport: Transport, target: SendTarget): Promise<SendResult>;

  /** Emit this request and return the committed live event stream (client relay). */
  abstract relay(transport: Transport, target: SendTarget): Promise<RelayResult>;

  /** A shallow structural copy of the canonical fields. */
  data(): RequestData {
    return {
      ...(this.anthropicVersion ? { anthropicVersion: this.anthropicVersion } : {}),
      requestedService: this.requestedService,
      system: this.system,
      systemBlocks: this.systemBlocks,
      messages: this.messages,
      tools: this.tools,
      toolChoice: this.toolChoice,
      params: this.params,
      stream: this.stream,
    };
  }

  /**
   * Apply an override patch, returning a NEW request of the SAME family. Override
   * params win over the current request's; `system`/`stream` may be replaced.
   * Full precedence (override > service config > client) is realized by layering
   * patches, each call winning over the last:
   *   client.withOverrides(stepConfig).withOverrides(callerOverride)
   */
  withOverrides(o?: RequestOverrides): this {
    if (!o) return this;
    const { stream, system, ...paramPatch } = o;
    const next: RequestData = {
      ...this.data(),
      params: mergeParams(this.params, paramPatch),
    };
    if (system !== undefined) next.system = system;
    if (stream !== undefined) next.stream = stream;
    return new (this.constructor as new (d: RequestData) => this)(next);
  }

  /** Force the transport mode (a Micro Agent sets stream:false for internal calls). */
  withStream(stream: boolean): this {
    if (stream === this.stream) return this;
    return new (this.constructor as new (d: RequestData) => this)({ ...this.data(), stream });
  }

  /** Merge same-role messages and drop stale prior-turn reasoning.
   * NOTE: the pipeline does NOT use this — resent reasoning is an egress-family
   * decision made in each `render()` (Anthropic keeps it, OpenAI strips it), and
   * applying it to a canonical Request would decide for every family at once. */
  normalized(): this {
    const messages = stripStaleReasoning(normalizeMessages(this.messages));
    return new (this.constructor as new (d: RequestData) => this)({ ...this.data(), messages });
  }
}
