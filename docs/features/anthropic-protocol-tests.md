# Anthropic GA protocol — independent use cases and test plan

## Feature card and independence boundary

- **Status:** approved scope; test-first authoring, implementation/acceptance/release not yet claimed.
- **Inspiration:** integrate the current GA Messages API without corrupting conversation authority, native tool provenance, citations, accounting, or older clients.
- **Baseline:** `05f79dac552523fb155193a5c9716771d6bb8fe0`, branch `feat/anthropic-protocol-update`.
- **Author:** independent delegated test author. Read repository rules, workflow, existing tests/config/scripts and official sources only; no production implementation or parent edits. Implementation author must not inspect these assertions or change them.
- **Scope:** Messages API version migration, GA request/response/stream fidelity and public HTTP boundaries. Only EP, BVA, Decision Table and State Transition classifications are used. Requirements explicitly authorize writing the plan and tests; no additional case-signoff pause is required.
- **Excluded:** Admin/Analytics APIs, live models, paid providers, beta compaction/fallback/context management/inline tools/turn-scoped controls. Only beta-adjacent negative checks are non-null `thread` rejection and untrusted client attribution-header isolation.
- **Data:** synthetic credentials, disposable database and loopback upstream only. No `.env`, `.npmrc`, production database or credential reads. Fixtures never execute tools or download document URLs. The server's own temporary logs/persistence are destroyed at teardown. Upstream prompt caching/diagnostics retention is not a promise of zero local retention.
- **Runtime:** Node 22 >=22.12 required. Parent owns isolated runtime/dependency bootstrap; no install or execution during initial authoring. GraphFlow MCP and CLI unavailable; explicit plan and targeted test-only reads used instead. No GraphFlow run descriptor was opened.
- **Rollback:** remove the new independent test files/plan only if feature rollback is authorized; do not weaken existing tests or assertions to obtain green.

## Authorized version-format decision (second tests-only change)

After initial tests-only commit `25aed3bf1e1995245c5cfea9a49ffc3f03374e68`, the user explicitly replaced the proposed single effective-version precedence rule: **each Anthropic version is a distinct ingress/egress request format.** The client header selects ingress parsing only. The operator's provider/endpoint version setting independently selects conversion and the emitted upstream header; the client header must never mutate that setting. The parent communicated this authorization on 2026-11-13 before production implementation/test execution. This decision, not production evidence, authorizes changing only the earlier header-dependent assumptions.

- Latest ingress rejects removed sampling and invalid latest message structures even when the configured upstream is legacy.
- Legacy ingress may accept legacy syntax, but conversion to configured latest must explicitly reject removed sampling/direct assistant documents/user nonempty citations rather than strip or rewrite semantics.
- Legacy-to-legacy keeps original semantics. Compatible requests convert in all four version directions, and egress always uses its configured version.
- Normal service fallback may attempt a legacy provider after the latest target rejects conversion; only the legacy provider receives the unchanged legacy request.
- Final user approval: public provider/alternate endpoint config `anthropicVersion` accepts `2023-06-01`, `2026-10-21`, null or omission. Missing ingress headers and omitted/null upstream versions independently default to legacy `2023-06-01` (new and existing configurations). Unknown supplied ingress versions reject. Typed upstream configuration is authoritative over contradictory raw `extraHeaders` version headers. Each alternate endpoint uses its own version/default rather than inheriting primary configuration.
- Source ingress errors and explicit unsupported-request conversion exhaustion return HTTP 400. `FormatConversionError` is eligible for normal compatible service fallback; no silent field loss/defaulting.
- Assertion freeze exception is limited to this explicit user decision and already-reported official-schema corrections. All unrelated assertions remain unchanged.

## Official source ledger

Fetched by the test author on 2026-11-13 (Pacific/Auckland). Prose is current documentation; exact wire schemas are pinned to Python SDK **v2.8.0**, not mutable main.

