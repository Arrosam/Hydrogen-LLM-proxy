# Test changes

A register of every existing test expectation that was changed on `feat/dsh-mode-rewrite`, with the reason and the ruling that authorizes it.

## Integration of C2-C6 (MANAGER RULING 4: pending-binding expectation updates)

Since C2, the stream collector attaches a *pending* generation binding to every part that carries replay (`binding` with placeholders `provider: ""`, `model: ""`, `turn: ""`, `ordinal: -1`, plus `source.protocol` and the captured `replay`). Execution stamps it later (C9). The tests below deep-compare canonical parts, so they failed only because of this added key. The failure diffs showed no other difference (the expected `itemId: undefined` is ignored by `toEqual`/`toContainEqual`). Behaviour and rendered bytes are unchanged: the assertions after each updated line, including the continuation byte comparisons, pass without change.

Each expectation stays an exact deep comparison. It now also includes the pending binding, built with C2's `replayBinding(undefined, replay)`, which returns exactly that placeholder binding. No assertion was removed or loosened.

| # | Test | File | Reason | Ruling |
|---|---|---|---|---|
| 1 | retains text and thinking delivered in Anthropic block_start | `server/test/blankResponse.test.ts` | Collected reasoning part now carries the C2 pending binding (`anthropic_signature`, signature `sig`). | 4 |
| 2 | stateless reasoning replay safety > original preserves real streamed signatures and redacted bytes on replay | `server/test/thinkingReplay.test.ts` | Same as 1 (one parametrized expectation covers rows 2-4). | 4 |
| 3 | stateless reasoning replay safety > reasoning preserves real streamed signatures and redacted bytes on replay | `server/test/thinkingReplay.test.ts` | Same as 2. | 4 |
| 4 | stateless reasoning replay safety > reasoning_content preserves real streamed signatures and redacted bytes on replay | `server/test/thinkingReplay.test.ts` | Same as 2. | 4 |
| 5 | stateful continuation and hosted execution stay canonical > none does not reject stateful Responses; previous_response_id restores private originals | `server/test/thinkingReplayProxy.test.ts` | The restored reasoning part in the second upstream request carries the pending binding (it is not stamped until C9). One parametrized expectation covers rows 5-6. | 4 |
| 6 | stateful continuation and hosted execution stay canonical > think_tags does not reject stateful Responses; previous_response_id restores private originals | `server/test/thinkingReplayProxy.test.ts` | Same as 5. | 4 |
| 7 | stateful continuation and hosted execution stay canonical > hosted tools still hide process thinking while replaying signed originals | `server/test/thinkingReplayProxy.test.ts` | Same as 5, through the hosted tool loop. | 4 |

## Integration of C7-C8 (MANAGER RULING 4: pending-binding expectation updates; one intended change)

Since C7, the Responses stream collector attaches a *pending* `responses_item` binding to every collected output part (placeholders `provider: ""`, `model: ""`, `turn: ""`, `ordinal: -1`, `source.protocol: "openai_responses"`, and a replay carrying `itemKind`, `itemId`, `group`, plus `encryptedContent`/`summary` for reasoning). C8 caused no existing-test failure.

The failure diffs for rows 8-17 showed no difference other than the added binding. Each expectation stays an exact deep comparison and now also includes the binding, built with `replayBinding(undefined, replay)` (helper `itemBinding` in `blankResponse.test.ts`). In rows 16-17 the message id is generated randomly per run by the Responses serializer (`genId("msg")`), so only that one field uses `expect.stringMatching(/^msg-[0-9a-f]{32}$/)`; every other field is exact. No assertion was removed or loosened.

Row 18 is an intended behaviour change: per ARCH 5.3, output text is grouped per message id, because one part cannot carry two item ids. Two Responses message items (`msg1` with `first`+`second`, `msg2` with `third`) now produce two text parts instead of one merged part. The expectation is now the two exact per-message-id parts with their pending bindings. An added assertion checks that the concatenated client-visible text is still exactly `firstsecondthird`, the value the old expectation asserted.

