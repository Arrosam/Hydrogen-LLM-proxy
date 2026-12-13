# HYD-C0 — forward-envelope strip (2.3.2 forward-compat preview)

- Status: **implemented and tested (automated scope); not accepted; not released.** Not merged, not pushed.
- Card: C0 of the protocol-mode rewrite, design `docs/design/dsh-mode-rewrite/ARCH.md` on branch `design/dsh-mode-rewrite` (`e61c040d2`), sections 0 (D4, O8), 6, 11.2, 11.4 and 11.5.
- Baseline: `main` = `cc12834` (verified with git); branch `feat/forward-envelope-strip` in its own worktree.
- Owner: implementation agent. Review: **self-review only**; no independent reviewer. The independent T0 tests are written by a separate tester session that this card did not read.

## Inspiration and problem

The rewrite ships with no legacy flag (O6). Its clients echo sealed envelopes (`HYr2` frames: blocks, fragments and end/closure records, direct or as carrier-only companions) in the slots each protocol already echoes. Rolled back to 2.3.1, those values would be treated as provider signatures or ids and forwarded upstream: upstream 400s, and Hydrogen-private bytes sent to providers. 2.3.2 removes them at ingress so it is a safe rollback target (D4).

## Scope

`stripForwardEnvelopes(family, body)` (`server/src/core/format/forwardEnvelope.ts`) runs once at the top of `parseRequest` (`server/src/core/format/registry.ts`). Every ingress path therefore passes through it: proxy routes, stateful Responses (including stored legacy conversation items parsed by `historyMessages`) and the admin bench. The frozen markers live in `server/src/core/envelope/markers.ts` (`ENVELOPE_MARKERS`); the rewrite imports them read-only.

Exclusions: no decryption, no GCM check, no key or key derivation, no new storage, no prompt-text scanning, no Google ingress (2.3.x has none; 404 as today).

### Recognition

| Kind | Rule |
|---|---|
| Envelope value | A string whose first 8 characters (at least 6, for unpadded or truncated values) are standard base64 and decode to bytes starting with `HYr2`. Only that bounded prefix is inspected, so corrupted tails, unknown key versions and oversize values still match. URL-safe base64 does not match. |
| Reserved id | A string starting with `hy2_`, optionally after one `fc_` or `msg_` prefix. Case-sensitive. |
| Chat carrier entry | A `reasoning_details[]` entry whose `data` is an envelope value, or whose `format` is `hydrogen-v2`. |
| Replacement tool id | `hyr_` + first 24 hex characters of SHA-256 of the reserved id (28 characters, `[a-z0-9_]`). Deterministic, so calls and results stay paired without a map. |

### Slot handling (ARCH §11.4)

| Client protocol | Slot | Action |
|---|---|---|
| Anthropic Messages | `messages[].content[type=thinking].signature` | Delete the key; keep the block when `thinking` is a non-empty string (it then follows current unsigned rules), otherwise remove the block. |
| Anthropic Messages | `messages[].content[type=redacted_thinking].data` | Remove the block. |
| Anthropic Messages | `tool_use.id` / `tool_result.tool_use_id` (reserved) | Replace with the replacement id. |
| Chat Completions | `messages[].reasoning_details[]` carrier entries | Remove the entry; delete `reasoning_details` when stripping emptied it (an array that was already empty is kept). |
| Chat Completions | `tool_calls[].id` / `tool_call_id` (reserved) | Replace with the replacement id. |
| Responses | `input[type=reasoning].encrypted_content` | Delete the key; remove the item unless a `summary` or `content` part still has non-empty `text`. |
| Responses | `input[type=function_call].id`, `input[type=message].id` (reserved; missing `type` means message) | Delete `id`. `call_id` is untouched. |
| Google | — | No ingress on 2.3.x. |

**Amendment 2026-12-13 (branch `fix/c0-thinking-signature`; supersedes the first and sixth rows above and ARCH §11.4 on these points).** A real end-to-end run against `api.anthropic.com` (claude-haiku-4-5, case 5) showed that keeping readable thinking without its signature fails: first-party Anthropic answers 400 `messages.1.content.0.thinking.signature: Field required`, which breaks AC4. Rule now:

- Anthropic `thinking` whose `signature` is an envelope: remove the whole block, readable text included (same as `redacted_thinking`), for every upstream. 2.3.x has no per-provider replay policy, and this matches owner decision D1 (foreign thinking is dropped for `api.anthropic.com`).
- Responses `reasoning` whose `encrypted_content` is an envelope: remove the whole item, even with a readable `summary`/`content`. Kept, it became unsigned thinking on an Anthropic upstream and a reasoning item with no `encrypted_content` on a `store:false` Responses upstream, which cannot be resolved by id.
- An Anthropic message whose content the strip empties is removed, matching what `normalizeMessages` already does for Chat and Responses; Anthropic combines the consecutive same-role turns that remain. A message the client sent already empty is left alone.
- Chat is unchanged: removing carrier `reasoning_details` entries never left an unsigned block (an envelope entry was never parsed into reasoning), and an assistant message left with nothing is already dropped by `normalizeMessages`.
- Known limit, unchanged from `main` and not created by the strip: plain reasoning text that a Chat or Responses client sends without any signature still renders as unsigned thinking on an Anthropic upstream.

Everything else, including 2.3.x v1 envelopes (`hydrogen-redacted-thinking-v1:`), raw provider signatures and plain reasoning text, is unchanged. The function is copy-on-write: a body without envelopes is returned as the same object, and the caller's body is never mutated, so requests without envelopes take exactly the current code path.

## Acceptance criteria and evidence

| # | AC (ARCH §11.4) | Evidence | Result |
|---|---|---|---|
| 1 | Each envelope form in each slot stripped/replaced before parsing; no-envelope bodies unchanged | Implementation probe: identity of unchanged bodies, per-slot shape assertions; full existing suites unchanged | pass (probe); T0 golden comparison pending |
| 2 | No envelope byte, `HYr2` blob, `hy2_` id or `hydrogen-v2` entry reaches any upstream | Probe: 3 ingress × 3 egress × buffered/streamed renders scanned for markers and every frame | pass (render level); T0 end-to-end/stateful pending |
| 3 | Tool pairs stay paired; ids deterministic, distinct, within limits | Probe: same input → same id, distinct inputs differ, 28 chars, call and result both replaced | pass (probe); T0 pending |
| 4 | Never fails a request; no auth/quota/tool state change; no key read | Pure function, no I/O, no imports beyond `node:crypto` hashing and markers; runs after authentication inside `parseRequest` | by construction; T0 pending |
| 5 | Version `2.3.2-preview.1`, preview channel; notes name the rollback target | Root/server/web package and lockfile version fields; release notes; release guards 10/10 | pass |
| 6 | Typecheck, test, build on Node 22.12+; no test removed | See Evidence | pass |

## Compatibility, identity and data

- No API, schema, migration, configuration or dependency change. Authentication, roles, scopes, quotas, SSRF and tool authority are untouched; stripping only removes or renames client-supplied data.
- Recipients: upstreams receive less data (no envelope values, no reserved ids). Stateful Responses conversations persist the parsed (stripped) request as today. Client-added conversation items are stored as received and stripped whenever they are parsed. Logs keep their current behavior; this card adds no logging.
- Rollback of this card: revert the three code files. The rewrite's documented rollback target is `2.3.2-preview.1`, never `2.3.1` or older.

## Evidence

- Environment: macOS arm64, official Node 22.22.0 build under `$TMPDIR` (the Homebrew node@22 is broken), npm 10.9.4. `npm ci` with temporary npm and node-gyp caches; lockfile unchanged except the four version fields; 0 vulnerabilities reported by the install audit.
- `npm run typecheck`: pass. `npm test`: server 2789/2789 (107 files), web 124/124, release 10/10 — identical to the `main` baseline. `npm run build`: pass.
- Implementation probe (24 cases, temporary, not committed): recognition partitions and boundaries, id rules, per-slot shapes, copy-on-write, and 18 ingress/egress/stream render scans.
- GraphFlow: no `graphflow_run` episode was created; targeted source reads were used.
- Not run: stage 5 manual check with an old-style SDK client against mock upstreams (ARCH §11.5 step 1), and the independent T0 suite.

## Unresolved decisions

See the C0 report: replacement-prefix value, Responses reasoning item `id` after stripping, reserved `call_id`, empty Anthropic assistant turns, and the id-prefix rule for tool ids.