| ID | Official source | Contract used |
|---|---|---|
| S1 | https://platform.claude.com/docs/en/api/versioning.md | Explicit version; additional enum/event variants; latest breaking validation |
| S2 | https://platform.claude.com/docs/en/api/migration-2026-10-21.md | Sampling keys removed even at defaults; assistant-direct documents invalid; user text nonempty citations invalid including search results; nested native tool documents remain valid; Bearer authentication migration |
| S3 | https://platform.claude.com/docs/en/build-with-claude/thinking.md | Adaptive/enabled/disabled/between_tools; summarized/omitted display; exact opaque signatures and redacted blocks |
| S4 | https://platform.claude.com/docs/en/build-with-claude/preserved-thinking.md | Append-only history and exact assistant-turn replay; proxy must not rewrite signed history |
| S5 | https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages.md | GA system messages keep authority at their position; no beta tool changes or clear_at coverage |
| S6 | https://platform.claude.com/docs/en/build-with-claude/citations.md | Text/content document sources, context, citations, distinct text blocks, 0-based character/block and 1-based page ranges; citations_delta |
| S7 | https://platform.claude.com/docs/en/build-with-claude/structured-outputs.md | output_config.format JSON schema, coexistence with effort/strict tools |
| S8 | https://platform.claude.com/docs/en/build-with-claude/prompt-caching.md | Cache controls and max_tokens=0 prewarm; no stream/manual thinking/structured output/forced tool choice for zero |
| S9 | https://platform.claude.com/docs/en/build-with-claude/cache-diagnostics.md | Request previous_message_id; null/pending/reason diagnostics; diagnostics on message_start |
| S10 | https://platform.claude.com/docs/en/build-with-claude/streaming.md | Named lifecycle, block indices, cumulative usage, input fragments, unknown events graceful |
| S11 | https://platform.claude.com/docs/en/agents-and-tools/tool-use/tool-reference.md | Tool flags, server-vs-client tools, browser/computer toolsets, caller and toolset_name |
| S12 | https://platform.claude.com/docs/en/agents-and-tools/tool-use/fine-grained-tool-streaming.md | eager_input_streaming; concatenate JSON fragments; malformed input is not an empty valid object |
| S13 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/message.py | diagnostics/container/stop_details/stop_reason/stop_sequence |
| S14 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/usage.py | cache_creation/server_tool_use/service_tier/inference_geo/speed/output_tokens_details |
| S15 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/tool_param.py | strict/input_examples/defer_loading/allowed_callers/eager_input_streaming |
| S16 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/message_create_params.py | max_tokens=0, cache_control, diagnostics, output_config, container |
| S17 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/document_block_param.py | Full document source/context/title/cache/citation config |
| S18 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/tool_result_block_param.py | Nested document/search_result/tool_reference/browser_state; toolset_name |
| S19 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/tool_use_block.py | caller/toolset_name/input |
| S20 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/citations_delta.py | Five citation variant union |
| S21 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/raw_message_delta_event.py | Final container, stop details, stop sequence and usage |
| S22 | https://raw.githubusercontent.com/anthropics/anthropic-sdk-python/v2.8.0/src/anthropic/types/content_block.py | GA native server result union |

Schema self-review before execution/commit: `thinking_config_between_tools_param.py` defines only `type`, so between_tools is tested without display; adaptive/enabled own display coverage. `document_block.py` is the response document shape (source/title/citations), distinct from request document context/cache_control. Stream-start output/thinking tokens both start at zero. These refinements came from official pinned schema reads, not implementation or observed test results.

Additional pinned schemas fetched: `citations_search_result_location.py`, `citations_web_search_result_location.py`, `web_fetch_tool_result_block.py`, `web_fetch_block.py`, `text_editor_code_execution_tool_result_block.py`, `text_editor_code_execution_view_result_block.py`, `code_execution_tool_result_block.py`, `code_execution_result_block.py`, `tool_search_tool_result_block.py`, `tool_search_tool_search_result_block.py`, `browser_state_block_param.py`, `browser_state_tab_entry_param.py`, `server_tool_caller_20260120.py`, `container.py`, `refusal_stop_details.py`, `output_tokens_details.py`, all under the same official v2.8.0 base URL. No third-party source is an oracle.

## Use cases first

These are user goals, not cases inferred from code.

