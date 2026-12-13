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
