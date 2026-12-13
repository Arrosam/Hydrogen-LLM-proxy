# Protocol conversion: one local context, three wire adapters

Hydrogen speaks three wire protocols — OpenAI Chat Completions, Anthropic
Messages, and OpenAI Responses — on **both** sides: a client may call any of
them, and a Model Service step may send to an upstream that speaks any of them.
Every request therefore always crosses the same canonical shape; there is no
pairwise converter and none may be added.

This is the pattern used by DeepSeek Harness (DSH), which keeps one canonical
local context per session and lets a session switch between models that speak
different protocols.

## The DSH reference

DSH's source is public: <https://github.com/deepseek-ai/deepseek-harness> (MIT).
This section was checked against `master` at commit `687f282` (2026-10-17, the
`0.2.1-rc.2` release merge); paths below are relative to the repository root.
The authoritative architecture description is
[`docs/subsystems/llm-streaming.md`](https://github.com/deepseek-ai/deepseek-harness/blob/master/docs/subsystems/llm-streaming.md).

| DSH element | Where | What it establishes |
| --- | --- | --- |
| Canonical context vocabulary | `packages/llm/llm/src/types.ts` — `ContentBlockMap`/`ContentBlock`, `StreamChunk` (block-indexed deltas + terminal `finish`), `TokenUsage`, `LlmFailure`, `ReplayEnvelope`; `.../message.ts` — `MessageRoleMap`/`Message`; `.../content.ts` | One provider-neutral model of a conversation and a stream, used by the session log, the agent loop, plugins and the UI. |
| Adapter contract | `packages/llm/llm/src/index.ts` — `abstract class LlmAdapter`; its only abstract member is `stream(options): AsyncIterable<StreamChunk>`, every other method has a concrete default | A protocol is ONE adapter behind ONE entry point; shared steps live on the base, not in each adapter. |
| Shared reply assembler | `packages/llm/llm/src/assembler.ts` — `BlockAssembler` folds the `StreamChunk` stream back into blocks, usage, finish reason and replay state | The stream → canonical-reply fold has one implementation; adapters do not re-assemble. |
| Adapter registry | `packages/llm/llm/src/index.ts` — `LlmRuntime.registerAdapter(providers, adapter)` | Routes are registered objects; adding a provider is mounting an adapter, not editing every call site. |
| Own-route mapping (Messages) | `packages/llm/llm-deepseek/src/` — `serialize.ts` (canonical → request), `sse.ts` (`parseSse`), `translate.ts` (wire events → `StreamChunk`), `replay.ts` (`replayState`/`readReplay`) | Each wire format is mapped in its own module: canonical → its request, its SSE → canonical chunks. No adapter converts into another adapter's wire. |
| Three-protocol mapping (Chat / Responses / Anthropic) | `packages/llm/llm-pi-ai/src/` — `provider.ts` maps the `PROTOCOLS` entries `openai-completions`, `openai-responses`, `anthropic-messages` onto the external `@earendil-works/pi-ai` dependency; `context.ts` (`toPiContext`), `stream.ts` (`toStreamChunks`), `replay.ts` (`toPiReplayState`, `toPiAssistant`) | DSH itself owns the canonical layer, the adapter and its own Messages codec; the three interchangeable wire codecs sit behind one library. That is one protocol layer with three entries — still not three pairwise converters. |
| Replay scoping | `packages/llm/llm/src/index.ts` — `LlmRuntime.forAdapter`; each adapter's own `replay.ts` | Provider-private bytes are opaque, index-aligned metadata; they never become content another provider reads. |

Two consequences bound what "reuse DSH" can mean here:

- DSH is a client harness, not a proxy. It converts canonical → upstream wire on
  the way out and upstream wire → canonical on the way in; it never converts one
  client wire format into another, and no DSH package provides that direction.
- The `@deepseek-ai/dsh-llm` package is published on npm (`next`: `0.2.1-rc.2`),
  so importing the vocabulary is technically possible — but it would not bring
  the three wire codecs (they live in `pi-ai` and in the DeepSeek adapter), and
  its service is a Cordis plugin. Hydrogen therefore reuses the pattern —
  canonical IR + one adapter per family + shared base — not the package.

## Hydrogen's implementation

The mapping from DSH to Hydrogen is one-to-one:

| DSH concept | Hydrogen location |
| --- | --- |
| Canonical context vocabulary | `server/src/core/ir/` — `Request`/`Response` over `Message`/`ContentPart` (`content.ts`), `GenerationParams` (`params.ts`), `Usage` (`usage.ts`), `StreamEvent` (`stream.ts`) |
| Adapter contract (canonical request) | `server/src/core/ir/request.ts` — abstract `Request` (`render`, `send`, `relay`) |
| Adapter contract (shared outbound steps) | `server/src/core/format/base.ts` — `WireRequest` owns `construct`, `send`, `relay` once |
| Adapter contract (canonical reply) | `server/src/core/ir/response.ts` — abstract `Response` (`renderSelf`, `withThinkingFormat`, `render`, `fabricate`, `toLogPayload`) |
| Per-wire adapters | `server/src/core/format/completion.ts` (Chat Completions), `anthropic.ts` (Anthropic Messages), `responses.ts` (OpenAI Responses) — each supplies only `parse`, `render`, `parseResponse`/`parseStream`, `renderSelf`/`serializeStream` |
| Shared wire helpers | `server/src/core/format/wire.ts` — tool declaration/choice shapes, file-id ownership, OpenAI-family usage keys, passthrough |
| Adapter registry | `server/src/core/format/registry.ts` + the side-effect imports in `format/index.ts` |
| Transport | `server/src/core/upstream/roundtrip.ts` — `sendBuffered` / `relayStream` |

The two directions are:

```
upstream wire ──parse/parseStream──▶ canonical Response / StreamEvent
client wire  ◀─render/renderSelf/serializeStream── canonical Response / StreamEvent

client wire ──parse──▶ canonical Request ──render──▶ upstream wire
```

Same-family traffic takes the same path (the canonical shape preserves the
same-family data it can: native signatures, raw tool declarations, cache
control, file ids), so a "same format" request is a translation too — never a
bypass with its own rules.

## Rules for changing a protocol

1. A new protocol is a new `Request`/`Response` subclass extending
   `WireRequest`/`Response`, registered through `registerFormat`, and imported
   from `format/index.ts`. It must not import another family module.
2. Family-specific mapping stays in the family module: request/reply parse and
   render, stop-reason tables, tool-schema shape, SSE event names, provider-state
   stripping. These look alike across families but differ in exactly the details
   that make a protocol a protocol.
3. Wire-independent behavior belongs on the base classes or in `wire.ts`
   (usage key pairs, tool list rendering, file-id ownership, `tool_choice`
   string cases, effort vocabulary). If two families need the same rule, extract
   it there instead of copying it.
4. Cross-family behavior must fail explicitly, not guess: a provider-native tool
   or file id that the target API did not issue is rejected with
   `FormatConversionError` (`assertToolFamily`, `assertOwnFileId`).
5. Never introduce a family-to-family function (`toAnthropic(openaiBody)`).
   If a conversion seems needed, it is a missing canonical field.

## What must stay per family (do not unify)

- Parameter parsing tables: token-ceiling key (`max_tokens` /
  `max_completion_tokens` / `max_output_tokens`), stop field, structured-output
  wrapper, native thinking objects (`anthropicThinking`, `responsesReasoning`,
  `responsesText`).
- `RESERVED` sets: they decide which client keys replay upstream; merging them
  changes passthrough behavior.
- Stop-reason tables: `pause_turn`, `refusal`, `content_filter` and the
  Responses `sawToolCall` derivation are not the same mapping.
- Usage conventions: Anthropic reports an EXCLUSIVE input split (folded at parse,
  restored at render — see `ir/usage.ts`); the OpenAI-shaped wires report an
  inclusive count. The Anthropic split is not an OpenAI detail and must not be
  folded into the OpenAI helper.
- SSE state machines: terminal-event definitions, content-block lifecycles and
  snapshot synthesis differ. `parseStream`/`serializeStream` remain per family;
  only the surrounding skeleton is shared.

## Verification

The behavior net for this layer is the existing regression suite: the 3×3
ingress/egress matrix (buffered and streamed) in
`server/test/conversionMatrix.test.ts`, fidelity per roadmap item in
`server/test/conversion.test.ts`, same-family losslessness in
`server/test/sameFamilyFidelity.test.ts`, plus `format`, `protocolRegression`,
`staleReasoning`, `redactedThinking`, `thinking*` and `largeToolArguments`.
Run `npm run typecheck` and `npm test` after touching any format module.

## Refactor record (2026-10-21)

The canonical-context flow was already correct; the three adapters nevertheless
repeated wire-independent code: `construct`/`send`/`relay` were byte-identical
in all three request classes; the OpenAI usage mapping was written four times
(Chat and Responses, buffered parse/render plus streamed finish) with only the
key spelling varying; the six effort words, the tool-list render skeleton, the
OpenAI `tool_choice` cases and the foreign-file-id sentence were copied per
family; and the Anthropic buffered parse rebuilt the canonical usage object
inline instead of reusing its own helper.

Consolidated (behaviour-preserving):

- `format/base.ts` — `WireRequest` owns `construct`, `send` and `relay` once;
  the three families inherit them. `WireRequest` is now exported from the barrel
  for anyone adding an adapter.
- `format/wire.ts` — `renderToolList`, `parseOpenAiToolChoice` /
  `writeOpenAiToolChoice`, `assertOwnFileId`, and the OpenAI usage key pairs +
  `parseOpenAiUsage` / `renderOpenAiUsage`.
- `ir/params.ts` — `EFFORT_LEVELS` / `asEffortLevel` (the one effort vocabulary).
- Anthropic reuses `usageOf` (buffered parse) and `streamUsage` (buffered render)
  so its two paths emit the same usage object.

No existing export, wire shape or error message changed. Verification:
`npm run typecheck` passed; `npm test` passed on this tree — server 87 files /
1932 tests (the 1887-test baseline at `05f79da` plus 45 new architecture tests
in `server/test/protocolContext.test.ts`), web 9 files / 99 tests, release
10/10; `npm run build` passed, and the built server boots and answers
`/healthz` 200 while unauthenticated `/v1/*` still returns 401.

## DSH algorithm audit and adopted behaviour (2026-10-21)

The DSH source (MIT, commit `687f282`) was read module by module and compared
with this layer. The full audit — defect table, DSH citations and the rules that
were deliberately not adopted — lives in
[`docs/qa/dsh-parity-audit-2026-10-21.md`](../qa/dsh-parity-audit-2026-10-21.md).
No DSH or pi-ai package is imported; only the algorithms were re-expressed on the
existing canonical IR.

Adopted:

- **First-seen block order** (`packages/llm/llm/src/assembler.ts`, the
  `order`/`ensure` rule). The buffered collector now assembles parts in arrival
  order instead of hoisting reasoning to the front and tool calls to the end, so
  a buffered response contains the same block sequence the streamed wire showed.
- **One keep/drop decision for a truncated turn** (`assembler.ts`
  `assembled()`; `llm-deepseek/src/translate.ts` exempts max-tokens for the same
  reason). A `length`/max-tokens finish drops every tool call before it can be
  executed or re-emitted: `guardToolArguments` stops validating tool JSON on that
  finish, and `pruneTruncatedToolCalls` applies the drop in both buffered paths.
- **A malformed frame is an error, not a skip** (`llm-deepseek/src/sse.ts`
  `MALFORMED_RESPONSE`). A data frame that is neither JSON nor a known keep-alive
  (`ping`, empty) throws `MalformedStreamError`; a completely unreadable 200
  body stays retryable like a dropped connection (`steps.ts`).
- **Classify rejections from `code` + message, not one generic field**
  (`llm/src/error.ts`, canonical context-overflow code). Context-window and
  oversized-request failures map to 400/413 instead of an anonymous 502, and an
  `{error:{…}}` envelope is unwrapped.
- **Cumulative usage** (`llm/src/assembler.ts` last-writer-wins over the stream,
  `llm-deepseek/src/translate.ts` usage accumulation). The collector merges the
  terminal usage object onto the running snapshot instead of replacing it, so a
  counter the terminal event omits (cache reads on some gateways) survives.
- **Terminal lifecycle status is not an answer** (`llm-pi-ai/src/stream.ts`
  stop-reason mapping). A streamed `response.completed` carrying
  `failed`/`cancelled`/`queued`/`in_progress` is a failure, matching the
  non-streaming path.
- **Raw JSON argument strings** (`llm/src/types.ts` `tool-call.arguments`,
  `assembler.ts` block-end, docs `:299`). `ToolUsePart.argumentsText` /
  `argumentsOrigin` keep the wire's exact argument text whenever re-serializing
  the parsed value would change it (key order, number spelling, `1e400`);
  same-family renderers, buffered responses and fabricated streams replay it,
  other families render the parsed `input`.
- **Malformed lifecycle frames** (`llm-deepseek/src/translate.ts` duplicate
  `message_start` check). A second Anthropic `message_start` is ignored: the
  first identity and usage win instead of a second `start` rewriting accounting.
- **Wire-expressible content survives the round trip** (`llm/src/content.ts`
  block vocabulary). Images inside a Responses `function_call_output` stay in
  the canonical tool result instead of being flattened to text (files still have
  no canonical tool-result slot).

Deliberately not adopted: disjoint usage counters (Hydrogen's inclusive canonical
convention and per-wire restoration are documented in `ir/usage.ts`), raw JSON
tool-argument strings *unconditionally* through the whole IR (the parsed value
stays authoritative; the exact text is kept only where re-serialization would
change it), strict rejection of unknown stop reasons, and treating a missing
finish reason as truncation (a proxy must tolerate compatible upstreams that omit
it). The audit document records each remaining difference and its evidence.

## History

The pre-rewrite pairwise converters (`server/legacy/core/formats/openai.ts`,
`anthropic.ts`, `openaiResponses.ts`, and their `util`/`stream` helpers) were the
"old conversion code". They were kept only as a reference during the canonical-IR
rewrite and deleted in v2.1.8 (commit `0979a7c`). Do not recreate that shape.