| UC | Actor and goal | Success and alternate outcomes | Sources |
|---|---|---|---|
| UC1 | Existing or modern client selects its Messages contract and authenticates to Hydrogen | Client header selects ingress format only; operator provider/endpoint version independently selects egress/conversion/header. Legacy remains available. Both Bearer and x-api-key authenticate; neither client credential reaches provider; client cannot choose provider workspace/profile | S1,S2; approved Hydrogen boundary |
| UC2 | Modern client discovers invalid legacy request semantics before execution | Latest rejects each removed sampling key, direct assistant document and nonempty user-text citations, including inside search_result; no silent strip. Empty user citations and assistant citations remain valid. Older contract retains compatibility | S1,S2 |
| UC3 | Agent appends instructions/history without corrupting authority or thinking | Mid-conversation system stays system at same position; top-level system is not rewritten. Signed/omitted/redacted thinking and interleaved native/tool/text blocks replay exactly | S3–S5 |
| UC4 | RAG client submits documents and receives auditable claims | Text/custom-content sources, context, titles, citation enablement and cache control survive. All five citation types remain attached to correct separate text blocks in JSON and streaming | S6,S10,S17,S20 |
| UC5 | Tool client keeps its declared execution contract | Flags survive, including explicit false; caller/toolset_name survives; nested tool result document/search_result/tool_reference/browser_state remains structured and ordered | S11,S12,S15,S18,S19 |
| UC6 | Client receives provider-executed tools without confusing them with local tools | Native server_tool_use, object/array/error result payload and caller provenance remain native and replayable; no fabricated local tool call or result flattening | S10,S11,S22 |
| UC7 | Client selects native thinking and structured-output behavior | between_tools and display exact; output_config format and effort coexist; faithful cross-family schema/effort mapping or explicit unsupported rejection, never silent semantic loss | S3,S7,S15,S16 |
| UC8 | Operator prewarms provider prompt cache without an answer | max_tokens 0 reaches provider unchanged and accepts protocol-valid empty response; invalid zero combinations reject; positive-token empty/malformed responses remain failures | S8,S16; existing Hydrogen empty-answer invariant |
| UC9 | Operator observes response termination, diagnostics and billing accurately | Optional metadata/raw reasons retained; streamed usage cumulative snapshots replace not add and retain omitted details, explicit zero overrides; unknown events do not break valid stream | S1,S9,S10,S13,S14,S21 |
| UC10 | Caller cancels or upstream damages a stream | Cancellation closes source and is not successful completion; truncated/malformed input cannot silently become a complete valid answer/tool invocation | S10,S12; existing Hydrogen lifecycle invariants |

## Observable acceptance criteria

- **AC1 / UC1:** treat client ingress and configured provider/endpoint egress versions as independent formats; never let the client header alter upstream configuration; isolate trusted upstream auth/attribution from client auth.
- **AC2 / UC2:** version-gated rejection is explicit HTTP 400, identifies invalid parameter/structure and makes no upstream request.
- **AC3 / UC3:** system role/order and assistant content structure exact on same-family parse/render; cross-family conversion must retain system authority/order, or reject if not faithfully representable.
- **AC4 / UC4:** documents, citation variants and block boundaries survive buffered parse/render, fabricate/collect and native stream parse/serialize.
- **AC5 / UC5:** tool definitions, flags/provenance and nested results roundtrip exactly; unsupported cross-family native features reject before upstream execution.
- **AC6 / UC6:** native server-tool payloads remain object/array as specified, caller unchanged; no synthetic generic local tool dispatch.
- **AC7 / UC7:** thinking display/mode/signatures exact; format+effort preserved and faithfully mapped when possible.
- **AC8 / UC8:** -1 rejected, 0 preserved with empty success, 1 preserved with normal answer; no generic blank-answer weakening.
- **AC9 / UC9:** native diagnostics/container/termination/usage metadata retained in same-family buffered and streaming paths.
- **AC10 / UC10:** unknown events ignored gracefully; errors, truncated streams and cancellation remain non-success and close resources.

## Decision tables

### Version and request validation (independent ingress and egress)

| Rule | Client ingress version | Configured upstream version | Removed sampling key or latest-invalid message structure | Action |
|---|---|---|---|---|
| R1 | 2023-06-01 | 2023-06-01 | present | retain legacy semantics and execute with legacy egress header |
| R2 | 2026-10-21 | either | removed sampling present, even default | ingress 400; no upstream call |
| R3 | 2026-10-21 | either | direct assistant document / user nonempty citations | ingress 400; no upstream call |
| R4 | either | either | absent (including nested native document / assistant citations / empty user citations) | preserve shared semantics; header always configured egress version |
| R5 | 2023-06-01 | 2026-10-21 | present | explicit format-conversion rejection before dispatch; no silent strip |
| R14 | legacy, then latest provider conversion rejects | fallback legacy provider | legacy-only semantics present | normal fallback may send unchanged request only to legacy provider |
| R15 | latest | legacy provider | latest-invalid input | ingress rejection cannot be bypassed through a permissive target |

### Zero-token prewarm

