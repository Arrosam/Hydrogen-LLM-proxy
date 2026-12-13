import type { Family } from "./params";
import { reasoningOf, stampGeneration, textOf, toolCallsOf, type ContentPart } from "./content";
import type { AssistantSource } from "./producer";
import type { Usage } from "./usage";
import { fabricateStream, type ResponseData, type StreamContext } from "./stream";
import { applyThinkingFormat, type ThinkingFormat } from "./thinkingFormat";
import { buildResponse, localResponseId, serializeStream } from "../format/registry";
import { assertContentFamily } from "../format/wire";
import type { ClientReplaySealer } from "../envelope/types";

export type { ResponseData };

/** Per-render choices a service makes about the client's copy of the answer. */
export interface RenderOptions {
  /** Which wire spelling reasoning goes out under. Meaningful on the Chat
   * Completions wire only; the other two have one native shape each. */
  thinkingFormat?: ThinkingFormat;
  /** Generation-scoped writer of sealed client carriers (ARCH §6.7). Absent
   * (bench/internal, no client token) = no private bytes on output. */
  sealer?: ClientReplaySealer;
}

/**
 * Base class for a model response in canonical form -- a complete, multi-purpose
 * data object. Portable content can render into any client wire family; native
 * replay-required content rejects conversion rather than losing semantics. It can tap
 * off its text/reasoning/tool-calls for logging, strip reasoning to honor a
 * "disabled" thinking level, and fabricate a paced client stream when a buffered
 * result must be delivered to a streaming client. The three format subclasses add
 * `static parse` (wire -> canonical), `renderSelf` (canonical -> their wire), and
 * the streaming parse/serialize for their family.
 */
export abstract class Response implements ResponseData {
  id: string;
  model: string;
  created: number;
  content: ContentPart[];
  stopReason: ResponseData["stopReason"];
  usage: Usage;
  logprobs?: Record<string, unknown>;
  anthropic?: Record<string, unknown>;

  constructor(data: ResponseData) {
    this.id = data.id;
    this.model = data.model;
    this.created = data.created;
    this.content = data.content;
    this.stopReason = data.stopReason;
    this.usage = data.usage;
    this.logprobs = data.logprobs;
    this.anthropic = data.anthropic;
  }

  /** The wire family this subclass's `renderSelf` produces. */
  abstract readonly family: Family;

  /** Render this response into its own wire family. `model` is echoed to the client. */
  abstract renderSelf(model: string, opts?: RenderOptions): Record<string, unknown>;

  /** A shallow structural copy of the canonical fields. */
  data(): ResponseData {
    return {
      id: this.id,
      model: this.model,
      created: this.created,
      content: this.content,
      stopReason: this.stopReason,
      usage: this.usage,
      ...(this.logprobs ? { logprobs: this.logprobs } : {}),
      ...(this.anthropic ? { anthropic: this.anthropic } : {}),
    };
  }

  /** Concatenated assistant text. */
  text(): string {
    return textOf(this.content);
  }

  /** Concatenated reasoning/thinking text. */
  reasoning(): string {
    return reasoningOf(this.content);
  }

  /** Tool calls as name + JSON-stringified arguments. */
  toolCalls(): Array<{ id: string; name: string; args: string }> {
    return toolCallsOf(this.content);
  }

  /**
   * A copy whose upstream-produced parts are bound to the generation that
   * actually produced them (ARCH §4.1 step 4): `source` is the resolved
   * attempt, `turn` its random generation id. Execution stamps each
   * generation exactly once; already bound parts are never restamped.
   */
  withSource(source: AssistantSource, turn: string): this {
    return new (this.constructor as new (d: ResponseData) => this)({ ...this.data(), content: stampGeneration(this.content, source, turn) });
  }

  /** A copy with reasoning parts removed (honors a "disabled" thinking level even
   * when the upstream ignored the request and returned thinking anyway). */
  withoutReasoning(): this {
    const content = this.content.filter((p) => p.type !== "reasoning");
    if (content.length === this.content.length) return this;
    return new (this.constructor as new (d: ResponseData) => this)({ ...this.data(), content });
  }

  /**
   * Shape already-decoded reasoning for presentation. This never scans answer
   * text; upstream-step decoding is independent. `original` is a strict no-op.
   */
  withThinkingFormat(format: ThinkingFormat | undefined): this {
    const content = applyThinkingFormat(this.content, format);
    if (content === this.content) return this;
    return new (this.constructor as new (d: ResponseData) => this)({ ...this.data(), content });
  }

  /** Render into any client wire family (dispatched to that family's subclass),
   * under a local response id. */
  render(family: Family, model: string, opts?: RenderOptions): Record<string, unknown> {
    assertContentFamily(this.content, family);
    return buildResponse(family, { ...this.data(), id: localResponseId(family) }).renderSelf(model, opts);
  }

  /** A paced client SSE stream (in `family`) fabricated from this complete response. */
  fabricate(family: Family, ctx: StreamContext): AsyncGenerator<string> {
    assertContentFamily(this.content, family);
    return serializeStream(family, fabricateStream(this.data()), ctx);
  }

  /** A compact structured view for the request log (text + reasoning + tool calls). */
  toLogPayload(extra?: Record<string, unknown>): Record<string, unknown> {
    const reasoning = this.reasoning();
    const toolCalls = this.toolCalls().map((t) => ({ name: t.name, args: t.args }));
    return {
      role: "assistant",
      content: this.text(),
      ...(reasoning ? { reasoning } : {}),
      ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
      stop_reason: this.stopReason,
      usage: this.usage,
      ...(this.logprobs ? { logprobs: this.logprobs } : {}),
      ...extra,
    };
  }
}
