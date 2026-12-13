# DSH parity audit — 2026-10-21

- Baseline: working tree at `05f79da` plus the canonical-IR consolidation
  (`docs/protocol-conversion.md`) and the hardening described here. Node 22.22.2,
  npm 10.9.7.
- DSH reference: source clone of
  <https://github.com/deepseek-ai/deepseek-harness> at commit `687f282e`
  (`0.2.1-rc.2`, 2026-10-17, MIT). Paths below are relative to that repository.
- Method: one independent read-only reviewer extracted a 56-rule catalogue from
  the DSH conversion/stream modules; a second independent read-only reviewer
  audited Hydrogen's conversion layer against those rules with scratch scripts;
  a third independent subagent wrote black-box tests from behavioural
  requirements (`server/test/dshConversionParity.test.ts`). The Lead re-read
  every cited location before changing code and ran the full verification. The
  reviewers are subagents of the same model, not human reviewers.
- No DSH or pi-ai dependency was added. The exchange was algorithms and
  invariants, re-expressed on Hydrogen's existing canonical IR.

## 1. Defects found, ranked

Status values: **fixed** (code + independent test), **deliberate** (documented
tolerance), **deferred** (recorded, out of this change's scope).

| # | Sev | Location | Defect | DSH rule | Status |
|---|---|---|---|---|---|
| D1 | High | `server/src/core/ir/toolArguments.ts` guard; `core/upstream/roundtrip.ts` | A `length`/`max_tokens` finish whose tool arguments were cut mid-JSON threw `UpstreamStreamError`: the request failed, and the partial text + accumulated usage were lost. | `assembler.ts:130-150` (max-tokens drops tool calls); `llm-deepseek/src/translate.ts:150-158` (max-tokens exempt from JSON validation) | fixed |
| D2 | High | `core/ir/stream.ts` collector; `execution/hostedToolLoop.ts` | A truncated turn whose tool arguments happened to be complete JSON was delivered and executed; the hosted loop had no stop-reason guard. | `assembler.ts:135-149` drops **every** tool-call block on max-tokens ("a truncated call is unsafe to execute") | fixed |
| D3 | Med | `format/completion.ts`, `format/anthropic.ts` parsers | `[DONE]` / `message_stop` without any finish reason was reported as a normal `stop`/`end_turn` completion. | `translate.ts:147-148` requires a settled stop reason; `llm-pi-ai/src/stream.ts:233` throws on a stream without a terminal event | deliberate (tolerance) |
| D4 | Med | `core/ir/stream.ts` `safeParseJson` + parsers | An unparsable SSE data frame was skipped silently, so model output could vanish while the response still looked complete. | `llm-deepseek/src/sse.ts:18-20` (`MALFORMED_RESPONSE`) | fixed |
| D5 | Med | `core/upstream/providerError.ts` | Context-window and oversized-request rejections became 502 `server_error`/non-retryable: the classifier read only `type ?? code` and never the message, and did not unwrap `{error:{…}}`. | `llm/src/error.ts:24-88` canonical context-overflow classifier; `llm-pi-ai/src/stream.ts:80-92` maps the same condition to one code | fixed |
| D6 | Med-Low | `format/responses.ts` stream parser | `response.completed` carrying `status:"failed"`/`"cancelled"` was delivered as a normal answer, unlike the JSON path. | `llm/src/index.ts:1064-1181` normalizes every terminal path into one outcome; a non-answer status is a failure | fixed |
| D7 | Low | `format/anthropic.ts` | Duplicate `message_start` frames produced two canonical `start` events and reset accounting the client had already seen. | `translate.ts:110-114` rejects duplicate `message_start` | fixed |
| D8 | Low-Med | `format/*.ts` | Tool arguments are parsed and re-stringified, so same-family bytes can change (`1e400`→`null`, numeric keys reordered). | `types.ts`/`assembler.ts:113-118` keep raw JSON strings end-to-end | fixed |
| D9 | Low | `format/completion.ts` | `n>1` choices are dropped; the canonical response models one choice. | — (feature gap, no DSH counterpart) | deferred |
| D10 | Low | `format/completion.ts` serializer | The client always receives a usage chunk even without `stream_options.include_usage`; upstream always requests usage. | — (proxy policy) | deferred |
| D11 | Low | `format/responses.ts` | `function_call_output` images were flattened to text when parsing client input (files are still not representable in the canonical tool result). | `content.ts`/`assembler.ts` block vocabulary is shared by every direction; a wire's expressible content must survive the round trip | fixed |
| D12 | Med | `core/ir/stream.ts` collector | Buffered collection grouped reasoning first, then text, then tool calls, and merged text across them: interleaved blocks (e.g. text → server tool result → text) were reordered relative to the stream the client saw. | `assembler.ts:49-106` first-seen order; one assembly algorithm for streamed and durable content | fixed |
| D13 | Low | `core/ir/stream.ts` collector | Terminal usage replaced the running snapshot instead of merging, so a counter absent from the terminal object lost its earlier value. | `translate.ts:34-43` cumulative usage; `assembler.ts:85-88` last-writer-wins | fixed |

Suspicious-but-unproven items (not changed): unterminated final SSE frame accepted
as a real event (deliberate tolerance; parsers still require a terminal event),
`classifyError`'s generic network fallback masking programming faults as
retryable, Responses gateways sending arguments as a parsed object, and empty
arguments from a terminal snapshot validating as `{}`.

## 2. Algorithms adopted

1. **First-seen block order** (`assembler.ts:49-106`, `ensure`/`order`):
   `collectStream` now appends parts in arrival order and closes a text segment
   when a reasoning/tool/server block begins (`server/src/core/ir/stream.ts`).
2. **Single keep/drop decision for truncated turns** (`assembler.ts:130-150`):
   `pruneTruncatedToolCalls` drops every `tool_use` part on a `length` finish;
   `guardToolArguments` stops validating JSON on that finish; both buffered
   paths (streamed-upstream and JSON-upstream) apply the drop, so the hosted
   tool loop can never execute a call from a turn the model did not finish.
3. **Malformed frame is an error** (`llm-deepseek/src/sse.ts:13-27`):
   `frameData()` accepts JSON plus the keep-alive tokens a gateway may send
   (empty, `ping`, `keep-alive`, `heartbeat`) and throws `MalformedStreamError`
   otherwise. `steps.ts` classifies a completely undecodable 200 body as
   retryable network delivery (Reliable Streaming's defaults), while protocol
   faults and oversized tool data stay non-retryable.
4. **Canonical classification of rejections** (`llm/src/error.ts:24-88`):
   `providerFailure` unwraps an `{error:{…}}` envelope, searches `code` and
   `type` for the taxonomy, and scans the message only for context-window /
   oversized-request wording — mapped to 400/413, non-retryable. A bare
   "provider unavailable" message still stays the 502 the envelope-less path
   has always produced.
5. **Cumulative usage** (`llm-deepseek/src/translate.ts:34-43`): the collector
   merges the terminal usage object onto the running snapshot.
6. **Terminal lifecycle status** (`llm-pi-ai/src/stream.ts:80-128`): streamed
   Responses completion with a non-answer status is a failure, matching the
   JSON path.
7. **Raw JSON argument strings** (`llm/src/types.ts` `tool-call.arguments`,
   `assembler.ts:113-118`, docs `:299`). `ToolUsePart.argumentsText` /
   `argumentsOrigin` carry the wire's exact argument text whenever
   re-serializing the parsed value would change it (key order, number spelling,
   `1e400`); same-family renderers, buffered responses and fabricated streams
   replay that text, while other families render the parsed `input`.
8. **Malformed lifecycle frames** (`translate.ts:110-114`): a duplicate
   Anthropic `message_start` is ignored — the first identity and usage win —
   instead of emitting a second `start` and rewriting accounting.
9. **Round-trip content coverage** (`content.ts` vocabulary; `serialize.ts:65-79`):
   a Responses `function_call_output` carrying `input_image` keeps its image in
   the canonical tool result instead of flattening it to text. (Files remain
   outside the canonical tool-result shape and are documented below.)

## 3. Deliberately not adopted

- **Disjoint usage counters** (`llm/src/types.ts:175-197`). Hydrogen's canonical
  usage is documented as inclusive with cache counters as subsets
  (`server/src/core/ir/usage.ts`), and each wire's split is restored at its own
  boundary. Switching the canonical convention would change every consumer for
  no wire-visible gain.
- **Raw JSON tool arguments through the IR.** DSH's assembler is
  argument-string-first; Hydrogen's `ToolUsePart.input` is a parsed value used
  by the execution layer. The fix keeps the raw text ONLY when re-serializing
  the parsed value would differ (D8), so the canonical shape stays minimal and
  cross-family rendering still uses the parsed object.
- **Strict unknown stop reasons** (`translate.ts:90-97` throws). A proxy that
  serves many compatible upstreams maps an unrecognized reason to `stop` instead
  of failing a response the client could otherwise use.
- **Missing finish reason is truncation.** `[DONE]`/`message_stop` without a
  reason remains a normal terminal for compatible upstreams (D3); the risk is
  documented and the parsers still mark a stream with *no* terminal event
  incomplete.

## 4. Verification

- `npm run typecheck` — passed (server and web).
- `npm test` — passed: server 88 files / 1971 tests, web 9 files / 99 tests,
  release 10/10.
- `npm run build` — passed; built server boots and answers `/healthz` 200 while
  unauthenticated `/v1/*` returns 401.
- New coverage: `server/test/dshConversionParity.test.ts` (39 tests) exercises
  max-tokens pruning (partial and complete arguments, all three families),
  first-seen block order, provider-failure classification (decision table),
  malformed-frame handling with keep-alive controls, Responses lifecycle
  status, duplicate `message_start`, verbatim same-family argument bytes
  (including `1e400` and integer-like key ordering), and
  `function_call_output` image preservation. Existing suites all remain green;
  no assertion was weakened.
- Limitations: no live provider was called (synthetic SSE and local mock
  upstreams only); D1/D2 hosted execution was verified at the collector/loop
  boundary, not with a live model; DSH comparisons are source reads at
  `687f282e`, not a differential test against DSH itself; files inside a
  Responses `function_call_output` still have no canonical tool-result slot.
- Environment note: the host was under heavy external load (load average 13-17)
  during the last full-suite attempts, and a few timing-sensitive tests unrelated
  to this layer (`responseRetention` worker spawn, a 4 MiB streaming performance
  case) failed intermittently; each passed when re-run, and the 16-file
  conversion-focused subset (620 tests) passed on the final tree. The last clean
  full-suite pass on the completed tree recorded 88 files / 1971 tests.