| Rule | max_tokens | stream / enabled thinking / format / forced tool choice | Upstream protocol response | Action |
|---|---|---|---|---|
| R6 | -1 | — | — | 400 before upstream |
| R7 | 0 | absent | valid empty Message | 200, unchanged zero and usage |
| R8 | 0 | any one present | — | 400, no upstream |
| R9 | 1 | absent | answer | 200, unchanged one |
| R10 | positive | absent | empty Message or malformed shape | failure, not empty success |

### Cross-family semantic preservation

| Rule | Feature | Faithful destination representation | Action |
|---|---|---|---|
| R11 | simple JSON schema + high effort | destination schema/effort fields | map schema/effort without losing constraints |
| R12 | native caller/toolset, deferred/eager tools, between_tools, nested native result | no faithful mapping | explicit unsupported rejection, never silently discard |
| R13 | positioned system text | positioned system/developer message possible | keep authority and relative order; never user or hoisted instructions |

There is no client/provider header precedence ladder: ingress and egress are independent. Final defaults are legacy on both boundaries. Unknown supplied ingress versions reject. Typed provider/alternate-endpoint version configuration controls the emitted header, overriding raw extraHeaders case-insensitively. Alternate endpoints default independently to legacy.

## State transitions

| Current state | Event | Next state / observable result |
|---|---|---|
| idle | message_start(metadata) | message open; retain metadata |
| message open | content_block_start(index) | that indexed block open |
| text open | text_delta / citations_delta | append only to that block; no adjacent block merge |
| tool open | input_json_delta fragments | concatenate before parse; preserve caller/toolset metadata |
| thinking open | thinking_delta then signature_delta | retain exact opaque signature and block order |
| block open | content_block_stop(same index) | block closed |
| message open | ping or unknown event | unchanged; valid stream continues |
| message open | message_delta(usage/stop/container) | merge supplied fields, cumulative counters replace |
| message open | message_stop | complete |
| any open state | upstream error / EOF without terminal / invalid JSON tool input | fail or incomplete, never fabricated empty valid tool |
| any open state | consumer return/cancel | source finally executes; no complete answer |

## Bounded case catalogue (latest automated execution: Pass)

The initial authoring state was Not Run. Current statuses reflect the frozen 231-case automated run only; broader manual/regression/release acceptance remains separate below.

Parameterized rows expand to one assertion-bearing test per member. Invalid classes are isolated, so one rejection cannot mask another. Cases use ONLY the four requested techniques.

