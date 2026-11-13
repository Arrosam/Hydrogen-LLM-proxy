# HYD-ANTHROPIC-GA — versioned Messages contracts

## Inspiration and triage

Official Anthropic Messages API versioning and the 2026-10-21 migration remove sampling parameters, assistant-direct documents and user text citations. Current GA schemas also add positioned system messages, citation/document metadata, tool metadata and native result content, thinking/output configuration, detailed usage and cache prewarming. A canonical translation proxy must preserve their semantics or reject an incapable target rather than silently changing the request.

- Owner: implementation agent; test author: independent, production-blind agent. Parent does not read the new test implementation or change its assertions.
- Base: freshly fetched `origin/main` `05f79dac552523fb155193a5c9716771d6bb8fe0`.
- Branch: `feat/anthropic-protocol-update`, isolated worktree. Existing dirty checkout is not a source of patches.
- Status: implemented locally; automated unit/integration scope passed. Manual/system acceptance is not run by explicit user scope; not released.

## Approved scope and acceptance criteria

1. **Independent version formats:** parse ingress using its `anthropic-version`, default missing to `2023-06-01`, reject other supplied versions. Render independently using provider/alternate `anthropicVersion` (`2023-06-01` or `2026-10-21`); omitted/null always defaults legacy. Typed configuration overrides header maps. Existing providers do not migrate silently.
2. **Version boundaries:** validate source requests before I/O; reject fields that the configured target version cannot express via `FormatConversionError`, permitting ordinary compatible-upstream fallback. Never strip removed fields or replace them with defaults.
3. **Authority and ordering:** positioned system messages stay in order with system authority. Native signed-thinking history preserves content/prefix order. Client protocol metadata never becomes Hydrogen executor authority.
4. **GA content/tools:** preserve citations and native document/search sources, custom tool options including explicit false, caller/toolset identity, nested document/tool-reference/browser-state results and native server result shapes. Cross-family conversion must be faithful or explicitly fail.
5. **Thinking/output:** preserve `between_tools`, adaptive/enabled display, effort values and native structured-output schemas; do not replace structural constraints with a system-prompt instruction.
6. **Responses/streams:** preserve native response metadata, exact stop reason/sequence, text boundaries/indexed citation deltas and detailed usage. Cumulative snapshots replace rather than sum; unknown events are ignored while truncation, cancellation, malformed JSON and bounds safeguards remain.
7. **Prewarm:** `max_tokens:0` permits a truly empty successful response only for the request-aware cache-prewarm mode. Reject incompatible stream/thinking/format/forced-tool combinations and negative token counts. Ordinary blank-response validation remains.
8. **Excluded beta/security:** message threads explicitly fail; no client attribution/workspace header forwarding. Compaction, fallback models, inline-tool/MCP beta features are not implemented.

Detailed production-blind Use Cases, AC mapping, EP/BVA/Decision Table/State Transition cases and red evidence are in [the independent test plan](./anthropic-protocol-tests.md). The independent suites are unit/integration only, as explicitly requested; system/manual/browser acceptance is not run.

## Contract and data boundaries

- Authentication, operator roles, scopes, concurrency, quota, SSRF, encryption and backup-integrity rules remain unchanged. Provider configuration is admin-only; public model capability surfaces expose no credentials.
- Upstream receives only the selected endpoint's independently rendered request, its configured credential and permitted feature headers; client credentials and `anthropic-user-profile-id` / `anthropic-workspace-id` never forward.
- Native caller/toolset/tool-reference/browser-state data is protocol content, not authorization to execute local adapters. Only existing declared bindings/private provenance establish local tool authority.
- Existing bounded logs, Responses/conversation persistence and caches retain their established behavior and retention/deletion controls. `store:false` is not a zero-persistence promise. Metadata increases information retained where the existing pipeline already persists canonical responses; no new storage destination is introduced.
- The nullable additive provider-version column backs up through the existing raw-table archive. Old backups omit it and restore to the legacy default. Rollback: revert implementation locally; do not automatically drop the additive column or alter user data. No release/push/merge/deployment authorized.

## Evidence and review