| # | Test | File | Reason | Ruling |
|---|---|---|---|---|
| 8 | Responses terminal content recovery > restores tool calls and thinking carried only by response.completed | `server/test/blankResponse.test.ts` | Reasoning part (`rs1`, group 0, with encrypted content and summary) and tool call (`fc1`, group 1) now carry the C7 pending binding. | 4 |
| 9 | Responses terminal content recovery > fills missing tool arguments and does not replay the terminal tool call | `server/test/blankResponse.test.ts` | Tool call `fc1` carries the C7 pending binding. | 4 |
| 10 | Responses terminal content recovery > recovers an answer carried only by text.done | `server/test/blankResponse.test.ts` | Text part carries the C7 pending binding (`message`, `msg1`). One parametrized expectation covers rows 10-12. | 4 |
| 11 | Responses terminal content recovery > recovers an answer carried only by item.done | `server/test/blankResponse.test.ts` | Same as 10. | 4 |
| 12 | Responses terminal content recovery > recovers an answer carried only by completed | `server/test/blankResponse.test.ts` | Same as 10. | 4 |
| 13 | Responses terminal content recovery > fills a missing suffix exactly once across all snapshots | `server/test/blankResponse.test.ts` | Same as 10. | 4 |
| 14 | Responses terminal content recovery > preserves refusal text (deltas: true) | `server/test/blankResponse.test.ts` | Same as 10. One parametrized expectation covers rows 14-15. | 4 |
| 15 | Responses terminal content recovery > preserves refusal text (deltas: false) | `server/test/blankResponse.test.ts` | Same as 14. | 4 |
| 16 | HYD-TOOL-MISMATCH-FASTFAIL: equivalence, boundaries and sequential transitions > stream and reliable stream advance without delay (reliable=false) | `server/test/toolMismatchFastfail.test.ts` | Text part carries the C7 pending binding; its message id is serializer-generated (see above). One parametrized expectation covers rows 16-17. | 4 |
| 17 | HYD-TOOL-MISMATCH-FASTFAIL: equivalence, boundaries and sequential transitions > stream and reliable stream advance without delay (reliable=true) | `server/test/toolMismatchFastfail.test.ts` | Same as 16. | 4 |
| 18 | Responses terminal content recovery > preserves every content part when only one streamed deltas | `server/test/blankResponse.test.ts` | Intended change per ARCH 5.3, manager decision: one text part per message id (`firstsecond` for `msg1`, `third` for `msg2`) plus pending bindings; client-visible text unchanged. | 4 + manager decision (ACCEPT) |

## Fix of T1-T8 findings (finding A: Chat stale-turn filter removed)