| TC No. | TC Name | Details | Techniques Used | AC Covered | Expected Behaviour | Status |
|---|---|---|---|---|---|---|
| TC-01 | Convert independent versions | explicit legacy/latest ingress × configured legacy/latest egress, JSON/SSE and fallback | Decision Table (R1–R5,R14,R15) | AC1,AC2 | ingress validates own format; configured egress controls conversion/header only | Pass |
| TC-02 | Authenticate both client forms | Bearer and x-api-key independently; incorrect/missing token | EP | AC1 | authorized forms succeed; wrong/missing fail before provider | Pass |
| TC-03 | Isolate trusted headers | client workspace/profile and credentials with synthetic provider key | EP | AC1 | no client key/profile/workspace reaches upstream | Pass |
| TC-04 | Reject removed keys | latest; temperature 0/1, top_p 0.99/1, top_k 0/1 individually | Decision Table (R2) | AC2 | 400 names key; no upstream | Pass |
| TC-05 | Retain legacy sampling | explicit legacy, each removed-latest key | Decision Table (R1) | AC2 | value retained upstream | Pass |
| TC-06 | Gate assistant document | direct document latest vs legacy; nested web-fetch document valid | Decision Table (R3–R5) | AC2 | latest direct rejected; compatible/nested preserved | Pass |
| TC-07 | Gate user citations | direct/search_result nonempty vs empty; assistant citation | BVA | AC2 | length 0 valid, length 1 user latest invalid, assistant valid | Pass |
| TC-08 | Preserve system instructions | top-level plus positioned system string/block after user | EP | AC3 | exact same-family role/order; other family authority/order or explicit rejection | Pass |
| TC-09 | Replay signed turn | text/thinking/redacted/tool/native blocks interleaved | State Transition | AC3,AC7 | exact order and signatures; no mutation | Pass |
| TC-10 | Preserve documents | source text/content string/content array; context/citations/cache | EP | AC4 | exact structure same-family | Pass |
| TC-11 | Preserve citation locations | char/page/content_block/web_search/search_result variants on distinct texts | EP | AC4 | no merge, pointers retained | Pass |
| TC-12 | Stream indexed citations | block-start citation and later citations_delta across several indices | State Transition | AC4 | citations remain bound to correct block | Pass |
| TC-13 | Preserve tool flags | each flag including explicit false, examples, custom type, caller enum | EP | AC5 | exact wire values | Pass |
| TC-14 | Preserve toolset member | browser/computer toolset declaration, tool_use and tool_result toolset_name | EP | AC5 | namespace/provenance never lost | Pass |
| TC-15 | Preserve nested results | document/search_result/tool_reference/browser_state content | EP | AC5 | original nested objects and order | Pass |
| TC-16 | Preserve native results | search array/error; fetch object/error; code execution and editor/tool-search objects | EP | AC6 | object-vs-array and provenance exact | Pass |
| TC-17 | Stream native server tools | server_tool_use JSON fragments + whole native result blocks | State Transition | AC6 | same payload/order after parse/serialize/collect | Pass |
| TC-18 | Preserve thinking modes | adaptive/enabled/disabled/between_tools, summarized/omitted | EP | AC7 | exact mode/display/budget; no invented configuration | Pass |
| TC-19 | Map structured output | format schema and effort together; high to other families | Decision Table (R11) | AC7 | same-family exact; destination schema and effort retained | Pass |
| TC-20 | Reject unfaithful conversion | native modes/provenance/results/tool flags into other families | Decision Table (R12) | AC5,AC7 | explicit rejection, no silent loss | Pass |
| TC-21 | Honor prewarm boundary | max_tokens -1/0/1; positive blank regression | BVA | AC8 | invalid/valid prewarm/normal answer domains distinct | Pass |
| TC-22 | Reject invalid prewarm | each incompatible flag separately | Decision Table (R8) | AC8 | 400 without provider call | Pass |
| TC-23 | Preserve response metadata | diagnostics null/pending/reason, container, stop_details, sequence, all known+future stop reasons | EP | AC9 | native values unchanged | Pass |
| TC-24 | Preserve usage details | cache creation TTLs, server counts, tier, geo, speed, thinking tokens | EP | AC9 | wire exact; inclusive prompt/output accounting | Pass |
| TC-25 | Accumulate cumulative usage | start detailed usage, final partial update, explicit zeros | State Transition | AC9 | omitted retained; updates replace not sum | Pass |
| TC-26 | Tolerate future events | ping/unknown between known events; UTF-8 byte splits | State Transition | AC4,AC10 | complete same valid message | Pass |
| TC-27 | Handle damaged/cancelled stream | truncated EOF/error/malformed tool fragments/consumer return | State Transition | AC10 | fail/incomplete, resources close, no fake valid tool | Pass |
| TC-28 | Reject non-null thread | string and object thread; null absence class | EP | AC1 | explicit unsupported non-null rejection; null harmless | Pass |
| TC-29 | Exercise full public path | loopback upstream through real app JSON/live SSE/reliable SSE and continuation | State Transition | AC3–AC9 | semantic fixtures survive actual routing/transport | Pass |
| TC-30 | Convert shared version syntax | legacy/latest ingress × configured legacy/latest egress, buffered/SSE | Decision Table (R4) | AC1,AC2 | all four paths preserve shared request; only configured egress version emitted | Pass |
| TC-31 | Reject unsafe legacy upgrade | each removed sampling key/direct assistant document/user text citations/search_result citations, legacy ingress to latest egress | Decision Table (R5) | AC1,AC2 | explicit conversion rejection before any provider dispatch | Pass |
| TC-32 | Prevent permissive-target bypass | latest-invalid input to configured legacy target | Decision Table (R15) | AC1,AC2 | ingress validates latest and rejects even though destination accepts legacy | Pass |
| TC-33 | Preserve semantics across fallback | legacy sampling, latest step then legacy step; latest ingress negative pair | State Transition | AC1,AC2 | latest conversion does not dispatch or strip; legacy fallback alone gets original values; latest-invalid ingress never invokes fallback | Pass |
| TC-34 | Default independent versions | missing ingress; omitted/null provider; new/existing-compatible config | Decision Table | AC1,AC2 | each unset boundary defaults legacy; missing client header never chooses latest upstream | Pass |
| TC-35 | Use typed upstream version | contradictory mixed-case extraHeaders; provider and each alternate endpoint | Decision Table | AC1 | typed endpoint version/default wins over raw headers and primary version; client cannot override | Pass |

## Review-derived tests-first addendum (production-blind)

Parent requested additional coverage from independent production review before fixing the reported behaviors. Test author did not read implementation or its diffs. These extend, rather than weaken, existing UC/AC and the approved rule that cross-family conversion must not silently lose required semantics.