- Environment: macOS arm64, isolated official Node `22.23.5`, npm `10.9.9`; committed lockfile SHA256 `41a560727be51e48b00f089f0db2f2edceb6c6d37508af64747220402db18b18`.
- `npm ci --ignore-scripts --no-audit --no-fund` using disposable HOME/config/cache; SQLite native addon compiled against the verified isolated Node headers; SQLite/argon2/esbuild load smoke checks passed. No real keys, production database or live provider calls.
- Test-only commits precede implementation. Independent corrected red baseline: **231 tests, 66 passed / 165 failed**. The only fixture correction fixed a synthetic upstream base URL; no assertions changed.
- Baseline Node from Homebrew was broken (missing simdjson dylib); system/Homebrew untouched. Official isolated Node archive SHA256 checked before extraction.
- GraphFlow MCP and installed CLI unavailable; no episode created. Targeted reads and explicit task plan substitute; no plugin installation or claim of graph reporting.
- Independent production review covered provider/version routing and canonical stream/content boundaries; parent also performed self-review. Tests-first review addenda reproduced and fixed direct live conversion loss, foreign required-content dropping, native namespace loss, render mutation, stale override effort/stop metadata, false blank-answer classification and native completed-tool replay. Native public result references suppress repeat execution but never satisfy private local receipts.
- A service thinking override clears stale ingress-derived effort; an explicitly supplied effort patch can restore it (user-confirmed). Wire-level disabled thinking with independently supplied effort remains unchanged without an override.
- Final full root `npm test`: **2,270 / 2,270 passed**, exit 0 (server unit/integration 2,161 across 92 files; web/jsdom 99 across 9 files; release-metadata 10). All **274 / 274** independent Anthropic cases pass: format 98, stream 36, integration 100, safety 19, overrides/history 17, completed-native no-replay 4. The final null-presence target-version addendum reproduced 3 failures before the fix and now passes.
- Earlier server regressions were fixed; obsolete JSON-instruction-substitution and old native canonical-layout expectations were independently corrected with explicit policy rationale, never by the implementation parent. Original GA assertions remain frozen. The parent has not read new test implementations or private assertion logs.
- Implementation commits: `3bfe9b1a8b0d90bb7714ecd31bf5a3b131525616` (endpoint configuration/migration), `1806ba67e5af5f830966b3020f12ae77a9c36d0d` (canonical GA codecs/streams), `3779578c9e272e4523b1cfca0afaf779804ab4db` (history/routing/tool authority). All independent tests-first commits precede implementation commits; no history rewriting.
- One unchanged web prefix-card initialization test failed intermittently in an intermediate root run; a full unchanged web rerun passed 99/99. The failure and rerun are retained in the independent plan; no UI assertion was modified.
- Final Node22 `npm run typecheck`, `npm run build`, `git diff --check` passed; lockfile SHA256 remains unchanged. Build emits a non-failing Vite large-chunk warning.
- Review follow-up (branch `review/anthropic-protocol-update`): the provider form now has an "Anthropic API version" selector for Anthropic primary endpoints and for each Anthropic alternate endpoint. It shows the stored value, defaults to `2023-06-01`, and never migrates an untouched endpoint. Cache prewarm uses one shared rule from the prompt-caching docs: a Messages client's `max_tokens: 0` succeeds only with empty content, `stop_reason: "max_tokens"` and zero output tokens. Only manual thinking, streaming, `output_config.format` or forced `tool_choice` are rejected. A provider test with an `id` and no version uses the stored version, and the admin bench parses by the client's `anthropic-version`.
- Remaining scope limitations: UI/manual/system/live-provider checks are not run. No deployment, release, merge, push or publication occurred; no dependency versions changed. `npm audit` not run because no dependency-baseline change was made.

## Sources

- [Versioning](https://platform.claude.com/docs/en/api/versioning.md), [2026-10-21 migration](https://platform.claude.com/docs/en/api/migration-2026-10-21.md).
- [Positioned systems](https://platform.claude.com/docs/en/build-with-claude/mid-conversation-system-messages.md), [preserved thinking](https://platform.claude.com/docs/en/build-with-claude/preserved-thinking.md), [citations](https://platform.claude.com/docs/en/build-with-claude/citations.md), [structured outputs](https://platform.claude.com/docs/en/build-with-claude/structured-outputs.md), [prompt caching](https://platform.claude.com/docs/en/build-with-claude/prompt-caching.md), [streaming](https://platform.claude.com/docs/en/build-with-claude/streaming.md).
- Pinned schema reference: [Anthropic Python SDK v2.8.0 types](https://github.com/anthropics/anthropic-sdk-python/tree/v2.8.0/src/anthropic/types), current SDK references verified 2026-11-10 (TypeScript1.8.0/Python2.8.0). No unverified universal request-size limit is asserted; local25MiB safeguards remain.
