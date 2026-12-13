/**
 * The one outbound side of the wire-adapter contract.
 *
 * DeepSeek Harness (DSH) is the model Hydrogen follows: a session keeps ONE
 * canonical local context, and each protocol is an adapter that maps that
 * context to its own wire. `LlmAdapter` is DSH's adapter base: exactly one
 * abstract member (`stream`) and every shared step implemented once on the base
 * (deepseek-harness repo, `packages/llm/llm/src/index.ts`).
 *
 * Hydrogen's canonical context is `core/ir`; the adapter base is this class and
 * `Response` (`core/ir/response.ts`). `Request` is the canonical request and
 * `Response` the canonical reply; a family module supplies only `parse`,
 * `render`, `renderSelf` and the two stream mappers. `construct`, `send` and
 * `relay` are wire-independent, so they live here once: a family module that
 * re-implemented them would be the "second conversion implementation" the
 * architecture forbids.
 */

import { Request, type RequestData } from "../ir/request";
import type { SendTarget, Transport } from "../upstream/transport";
import type { RelayResult, SendResult } from "../upstream/outcome";
import { relayStream, sendBuffered } from "../upstream/roundtrip";

export abstract class WireRequest extends Request {
  /**
   * Rebuild any canonical Request as an instance of this wire family.
   *
   * Polymorphic static: the inherited method constructs `this`, so
   * `AnthropicRequest.construct(req)` is typed `AnthropicRequest` without each
   * family repeating the one-line constructor call.
   */
  static construct<T extends WireRequest>(this: new (data: RequestData) => T, base: Request): T {
    return new this(base.data());
  }

  /** Emit and buffer the reply into one canonical Response. */
  send(transport: Transport, target: SendTarget): Promise<SendResult> {
    return sendBuffered(this, transport, target);
  }

  /** Emit and hand the committed live event stream to the client relay. */
  relay(transport: Transport, target: SendTarget): Promise<RelayResult> {
    return relayStream(this, transport, target);
  }
}