| TC No. | UC / AC | Use case and expected behavior | Technique | Status |
|---|---|---|---|---|
| TC-36 | UC4–UC6 / AC4–AC6,AC10 | Direct live canonical events from Anthropic parseStream to Chat/Responses serialization must not complete successfully after silently dropping citation/native-result/caller/toolset semantics. Explicit FormatConversionError is acceptable for unrepresentable features; no success terminal after rejection. Plain text is the compatible control. | State Transition | Pass |
| TC-37 | UC5–UC7 / AC5,AC7 | Public canonical request/response construction with required foreign opaque payload targeting Anthropic rejects explicitly, rather than dropping it or emitting only neighboring text. Optional foreign opaque payload is not promoted into this required partition. | Decision Table | Pass |
| TC-38 | UC5,UC6 / AC5,AC6 | Same-family request native server_tool_use/result carries toolset_name even without caller; preserve all extension metadata. This is an explicit user preservation contract, not a claim that pinned server_tool_use schema names toolset_name. | EP | Pass |
| TC-39 | UC3–UC5 / AC3–AC5 | Rendering with cacheHint may add cache_control to a copied search_result/tool_reference wire block, never to canonical data or signed history. Rendering again with cacheHint off is not polluted by the earlier render. | State Transition | Pass |

Second review-derived use cases, still implementation-blind:

| TC No. | UC / AC | Expected behavior and authority | Technique | Status |
|---|---|---|---|---|
| TC-40 | UC7 / AC7 | User-confirmed override E: explicit service thinking override clears stale ingress effort unless an explicit effort patch restores it; native wire-disabled plus independent effort remains intact without an override. Format constraints are not lost. | Decision Table | Pass |
| TC-41 | UC9 / AC9 | Canonical stopReason override such as pause_turn wins stale raw Anthropic termination; unchanged native special/future reasons remain exact. | Decision Table | Pass |
| TC-42 | UC8,UC10 / AC8,AC10 | requireAnswer recognizes actionable initial text_start.part and full content_part text/tool/native call; blanks and reasoning alone remain errors. | State Transition | Pass |
| TC-43 | UC3,UC6 / AC3,AC6 | Full-history stage, persistence and hosted response appends preserve native provenance and exact signed block order/boundaries. Public wire equivalence is primary; current canonical origin flag must not be discarded on copies. | State Transition | Pass |

### Completed native history no-replay addendum

Use case: a completed provider-native call/result pair in client history must not execute a local adapter merely because its declaration and a matching operator binding exist now. Completion is suppression evidence only; raw provider protocol alone is not local execution authority. Parent requested this tests-first follow-up before changing completed-call suppression. Author used only public format/executor APIs and existing mocked-transport harness contracts.

| TC No. | UC / AC | Conditions and expected behavior | Technique | Status |
|---|---|---|---|---|
| TC-44 | UC6 / AC6,AC10 | Native server_tool_use with absent caller + matching code_execution_tool_result object + explicit declaration/binding: adapter side-effect counter stays zero; model may continue once; canonical input unchanged. Pending programmatic/toolset calls and no-declaration controls also stay non-executable. | Decision Table, State Transition | Pass |

TC-44 tests-first commit `e1d96f7beb7dd60067811510982d607a775fecee`: initial isolated run **4 cases, 1 failed / 3 passed**, exit 1. The completed absent-caller native pair executed the bound synthetic adapter once instead of zero, while pending programmatic/toolset/no-declaration controls stayed non-executable. This red evidence was reported before implementation changed completed-call suppression. No native wire history was promoted to local authority in the tests. After the implementation fix, all **4/4 passed** unchanged; completed native pair and all negative-authority controls produced zero adapter executions.

### Removed sampling null-presence boundary

TC-45 / UC1–UC2 / AC1–AC2 / **Decision Table**: official versioning states latest requests sending any removed sampling parameter return 400; null is parameter presence, not omission. For each temperature/top_p/top_k test permissive legacy ingress targeting configured latest: reject with parameter-specific 400 before provider I/O rather than dropping the null key. No claim is made that legacy providers accept null values; that would require separate official legacy validation evidence. This adds a previously unexercised partition without changing frozen assertions. Parent requested the audit-boundary coverage before any corrective implementation. Initial red at tests-only commit `6fe3b9c3f3d78949a3f9092414bacc8c22bb6662`: all **3/3 failed** because configured-latest requests returned 200 instead of 400; no original assertion changed. Final post-fix full run: **3/3 passed unchanged**, with all other independent/regression cases green.

