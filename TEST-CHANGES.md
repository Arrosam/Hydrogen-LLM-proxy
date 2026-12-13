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
