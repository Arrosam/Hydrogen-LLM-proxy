/**
 * Format barrel. Importing this module registers all four wire adapters with
 * the registry (each adapter module self-registers on load), so the canonical
 * Request/Response classes can dispatch across families. Import this once at the
 * composition root before any translation happens.
 *
 * Conversion is always wire -> the canonical local context (`core/ir`) -> wire;
 * see docs/protocol-conversion.md for the rule and for how a fourth protocol is
 * added without introducing a pairwise converter.
 */
import "./completion";
import "./anthropic";
import "./responses";
import "./google";

export * from "./family";
export { WireRequest } from "./base";
export {
  parseRequest,
  buildRequest,
  parseResponse,
  buildResponse,
  parseStream,
  serializeStream,
} from "./registry";

export { OpenAICompletionRequest, OpenAICompletionResponse } from "./completion";
export { AnthropicRequest, AnthropicResponse } from "./anthropic";
export { OpenAIResponsesRequest, OpenAIResponsesResponse } from "./responses";
export { GoogleRequest, GoogleResponse, googleFailure, GoogleResponseError } from "./google";
export type { GoogleRenderOptions, GoogleStreamContext } from "./google";