Authorized legacy-assertion correction: old tests expecting OpenAI `response_format: {type: json_object}` to become a plain system instruction contradict the approved no-silent-semantic-loss rule. Official structured-output docs describe constrained schema decoding, not merely prompt text. A prompt to produce JSON is not an equivalent enforced JSON-object mode. Parent authorized changing only those two obsolete prompt-instruction expectations to explicit FormatConversionError, with no unrelated assertion weakening. Native JSON-schema mapping tests remain unchanged.

Second authorized legacy-assertion correction: the old paused provider-call test inspected only canonical `content[0].id`, not protocol output. The approved native protocol/provenance policy and pinned server_tool_use schema permit retaining raw provider content as required family-scoped opaque data, not a locally executable tool. Its Anthropic assertion now checks required opaque family plus raw server_tool_use type/id/name/input and absence of local hydrogenTool authority. Stream completeness and pause_turn lifecycle assertions, the non-Anthropic ID check, and all independent native fidelity assertions remain unchanged. This is a canonical representation update, not weaker lifecycle or execution safety.

The original 231 frozen cases completed green (98 format, 36 streaming, 97 integration) under Node 22.23.5/npm 10.9.9 before this addendum. No original assertions changed. Addendum committed before fixes as `e902a5125ebae4babfab05b01176903aa689fca4`: 19 new tests, initial red 15 failed / 4 passed, exit 1. Failures reproduced direct live required-semantic loss, direct required-foreign request/renderSelf loss, missing server-call namespace without caller, and cacheHint mutation. Response render wrapper, native result namespace and plain-text controls passed.

Full root `npm test` first regression run (launched before the addendum existed): server 2118 tests, 2090 passed / 28 failed, 89 files, exit 1. Root `&&` chain did not reach web/release. Failure groups are existing JSON-object fallback expectations, enumerable canonical usage/history shape expectations, local paused native-tool/resume semantics, stream replay-guard event/HTTP framing and clean-EOF/garbage retry recovery. These are not all automatically feature regressions: baseline comparison and compatibility triage are pending. The unchanged remaining scripts were run independently after root short-circuited: web jsdom **99/99 passed** across 9 files; release-plan metadata/temporary CLI **10/10 passed**, both exit 0. Combined script results before addendum: **2227 total, 2199 passed / 28 failed**; root itself remains failed. This run and the independent tests are unit/integration fixtures only; no system/manual/live-provider acceptance has been performed.

Second addendum committed before E/F/G fixes as `078c8ebe9a6e59f5fdf3bcf10aea00ac06632eba`: 17 cases initially 6 failed / 11 passed. Red failures were explicit-disable stale effort (2), stale raw stop_reason defeating canonical pause (1), and false empty-answer classification of initial/full text/client tool parts (3). H native-history cases were already passing.

Latest targeted regression diagnostic: **569 tests, 565 passed / 4 failed**, 16 files, exit 1. **All five independent Anthropic suites: 267/267 passed** (98 format, 36 streaming, 97 integration, 19 safety, 17 overrides). Existing stream EOF/garbage recovery, thinking replay guards, saved snapshots, canonical history, format and authorized JSON-object rejection cases passed. Remaining existing failures were two exact canonical usage equalities (extra native output-token detail only), paused-call canonical top-level-id expectation versus opaque representation, and stateless local native receipt resume. These remain explicitly unresolved; root suite acceptance not claimed. No test expectations changed to obtain this green subset.

Second full root run on settled tree (before TC-44 discovery): server **2154/2154 passed** across 91 files. Web **98 passed / 1 failed**, so release did not run and root exited 1. The sole web failure was the unchanged empty-prefix settings test observing an initially empty input before expected default state loaded. Earlier independent web run passed, and an immediate unchanged full-web rerun again passed **99/99**; record this as an intermittent initialization/timing failure, not hidden by rerun. No UI assertion or production UI change was made by this test author. Subsequent full root gate including TC-44 completed **exit 0: server 2158/2158, web 99/99, release metadata 10/10, total 2267/2267**, before TC-45 was added. The earlier flake remains disclosed.

## Final automated result

**Final complete root `npm test`: exit 0, 2270/2270 passed** under isolated Node 22.23.5/npm 10.9.9 with the sanitized environment described below.

