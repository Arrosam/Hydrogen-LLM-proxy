import type { Response } from "../ir/response";
import type { StreamEvent } from "../ir/stream";
import type { Usage } from "../ir/usage";
import type { ProviderFailure } from "./providerError";

/** How an upstream attempt failed: an HTTP status, a timeout, a dead connection, or a config fault. */
export type FailureKind = "http" | "timeout" | "network" | "error";

export interface SendFailure {
  ok: false;
  /** HTTP status, or 0 for a transport/timeout/config error. */
  status: number;
  kind: FailureKind;
  message: string;
  retryable?: boolean;
  /** Accounting observed before a semantic/stream failure; still billed. */
  usage?: Usage;
  /** The upstream error body (parsed JSON when possible), for logging. */
  body?: unknown;
  /** The provider's classified failure when `message` is provider text: such a
   * failure is reflected only through its classification (ARCH §7). */
  failure?: ProviderFailure;
  /** The exact wire body that was sent upstream, for the request log. */
  sentBody?: Record<string, unknown>;
}

/** A completed, buffered response. */
export interface SendSuccess {
  ok: true;
  response: Response;
  /** The exact wire body that was sent upstream (overrides + translation applied). */
  sentBody: Record<string, unknown>;
}

export type SendResult = SendSuccess | SendFailure;

/** A committed live stream: the upstream returned 2xx headers and canonical events. */
export interface RelaySuccess {
  ok: true;
  status: number;
  events: AsyncGenerator<StreamEvent>;
  /** The exact wire body that was sent upstream. */
  sentBody: Record<string, unknown>;
}

export type RelayResult = RelaySuccess | SendFailure;