The Chat renderer no longer applies the old stale-turn filter (`stripStaleReasoning`): ARCH 4.2 step 7 says "Do not apply the old Chat stale-turn filter: it would erase owned thinking or override D1", and ARCH 2.4 replaces the filter with projection step 7. The three expectations below asserted the removed filter. Each now asserts the new required behaviour (ARCH 4.2 step 7, 5.2, D1): readable reasoning of every turn reaches the Chat upstream body, in the one configured field when a replay policy is set (PLAN F4), and never with another protocol's signature. No test was removed; the other tests in the file, including the Responses-renderer filtering without a replay policy (`OpenAI Responses egress sheds a completed tool-less turn's reasoning`, `a Responses-ingress reasoning item ... reaches an Anthropic target`), are unchanged and pass.

| # | Test | File | Before | After | Ruling |
|---|---|---|---|---|---|
| 19 | DeepSeek reasoning dialects (openai_completion) > keeps every turn's reasoning through a full multi-turn round trip (no stale-turn filter, ARCH 4.2 step 7); was "keeps the tool-call turn's reasoning through a full multi-turn round trip" | `server/test/staleReasoning.test.ts` | The completed tool-less turn's `reasoning_content` was `undefined` (filtered). | It is `"prose why"`; the tool-call turn still has `"tool why"`. | superseded by ARCH 4.2 step 7 (manager ruling) |
| 20 | resent reasoning is decided by the EGRESS family, not the ingress > OpenAI completion egress renders a completed turn's reasoning in the configured field (no stale-turn filter, ARCH 4.2 step 7, 5.2); was "OpenAI completion egress still drops it — that endpoint rejects it back" | `server/test/staleReasoning.test.ts` | Rendered without a policy; `reasoning` and `reasoning_content` were `undefined`, `content` `"a1"`. | Rendered with `DEFAULT_REPLAY_POLICY`; `reasoning_content` is `"thought about q1"`, `reasoning` stays `undefined` (single field, PLAN F4), `content` `"a1"`. | superseded by ARCH 4.2 step 7 (manager ruling) |
| 21 | resent reasoning is decided by the EGRESS family, not the ingress > an Anthropic-ingress thinking block routed to an OpenAI provider reaches it as readable reasoning, never its signature (ARCH 4.2 step 7, 4.3); was "an Anthropic-ingress request routed to an OpenAI provider is still stripped" | `server/test/staleReasoning.test.ts` | Rendered without a policy; `reasoning` and `reasoning_content` were `undefined`. | Rendered with `DEFAULT_REPLAY_POLICY`; `reasoning_content` is `"stale"`, `reasoning` and `reasoning_details` are `undefined`, and the message has exactly the keys `content`, `reasoning_content`, `role` (the signature is not carried). | superseded by ARCH 4.2 step 7 (manager ruling) |

## Test-side session on `test/rewrite-tests` (from `5ad5065`)

Every change below was decided against ARCH revision 3 (`design/dsh-mode-rewrite` at `e61c040`, `docs/design/dsh-mode-rewrite/ARCH.md`). "Updated" means the new behaviour is what ARCH requires, so the expectation now asserts it exactly; nothing was removed or loosened unless the row says so and why. A failing expectation that reveals a product defect is NOT updated; it is listed under "Product defects" at the end of this section with file:line. Self-review only; no independent reviewer took part.

### Unit W: web provider type list (Google protocol, ARCH 2.1, 5.4)

| # | Test | File | Before | After | ARCH |
|---|---|---|---|---|---|
| W1-W6 | the six "[ST]" cases of `primary Anthropic API version selector`, `alternate endpoint version selectors` and `saving sends the chosen versions` | `web/test/providerAnthropicVersion.test.tsx` | `TYPE_VALUES` listed three protocols; the type selects now offer four, so the helper that finds a type select by its exact option set found none and `fireEvent.change` received no element. | `TYPE_VALUES` adds `google_generative_ai`. The helper still requires the exact option set; every assertion is unchanged. | 2.1 (`FAMILIES += google_generative_ai`, `web/src/types.ts`), 5.4 |

### Unit S: execution stamps one generation on its buffered output (ARCH 2.2, 2.3, 4.1 step 4)

Since C9, execution binds every upstream-produced part of a buffered result to the attempt that produced it: `binding = { source: { protocol, provider, model }, turn, ordinal }`. The turn is a random 128-bit hex id, the ordinal the canonical position, the model the upstream model of the winning step. These suites build their targets without the catalog keyring, so `provider` is the unkeyed placeholder `""` (never sealed, never equal to a real `p1_` key; `EXECUTION_REPLAY.UNKEYED_PROVIDER`, `server/src/execution/modelService.ts:69`). Relayed streams (`relay`, `reliable`) carry no stamp on their collected events and keep their old expectation.

Each updated expectation stays an exact `toEqual`/`toContainEqual`; the new helper `stamped(parts, producer)` (`server/test/fixtures/generation.ts`) adds the binding with the exact producer and ordinal; only the random turn uses `expect.stringMatching(/^[0-9a-f]{32}$/)`.

| # | Test | File | Reason | ARCH |
|---|---|---|---|---|
| S1-S2 | upstream-specific decoding before canonical history > uses the winning step grammar (fallback=false/true, stream=false) | `server/test/thinkingParserExecution.test.ts` | Buffered parts carry the stamp of the winning step (`harmony` primary, `r1` fallback): the fallback case proves the stamp names the attempt that succeeded, not the first step. | 4.1 step 4 |
| S3-S6 | ... trusts native reasoning before content delivered in the same frame (reasoning_content/reasoning, json/buffered-sse) | same | Buffered parts stamped (model `m`); relay/reliable unchanged. | 2.3, 4.1 step 4 |
| S7-S8 | thinking processing off > passes an unterminated thinking block through without parsing (json/buffered-sse) | same | Single text part stamped (model `harmony`). | 2.3 ("every assistant content kind can carry a binding") |
| S9 | thinking processing off > keeps native reasoning fields and raw token logprobs when processing is off | same | The contained reasoning part is stamped at ordinal 0. | 2.3 |
| S10 | thinking processing off > treats either own off or inherited off as a veto ... | same | Both branches stamped (model `m`). | 2.3 |
| S11-S14 | thinking processing off > propagates agent off to reference/nested/hosted/inline calls ... | same | The agent's buffered result and the reused child's result are stamped (model `m`); the streamed collection is unchanged. | 2.3, 4.1 step 4 |
