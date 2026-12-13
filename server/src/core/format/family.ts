import type { Family } from "../ir/params";

export type { Family };

/**
 * The kind an upstream endpoint is configured as. It is exactly the wire family
 * the endpoint speaks -- there is no separate "openai_compatible": a compatible
 * server is just an `openai_completion` provider with a different base URL.
 * `google_generative_ai` is the Gemini API; a future Vertex AI would be a
 * separate `google_vertex` type (ARCH §2.1, O3).
 */
export type ProviderType = Family;

/** A provider's type is its wire family (a 1:1 identity, kept for call-site clarity). */
export function familyForProviderType(t: ProviderType): Family {
  return t;
}
