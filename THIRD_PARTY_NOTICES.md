# Third-party notices

Hydrogen adapts small, pure algorithms from the projects below, re-expressed in
TypeScript on Hydrogen's own canonical message format. No package listed here is
a runtime or build dependency of Hydrogen; only the adapted code ships. Every
adapted Hydrogen file starts with a header of the form
`// Adapted from <package>@<version> <path> (MIT, Copyright (c) <holder(s)>). Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.`

## DeepSeek Harness (`@deepseek-ai/dsh-llm`, `@deepseek-ai/dsh-llm-pi-ai`)

- Version: 0.2.2-rc.5 (npm packages `@deepseek-ai/dsh-llm` and `@deepseek-ai/dsh-llm-pi-ai`; each package ships the LICENSE below)
- Source: https://github.com/deepseek-ai/deepseek-harness
- License: MIT
- Copyright (c) 2026 DeepSeek

```text
MIT License

Copyright (c) 2026 DeepSeek

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## pi-ai (`@earendil-works/pi-ai`)

- Version: 1.5.2 (git tag `v1.5.2`, commit `b4afdddf44e059c67ccf5097e5317d913521b470`; the npm tarball ships no LICENSE file)
- Source: https://github.com/earendil-works/pi (directory `packages/ai`)
- License: MIT
- Copyright (c) 2025 Mario Zechner (LICENSE at tag `v1.5.2`, which governs the adapted code)
- Copyright (c) 2026 Earendil Inc. (current upstream LICENSE)

```text
MIT License

Copyright (c) 2025 Mario Zechner
Copyright (c) 2026 Earendil Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Adapted Hydrogen files

Paths are relative to `server/src/`. DSH = DeepSeek Harness 0.2.2-rc.5, pi-ai = `@earendil-works/pi-ai` 1.5.2.

| Hydrogen file | Source project and file | What was adapted | Kind |
|---|---|---|---|
| `core/ir/producer.ts` | DSH `dsh-llm/src/message.ts` (`AssistantProviderMetadata`), `dsh-llm/src/types.ts` (`ReplayEnvelope`) | producer and replay vocabulary | adapted (per-part instead of an aligned array) |
| `core/context/ownership.ts` | DSH `dsh-llm/src/index.ts` (`forAdapter`), `dsh-llm-pi-ai/src/replay.ts` (validate, `foreignAssistant` degrade); pi-ai `dist/api/transform-messages.js` (`isSameModel`) | exact owner match, validate and degrade | adapted |
| `core/context/prefixDigest.ts` | DSH `dsh-llm-pi-ai/src/prefix-binding.ts` | digest chain, stale signed-thinking removal, open-tool-round exception | adapted (canonical IR objects, Hydrogen seed, per-part digests) |
| `core/context/turns.ts` | pi-ai `dist/api/transform-messages.js`; DSH `dsh-llm-pi-ai/src/prefix-binding.ts` (`openToolRoundAssistant`) | skipped error/aborted turns, orphaned tool calls, held system messages, open tool round | adapted |
| `core/context/foreign.ts` | pi-ai `dist/api/transform-messages.js` | handling of another model's thinking | adapted (foreign thinking carried instead of dropped, O4) |
| `core/context/toolIds.ts` | pi-ai `dist/api/transform-messages.js` | tool call id map | adapted |
| `core/context/protocols/anthropic.ts` | pi-ai `dist/api/anthropic-messages.js` | tool id normalizer | copied |
| `core/context/protocols/completion.ts` | pi-ai `dist/api/openai-completions.js` | tool id normalizer | copied |
| `core/context/protocols/responses.ts` | pi-ai `dist/api/openai-responses-shared.js` | call id normalizer | copied |
| `core/context/protocols/google.ts`, `core/format/google/parts.ts` | pi-ai `dist/api/google-shared.js` (`isThinkingPart`, `retainThoughtSignature`, `isValidThoughtSignature`, `requiresToolCallId`, `getGeminiMajorVersion`, `supportsMultimodalFunctionResponse`, part rules of `convertMessages`) | part and signature rules | adapted |
| `core/format/google/schema.ts` | pi-ai `dist/api/google-shared.js` (`sanitizeForOpenApi`, `rewriteConstAsEnum`, schema keyword sets) | schema sanitizing | copied |
| `core/format/google/thinking.ts` | pi-ai `dist/api/google-shared.js` (`usesGoogleThinkingLevel`, `getDisabledGoogleThinkingConfig`), `dist/api/google-generative-ai.js` (`getGoogleBudget`) | thinking level and budget tables | copied |
| `core/format/google/request.ts` | pi-ai `dist/api/google-shared.js` (`mapToolChoice`, `resolveGoogleFunctionCallingMode`, `supportsGoogleStrictToolSampling`); DSH `dsh-llm-pi-ai/src/context.ts` (mid-conversation system rule, tool-name recovery) | tool-choice mapping, `<system-reminder>` rule | copied / adapted |
| `core/format/google/stream.ts`, `core/format/google/response.ts` | pi-ai `dist/api/google-generative-ai.js` (stream loop), `dist/api/google-shared.js` (`mapStopReason`) | chunk to event rules, finish, usage, id synthesis | adapted (content filter, raw REST SSE) |
| `core/ir/stream.ts` (assembler) | DSH `dsh-llm/src/assembler.ts` | first-seen block order, keep/drop | adapted (existing port) |
| `core/upstream/providerError.ts` | DSH `dsh-llm/src/error.ts` | context-window detectors | adapted (existing port) |

Rows whose Hydrogen file is written by a later work card of the protocol-mode
rewrite gain their file header with that card. Not used from either project:
runtimes, transports, retry, credentials, catalog or discovery code, and
`@google/genai` (neither copied nor depended on).
