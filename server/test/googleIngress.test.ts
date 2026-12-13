/**
 * T5 — Google ingress system tests (ARCH §8, §12.5, AC 6): a real Fastify app
 * with fake Google/Anthropic/Chat/Responses upstreams. The fake Google upstream
 * itself (fixtures/fakeGoogle.ts) is exercised now; every route-level case
 * needs the Google codec (C8), the pipeline (C9) and the routes (C11).
 */
import { afterEach, describe, expect } from "vitest";
import { FakeGoogle, FAKE_GOOGLE } from "./fixtures/fakeGoogle";
import { cardIt, cardTodo } from "./fixtures/rewrite/pending";
import { TURNS, UPSTREAMS } from "./fixtures/rewrite/upstreams";
import { sseFrames } from "./fixtures/rewrite/clients";

const ROUTE_CARDS = ["C8", "C9", "C11"];
let fake: FakeGoogle | undefined;
afterEach(async () => { await fake?.stop(); fake = undefined; });

describe("T5 fake Google upstream (test fixture self-check)", () => {
  cardIt(["C1"], "serves scripted generateContent JSON and SSE and records the request", async () => {
    fake = new FakeGoogle();
    const base = await fake.start();
    const model = UPSTREAMS.google_generative_ai.model;
    const json = await fetch(`${base}/models/${model}:generateContent`, { method: "POST", headers: { [FAKE_GOOGLE.API_KEY_HEADER]: "k" }, body: "{}" });
    expect(await json.json()).toEqual(UPSTREAMS.google_generative_ai.response(TURNS.FIRST));
    const sse = await fetch(`${base}/models/${model}:streamGenerateContent?alt=sse`, { method: "POST", body: "{}" });
    expect(sseFrames(await sse.text()).length).toBeGreaterThan(1);
    expect(fake.requests[0]!.headers[FAKE_GOOGLE.API_KEY_HEADER]).toBe("k");
  });
});

describe("T5 Google routes (§8.1)", () => {
  cardTodo(ROUTE_CARDS, "POST /v1beta/models/{service}:generateContent buffered: Gemini JSON with modelVersion = service name, sealed thoughtSignature only");
  cardTodo(ROUTE_CARDS, "the same under /v1 (alias)");
  cardTodo(ROUTE_CARDS, ":streamGenerateContent?alt=sse streams SSE chunks; finishReason after pending companions and end");
  cardTodo(ROUTE_CARDS, ":streamGenerateContent without alt streams a chunked JSON array (keep-alive is whitespace)");
  cardTodo(ROUTE_CARDS, "SSE keep-alive is an SSE comment; JSON-array keep-alive is whitespace");
  cardTodo(ROUTE_CARDS, "in-stream upstream error: SSE data: {error} frame; JSON-array mode final {error} element then ]");
  cardTodo(ROUTE_CARDS, "client disconnect cancels the upstream call and releases the quota lease");
  cardTodo(ROUTE_CARDS, "GET /v1beta/models and /models/{service} list visible services only, no upstream ids, provider names or limits");
  cardTodo(ROUTE_CARDS, ":countTokens forwards {generateContentRequest} (projected) when the first step targets Google; otherwise local estimate marked estimated; not billed as a generation");
  cardTodo(ROUTE_CARDS, "cachedContents, files, tunedModels, :embedContent and Live return a 404 Google envelope");
  cardTodo(ROUTE_CARDS, "a body cachedContent is rejected 400; a body model is ignored in favor of the path service");
  cardTodo(ROUTE_CARDS, "fuzzyUrl repairs doubled slashes and a missing version prefix for the three Google suffixes");
  cardTodo(ROUTE_CARDS, "includeThoughts:false hides thought parts while their protected records travel as opaque companions");
  cardTodo(ROUTE_CARDS, "service name with URL-encoded characters and a colon in the name splits the action at the last ':'");
});

describe("T5 Google upstream through the pipeline (§5.4)", () => {
  cardTodo(ROUTE_CARDS, "upstream URL is {base}/models/{model}:generateContent or :streamGenerateContent?alt=sse with x-goog-api-key, never ?key=");
  cardTodo(ROUTE_CARDS, "finishReason mapping STOP/MAX_TOKENS/SAFETY/RECITATION/... and MALFORMED_FUNCTION_CALL -> 502 failure; OTHER -> 502 'upstream stopped'");
  cardTodo(ROUTE_CARDS, "promptFeedback.blockReason without candidates -> content_filter with empty content (no blank-answer error)");
  cardTodo(ROUTE_CARDS, "usageMetadata mapping (prompt + toolUsePrompt, cached, candidates + thoughts, reasoning)");
  cardTodo(ROUTE_CARDS, "Google status names map to HTTP statuses; RESOURCE_EXHAUSTED 429 retryable; thought_signature 400 sets replayRejected");
  cardTodo(ROUTE_CARDS, "EOF without finishReason -> finish incomplete; non-JSON frame -> MalformedStreamError");
});