| Gate | Files | Passed | Failed |
|---|---:|---:|---:|
| Server unit/integration | 92 | 2161 | 0 |
| Web jsdom component tests | 9 | 99 | 0 |
| Release-plan metadata/temporary CLI tests | 1 | 10 | 0 |
| **Combined** | **102** | **2270** | **0** |

All six independent Anthropic suites passed **274/274**: format 98, streaming 36, public loopback integration 100, conversion-safety 19, override/history 17 and completed-native no-replay 4. TC-45 null-presence boundary passed all three unchanged. Final server duration 144.63 seconds (long retry fixtures), web 4.68 seconds. No background test jobs or terminal sessions remain owned by this test author.

Independent test author did not inspect production implementation/parent edits at any point. Implementer received only expected behaviors, counts and failure descriptions, never test code. Original assertions stayed frozen except the explicitly documented user/version-format decision and authorized obsolete legacy expectation corrections above; fixture base correction did not alter assertions. Extra safety/override/no-replay/null cases were committed and demonstrated red before their implementation fixes.

This is **automated unit/integration tested**, not system/manual acceptance or release. Parent separately owns typecheck/build evidence and packaging SHA. No push, merge, release, deployment, real credential change, external API or paid provider invocation was performed by this author. The one earlier unchanged web initialization flake remains disclosed despite subsequent unchanged green reruns and final green root gates.

## Execution and evidence log

- Initial authoring: **Not Run** by explicit parent coordination; Node22/dependencies not yet available. No claim of baseline red/green before execution.
- Initial red baseline at `e4d2f99f779ceb369589c9ad7a123a10e8b20885`: isolated Node 22.23.5/npm 10.9.9, approved sanitized environment, server Vitest all three independent suites, exit 1. Total 231: 198 failed / 33 passed. Format 98: 78 failed / 20 passed; streaming 36: 29 failed / 7 passed; integration 97: 91 failed / 6 passed. Unit failures are observable missing behavior, not import/runtime failures. Integration authenticated paths initially hit fixture HTTP 404, so those results are not yet valid protocol evidence.
- Source-blind fixture diagnosis (authorized by parent): temporary request-URL diagnostics observed `/v1/v1/messages` because the fixture supplied an Anthropic base URL ending `/v1`. Corrected only the synthetic provider/alternate endpoint base to the origin so the public Anthropic `/v1/messages` suffix reaches the existing fixture route. Removed diagnostics; no expected values/assertions changed, no production source read. This is a test harness correction, not a behavior change or assertion weakening. Correction committed as `ff95bd946f69fd7db06794d11f202a0261023cc5`.
- Corrected integration red run at `ff95bd9`: Node 22.23.5/npm 10.9.9 same sanitized command for integration only, exit 1; **97 tests: 58 failed / 39 passed**, no fixture 404s/import/socket errors. Combining unchanged initial units (107 failures/27 passes) with corrected integration establishes **231 tests: 165 failed / 66 passed** before feature implementation. Missing behavior spans latest ingress/egress validation/config, native history/citation/tool/result fidelity, native metadata/usage, zero-token prewarm and honest unrepresentable conversion. Existing authentication/header isolation, legacy sampling/defaults and malformed/blank safeguards provide passing control partitions. This is red-stage evidence, not acceptance.
- Executed commands use isolated `.runtime/node-v22.23.5-darwin-arm64/bin` first in PATH, empty inherited environment (`env -i`), private runtime HOME/TMPDIR/cache and `/dev/null` user npm config. Commands: `npm run test --workspace server -- test/anthropicGaFormat.test.ts test/anthropicGaStream.test.ts test/anthropicGaIntegration.test.ts`; later addendum files run individually before fixes and through targeted regression runs. Root gate: `npm test`; independent remaining gates after short circuit: `npm run test:web` and `npm run test:release`. Raw assertion output stays private to test author; implementer receives counts and failing behaviors only.
- Existing regression gates remain required: protocol/stream integrity, malformed/truncated input, blank-answer, redacted/signed thinking and client-disconnect suites, then root typecheck/test/build. Parent owns full acceptance execution.
- System/manual acceptance is **not run and prohibited in the current authorization** (parent relayed the user's unit/integration-only scope). The automated loopback provider/app fixtures are integration checks, not deployed-system/manual acceptance. No browser, external/live-provider or paid-model check is claimed. Earlier proposed manual scenarios remain out of execution scope unless separately authorized.
- Assertions are immutable after tests-only commit except a specifically reported official-document discrepancy authorized by parent/user; document the exact source and reason before changing one.
- Final states pending: authored tests vs executed tests vs accepted feature vs released feature are separate.
