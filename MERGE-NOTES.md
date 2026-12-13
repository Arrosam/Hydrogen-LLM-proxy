# Merge notes: feat/anthropic-protocol-update into main (pre-rewrite landing)

- Ours: `main` = `bd80db0` (security remediation + DSH-alignment/protocol-conversion work, v2.3.1-preview.1).
- Theirs: `feat/anthropic-protocol-update` = `a22ba6d` (Anthropic GA codecs, per-endpoint Anthropic version, native-history provenance).
- Merge base: `05f79da`. Integration branch: `integrate/pre-rewrite`.
- Rule applied: no protocol feature from either side is dropped; provider-private replay data
  (thinking signatures, redacted thinking payloads, Responses encrypted reasoning / item ids,
  reasoning origin) is preserved on every path.
- Self-review only; no independent reviewer took part.

## Textual conflicts

| File | Ours | Theirs | Resolution |
|---|---|---|---|
| `core/upstream/roundtrip.ts` | Prune tool calls of a max-tokens turn before the missing-answer check | Third `missingAnswerReason` argument: Anthropic zero-max-tokens cache prewarm is not a missing answer | Both: prune first, then the three-argument check |
| `transport/admin/providerRoutes.ts` | Non-admin model discovery uses the strict client-URL transport and no proxy | `anthropicVersion` passed to discovery | Both: shared `target` object carries `anthropicVersion`; admin/non-admin transport split kept |
| `core/format/wire.ts` | `FileSource`, `Usage` imports | `ContentPart`, `StreamEvent` imports | Union |
| `core/format/responses.ts` | `renderToolList` / `writeOpenAiToolChoice` refactor | `anthropicEffort` mapped into `reasoning.effort` | Ours' helpers + theirs' reasoning line. Also restored the `FormatConversionError` import: ours removed its last use, theirs added a new one (prewarm guard) |
| `core/format/anthropic.ts` (8 hunks) | `WireRequest` base, `asEffortLevel`, `assertOwnFileId`, `renderToolList`, `frameData` + `[DONE]` sentinel, duplicate `message_start` guard, `usageOf`/`streamUsage` (5-arg), `family:"anthropic"` on `tool_start` | Full GA codec rewrite: version handling, native block states, signature accumulation + `decodeReasoning` at block stop, raw GA usage details, response metadata, call metadata | Theirs as base; every ours change ported: imports unioned, `renderToolList` shape extended with theirs' `...t.anthropic` and `strict`, `started` guard kept, `family:"anthropic"` added to theirs' `tool_start`. Usage helpers: theirs' `usageOf(raw)`/`streamUsage(usage)` (a superset: also keep raw GA usage details); `renderSelf` now calls `streamUsage` so buffered and streamed usage share one emitter (ours' intent) |
| `core/ir/stream.ts` (17 hunks) | First-seen-order assembler; max-tokens tool-call prune; deferred strict argument parsing; `argumentsText`/`argumentsOrigin` (raw JSON arguments); `resultOnly` server tools + name fallback; cumulative usage at finish; `family` on `tool_start`; fabricated tools replay `argumentsText` | Slot/index assembler (shared provider index namespace, `text_start`/`text_stop`, citations, `content_part` placed back at provider index, metadata-only signed/redacted reasoning kept at start position), `anthropic` metadata on start/finish/tool_start, fabricated stream uses content index | `collectStream` rewritten as theirs' slot assembler with ours' rules grafted on: deferred parsing + prune, `argumentsText`, `resultOnly` (no call slot), name fallback, cumulative usage merged with theirs' `anthropic` metadata. Reasoning keep rule is theirs' (`signature !== undefined`: an empty signature is still replay data). `StreamEvent.tool_start` carries both `family` and `anthropic`. `fabricateStream` uses theirs' content index plus ours' `family` and `argumentsText` |

## Semantic conflicts found by the test suite (after textual resolution)

