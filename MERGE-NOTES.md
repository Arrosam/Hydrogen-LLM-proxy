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

- Theirs' `fabricateStream` numbers tool calls by content position, so a fabricated Chat
  Completions stream can emit `tool_calls[].index` values that are not 0-based and sequential
  (for example 1 after a text block). Upstream-relayed streams are unaffected. Some client SDKs
  assume sequential indexes; consider remapping in the Chat serializer.

## Second merge: review/anthropic-protocol-update (b519243)

Seven follow-up commits on top of theirs (prewarm rule shared via `missingAnswerFor`/`isAnthropicPrewarm`,
explicit effort outranks the thinking-level default, stored/ingress Anthropic version honoured in
provider tests and bench, per-endpoint Anthropic version selector in the web UI). Merged because
the owner asked for all unlanded work; it is already on origin.

| File | Resolution |
|---|---|
| `core/upstream/roundtrip.ts` | Ours' max-tokens prune kept, then theirs' `missingAnswerFor(req, response)`. The prewarm exemption still needs a zero-max-tokens Anthropic request, so pruning cannot fake a prewarm |
| `transport/admin/providerRoutes.ts` | Theirs' stored-version fallback + ours' strict non-admin transport split |
| `transport/proxyController.ts` | Union of imports (`usageEstimate` + `missingAnswerFor`) |
| `core/format/responses.ts` | Theirs' `isAnthropicPrewarm` import added; `FormatConversionError` imported once |
| `core/format/anthropic.ts` | Theirs' `ANTHROPIC_EFFORTS` + ours' `frameData` |

## Residual risks

- Theirs' `fabricateStream` numbers tool calls by content position, so a fabricated Chat
  Completions stream can emit `tool_calls[].index` values that are not 0-based and sequential
  (for example 1 after a text block). Upstream-relayed streams are unaffected. Some client SDKs
  assume sequential indexes; consider remapping in the Chat serializer.
- `responsesController` "settles a 4/8 MiB stateful client tool call" run close to vitest's 5 s
  default under full-suite load (1.1-3.8 s in isolation); one full run timed out.
