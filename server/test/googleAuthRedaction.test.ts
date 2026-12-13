/**
 * T4 — Google client authentication and `?key=` redaction (ARCH §8.2, §6.6,
 * §12.4, AC 6). Needs the Google routes (C11) and the pipeline binding (C9).
 * Cases are decision-table rows over (header present) x (query key present)
 * x (route family); bodies are added when C11 exposes its controller.
 */
import { describe } from "vitest";
import { cardTodo } from "./fixtures/rewrite/pending";

const CARDS = ["C9", "C11"];

describe("T4 Google auth precedence (§8.2)", () => {
  cardTodo(CARDS, "Authorization: Bearer wins over x-api-key, x-goog-api-key and ?key=");
  cardTodo(CARDS, "x-api-key wins over x-goog-api-key and ?key=");
  cardTodo(CARDS, "x-goog-api-key wins over ?key= (header beats query)");
  cardTodo(CARDS, "?key= alone authenticates on Google routes only; on /v1/chat/completions, /v1/messages and /v1/responses it is ignored (401)");
  cardTodo(CARDS, "a wrong header with a valid ?key= is rejected (header beats query, no fallback)");
  cardTodo(CARDS, "an unauthenticated Google request is rejected with the Google error envelope {error:{code,message,status}} before body parsing");
});

describe("T4 ?key= never logged (§8.2, AC 6)", () => {
  cardTodo(CARDS, "Fastify request logs (serializers.req) contain no key value for ?key= requests");
  cardTodo(CARDS, "request_logs.request_query has the key parameter removed");
  cardTodo(CARDS, "progress events and httpInfo contain no key value");
  cardTodo(CARDS, "error messages and in-stream Google error frames contain no key value");
  cardTodo(CARDS, "the key is redacted even when doubled-slash or missing-version URLs are repaired by fuzzyUrl");
});

describe("T4 envelope binding across auth headers (§6.6)", () => {
  cardTodo(CARDS, "values sealed for a token presented via x-goog-api-key open when the same token is presented via Bearer, x-api-key or ?key=");
  cardTodo(CARDS, "values sealed for token A never open for token B on Google routes");
});