1. `anthropicGaStream` UC10 (theirs): EOF inside a tool argument must report `incomplete`, not throw.
   Ours' deferred strict parse threw. Fix: strict `parseToolArguments` on a clean finish; on an
   incomplete stream the cut-off arguments are parsed leniently (theirs' previous behavior), and the
   result stays `incomplete`.
2. `dshConversionParity` A3 (ours): Anthropic max_tokens must drop a truncated tool call. Theirs'
   new parser strictly parsed tool JSON at `content_block_stop`, before `stop_reason` arrives. Fix:
   client `tool_use` arguments are validated only by `guardToolArguments` at the terminal finish
   (it exempts max-tokens and still fails malformed complete JSON, which theirs' tests require);
   `server_tool_use` blocks are still parsed at block stop. The A3 fixture lacked a
   `content_block_stop` for text block 0; theirs reports `message_stop` with an open block as
   incomplete (stricter GA rule), so the fixture now sends that frame. Assertions are unchanged.
3. `protocolContext` EP (ours): theirs marks Anthropic-parsed messages `anthropic: true`
   (native, append-only history; it keeps signed thinking in its original block order). The
   exact-shape expectation now includes that flag for Anthropic ingress. Still `toEqual`.

## Residual risks (not changed by this merge)

- **CLOSED on `feat/dsh-mode-rewrite` (card C6, owner decision O7; closure recorded by C13).** `OpenAICompletionResponse.serializeStream`
  now maps each new canonical tool index to the next ordinal (`ToolOrdinals` in `server/src/core/format/completion.ts`)
  for both `tool_start` and `tool_args_delta`; the canonical index is unchanged. The original entry follows for history.
- **Chat Completions `tool_calls[].index` is not 0-based / sequential (deferred to the rewrite; not fixed here).**
  - Where it is emitted: `OpenAICompletionResponse.serializeStream` in `server/src/core/format/completion.ts`,
    cases `"tool_start"` and `"tool_args_delta"`, which copy the canonical event's `ev.index` straight into
    `delta.tool_calls[0].index`.
  - Expected (OpenAI Chat streaming convention, which client SDKs use to accumulate calls): the n-th tool call
    of a choice has `index` n-1, so the first call is 0 and later calls follow without gaps.
  - Actual: the canonical `tool_start` index is a content-block position, not a tool ordinal:
    1. Fabricated streams, NEW with this merge: `fabricateStream` in `server/src/core/ir/stream.ts` iterates
       `data.content.entries()` and emits `tool_start`/`tool_args_delta`/`tool_stop` with the content
       position (theirs' shared index namespace, which `collectStream` relies on). Probe: content
       `[text, tool_use, tool_use]` serialized to Chat gives indexes `[1, 2]`, expected `[0, 1]`. On
       `bd80db0` this path used a separate `toolIndex` counter and gave `[0, 1]`. Callers:
       `Response.toStream` (`core/ir/response.ts`), `transport/responseWire.ts`, buffered-chain replay in
       `execution/modelService.ts`.
    2. Anthropic upstream relayed to a Chat client, PRE-EXISTING on `bd80db0`: `AnthropicResponse.parseStream`
       emits `tool_start` with the Anthropic `content_block` index. Probe: text block 0 + tool_use block 1
       gives index `[1]`, expected `[0]`. Other cross-family relays (for example Responses `output_index`)
       were not probed.
  - Suggested fix (rewrite plan): in `OpenAICompletionResponse.serializeStream`, map each new `ev.index` to the
    next ordinal (a per-stream Map) and use that ordinal for both cases; keep the canonical index unchanged.
- `responsesController` "settles a 4/8 MiB stateful client tool call" run close to vitest's 5 s
  default under full-suite load (1.1-3.8 s in isolation); one full run timed out.

## Deferred C13 deletions (manager ruling, card C13 partial)

C13 landed partially (`card/c13`, fast-forwarded into `feat/dsh-mode-rewrite`). The deletions below are
**deferred**: tests that pass today still exercise them, and the implementation side does not edit tests.
Order: (1) the test-side session updates or moves the superseded expectations (the known 94 server + 6 web
failures, and the tests named below) and registers each change in TEST-CHANGES.md; (2) a follow-up C13 pass
deletes the items and proves with the compiler that no reader is left.

| Deferred deletion (ARCH 2.4 / 11.2 C13) | Still used by (source) | Blocking tests that pass today |
|---|---|---|
| `server/src/core/format/forwardEnvelope.ts` (no production caller since C9; re-exports `replacementToolId` from `registry.ts`) | none | `server/test/forwardEnvelope.test.ts` imports `stripForwardEnvelopes` (138 passing, 47 in the known set) |
| `server/src/core/format/reasoningBridge.ts` (`encodeReasoning`, `encodeRedacted`, `decodeReasoning`, `chatReasoningDetails`, `parseChatReasoningDetails`) | unsealed presentation and v1 decoding in `anthropic.ts`, `completion.ts`, `responses.ts` | `server/test/fixtures/rewrite/harness.ts` (every T-suite), `server/test/redactedThinking.test.ts` |
| `stripStaleReasoning`, `orderReasoningFirst` (`core/ir/content.ts`) | `responses.ts` render without a replay policy; `anthropic.ts` render of non-Anthropic messages | `server/test/staleReasoning.test.ts` (26 passing) |
| `ReasoningPart` `origin`, `signature`, `itemId`, `redacted`; `reasoning_start/stop` `id`, `signature`, `redacted`, `origin`; `isRedactedReasoning` pre-rewrite branch | about 95 references in 16 source files | about 39 test files construct parts with these fields |
| Every branch commented "until card C13" (unsealed pre-rewrite presentation, v1 chained-upstream decoding, absent `replayPolicy` meaning the old output) | `anthropic.ts`, `completion.ts`, `responses.ts`, `core/ir/stream.ts`, `core/ir/thinkingReplay.ts` | the codec and proxy suites asserting the old output |
| `SendTarget.url` / `ResolvedTarget.url` (superseded by `urls`) and the `url` fallbacks in `roundtrip.ts` and `modelService.ts` | `core/upstream/transport.ts`, `catalog/catalog.ts`, `benchRoutes.ts` | tests that build send targets with `url` only |

Card metadata (`CARDS.IMPLEMENTED` in `server/test/fixtures/rewrite/constants.ts`): C7 and C8 are
listed as implemented (they are merged; their gated cases run, the same metadata `test/rewrite-tests`
carries since its unit E together with the fixture fixes those cases need). C13 stays pending: its
deletions above are deferred and its two gated cases (`architectureRules` core/ir value imports,
`replayEnvelope` T4 legacy closure) still fail when enabled. C13 enters IMPLEMENTED after the follow-up pass.
