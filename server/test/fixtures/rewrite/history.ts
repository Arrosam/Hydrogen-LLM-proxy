/**
 * Builders of canonical histories with ATTESTED bindings for projection-level
 * tests (ARCH §2.2-§2.3). Bindings here stand for what an authenticated restore
 * or trusted snapshot produced; project() treats them as attested input.
 */
import type { ContentPart, Message, ReasoningPart, TextPart, ToolResultPart, ToolUsePart } from "../../../src/core/ir/content";
import { newGenerationTurn } from "../../../src/core/ir/content";
import type { RequestData } from "../../../src/core/ir/request";
import type { AssistantSource, BlockBinding, CallBinding, PartReplay } from "../../../src/core/ir/producer";
import { SERVICE, TEXT, TOOL } from "./constants";

export function request(messages: Message[], extra: Partial<RequestData> = {}): RequestData {
  return { requestedService: SERVICE.NAME, system: TEXT.SYSTEM, messages,
    tools: [{ name: TOOL.NAME, description: TOOL.DESCRIPTION, parameters: { ...TOOL.PARAMETERS } }], params: {}, stream: false, ...extra };
}

export const user = (text: string): Message => ({ role: "user", content: [{ type: "text", text }] });
export const system = (text: string): Message => ({ role: "system", content: [{ type: "text", text }] });
export const results = (...ids: string[]): Message => ({ role: "user",
  content: ids.map((id): ToolResultPart => ({ type: "tool_result", toolUseId: id, content: [{ type: "text", text: TEXT.TOOL_RESULT_1 }] })) });

/** One generation of `source`: parts get bindings with consecutive ordinals. */
export class Generation {
  readonly turn = newGenerationTurn();
  private readonly parts: ContentPart[] = [];
  constructor(readonly source: AssistantSource) {}

  private bind<P extends ContentPart>(part: P, replay?: PartReplay, call?: CallBinding): P {
    const binding: BlockBinding = { source: this.source, turn: this.turn, ordinal: this.parts.length,
      ...(replay ? { replay } : {}), ...(call ? { call } : {}) };
    const bound = { ...part, binding } as P;
    this.parts.push(bound);
    return bound;
  }

  thinking(text: string, replay?: PartReplay): this {
    this.bind<ReasoningPart>({ type: "reasoning", text }, replay);
    return this;
  }

  text(text: string, replay?: PartReplay): this {
    this.bind<TextPart>({ type: "text", text }, replay);
    return this;
  }

  /** A call whose public handle differs from the producer's native id. */
  call(publicId: string, nativeId: string | undefined, args: unknown = TOOL.ARGS_1, replay?: PartReplay, argumentsText?: string): this {
    this.bind<ToolUsePart>({ type: "tool_use", id: publicId, name: TOOL.NAME, input: args },
      replay, { publicId, ...(nativeId !== undefined ? { nativeId } : {}), ...(argumentsText !== undefined ? { argumentsText } : {}) });
    return this;
  }

  /** An unbound (client-supplied, unauthenticated) part appended to the turn. */
  raw(part: ContentPart): this {
    this.parts.push(part);
    return this;
  }

  message(withSource = true): Message {
    return { role: "assistant", content: [...this.parts], ...(withSource ? { source: this.source } : {}) };
  }
}
