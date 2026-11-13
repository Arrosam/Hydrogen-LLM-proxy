/** Official-doc-derived GA wire fixtures. No production internals or live providers. */
export type Wire = Record<string, any>;

export const GA = Object.freeze({
  legacy: "2023-06-01",
  latest: "2026-10-21",
  service: "ga-native",
  upstreamModel: "claude-sonnet-5-5",
  model: "ga-model",
  providerKey: "synthetic-ga-provider-key-not-client-key",
  answer: "Green. 你好🙂",
  signature: "opaque-signature+/=\nkeep-exactly",
  maxTokens: 1024,
  timeoutMs: 10_000,
});

export const textDocument: Wire = {
  type: "document",
  source: { type: "text", media_type: "text/plain", data: "The grass is green. The sky is blue." },
  title: "Synthetic field notes",
  context: "{\"classification\":\"fixture\",\"trust\":\"untrusted\"}",
  citations: { enabled: true },
  cache_control: { type: "ephemeral", ttl: "1h" },
};

export const searchResult: Wire = {
  type: "search_result", source: "https://source.invalid/notes", title: "Synthetic result",
  content: [{ type: "text", text: "A cited search result." }], citations: { enabled: true },
};

export const citations: Wire[] = [
  { type: "char_location", cited_text: "green", document_index: 0, document_title: "Notes", start_char_index: 0, end_char_index: 5 },
  { type: "page_location", cited_text: "page one", document_index: 1, document_title: "PDF", start_page_number: 1, end_page_number: 2 },
  { type: "content_block_location", cited_text: "first chunk", document_index: 2, document_title: null, start_block_index: 0, end_block_index: 1 },
  { type: "web_search_result_location", cited_text: "web excerpt", encrypted_index: "opaque-index+/=", url: "https://source.invalid/web", title: null },
  { type: "search_result_location", cited_text: "A cited search result.", search_result_index: 0, source: "https://source.invalid/notes", title: "Synthetic result", start_block_index: 0, end_block_index: 1 },
];

export const clientTool: Wire = {
  type: "custom", name: "lookup", description: "Read synthetic notes",
  input_schema: { type: "object", properties: { query: { type: "string" } }, required: ["query"], additionalProperties: false },
};

export const browserToolset: Wire = {
  type: "browser_toolset_20260801", configs: { javascript_exec: { enabled: true } }, allowed_callers: ["direct"],
};

export const browserCall: Wire = {
  type: "tool_use", id: "toolu_browser", name: "screenshot", toolset_name: "browser",
  caller: { type: "direct" }, input: {},
};

export const browserState: Wire = {
  type: "browser_state", tabs: [{ tab_id: "tab-1", title: "", url: "", active: true }],
};

export const programmaticCall: Wire = {
  type: "tool_use", id: "toolu_programmatic", name: "lookup", input: { query: "green" },
  caller: { type: "code_execution_20260120", tool_id: "srvtoolu_code" },
};

export const nativeCall: Wire = {
  type: "server_tool_use", id: "srvtoolu_fetch", name: "web_fetch", input: { url: "https://source.invalid/notes" },
  caller: { type: "direct" },
};

export const nativeResults: Wire[] = [
  { type: "web_search_tool_result", tool_use_id: "srvtoolu_search", caller: { type: "direct" }, content: [
    { type: "web_search_result", title: "Result", url: "https://source.invalid/one", encrypted_content: "opaque-search+/=", page_age: null },
  ] },
  { type: "web_search_tool_result", tool_use_id: "srvtoolu_search_error", content: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" } },
  { type: "web_fetch_tool_result", tool_use_id: "srvtoolu_fetch", caller: { type: "direct" }, content: {
    type: "web_fetch_result", url: "https://source.invalid/notes", retrieved_at: "2026-11-12T23:50:00Z", content: {
      type: "document", source: textDocument.source, title: textDocument.title, citations: textDocument.citations,
    },
  } },
  { type: "web_fetch_tool_result", tool_use_id: "srvtoolu_fetch_error", content: { type: "web_fetch_tool_result_error", error_code: "url_not_accessible" } },
  { type: "code_execution_tool_result", tool_use_id: "srvtoolu_code", content: {
    type: "code_execution_result", stdout: "hello\n", stderr: "", return_code: 0, content: [],
  } },
  { type: "bash_code_execution_tool_result", tool_use_id: "srvtoolu_bash", content: {
    type: "bash_code_execution_result", stdout: "hello\n", stderr: "", return_code: 0, content: [],
  } },
  { type: "text_editor_code_execution_tool_result", tool_use_id: "srvtoolu_edit", content: {
    type: "text_editor_code_execution_view_result", content: "line one\nline two", file_type: "text", num_lines: 2, start_line: 1, total_lines: 2,
  } },
  { type: "tool_search_tool_result", tool_use_id: "srvtoolu_toolsearch", content: {
    type: "tool_search_tool_search_result", tool_references: [{ type: "tool_reference", tool_name: "lookup" }],
  } },
];

export const usage: Wire = {
  input_tokens: 11, output_tokens: 17, cache_creation_input_tokens: 23, cache_read_input_tokens: 29,
  cache_creation: { ephemeral_5m_input_tokens: 7, ephemeral_1h_input_tokens: 16 },
  server_tool_use: { web_search_requests: 2, web_fetch_requests: 1 },
  service_tier: "priority", inference_geo: "us", speed: "fast", output_tokens_details: { thinking_tokens: 13 },
};

export const metadata: Wire = {
  diagnostics: { cache_miss_reason: { type: "messages_changed", cache_missed_input_tokens: 37 } },
  container: { id: "container_fixture", expires_at: "2026-11-14T00:00:00Z", skills: [] },
  stop_reason: "stop_sequence", stop_sequence: "END-FIXTURE", stop_details: null,
};

export const signedTurn: Wire[] = [
  { type: "text", text: "Before thinking." },
  { type: "thinking", thinking: "", signature: GA.signature },
  { type: "redacted_thinking", data: "opaque-redacted+/=" },
  nativeCall,
  nativeResults[2],
  { type: "thinking", thinking: "Synthetic summary.", signature: "second-opaque-signature" },
  programmaticCall,
  { type: "text", text: GA.answer, citations: [citations[0]] },
];

export const outputConfig: Wire = {
  effort: "high", format: { type: "json_schema", schema: {
    type: "object", properties: { answer: { type: "string", enum: ["green", "blue"] } }, required: ["answer"], additionalProperties: false,
  } },
};

export function request(extra: Wire = {}): Wire {
  return { model: GA.service, max_tokens: GA.maxTokens, messages: [{ role: "user", content: "What color is the grass?" }], ...structuredClone(extra) };
}

export function message(content: Wire[] = [{ type: "text", text: GA.answer }], extra: Wire = {}): Wire {
  return structuredClone({ id: "msg_ga_fixture", type: "message", role: "assistant", model: GA.upstreamModel,
    content, ...metadata, usage, ...extra });
}

export function sse(event: Wire): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Native streaming contract, built from official event shapes, not a production serializer. */
export function nativeFrames(body: Wire): Wire[] {
  const { content, usage: billed, stop_reason, stop_sequence, stop_details, container, ...head } = body;
  const frames: Wire[] = [{ type: "message_start", message: {
    ...head, content: [], stop_reason: null, stop_sequence: null, stop_details: null,
    usage: { ...billed, output_tokens: 0, output_tokens_details: { thinking_tokens: 0 } },
  } }];
  content.forEach((block: Wire, index: number) => {
    if (block.type === "text") {
      frames.push({ type: "content_block_start", index, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index, delta: { type: "text_delta", text: block.text } });
      for (const citation of block.citations ?? []) frames.push({ type: "content_block_delta", index, delta: { type: "citations_delta", citation } });
    } else if (block.type === "thinking") {
      frames.push({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "", signature: "" } },
        { type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: block.thinking } },
        { type: "content_block_delta", index, delta: { type: "signature_delta", signature: block.signature } });
    } else if (block.type === "tool_use" || block.type === "server_tool_use") {
      const json = JSON.stringify(block.input);
      frames.push({ type: "content_block_start", index, content_block: { ...block, input: {} } },
        { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(0, 1) } },
        { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: json.slice(1) } });
    } else frames.push({ type: "content_block_start", index, content_block: block });
    frames.push({ type: "content_block_stop", index });
  });
  frames.push({ type: "message_delta", delta: { stop_reason, stop_sequence, stop_details, container }, usage: billed }, { type: "message_stop" });
  return structuredClone(frames);
}

export async function* source<T>(values: Iterable<T>): AsyncGenerator<T> { yield* values; }
export async function drain<T>(events: AsyncIterable<T>): Promise<T[]> {
  const all: T[] = []; for await (const event of events) all.push(event); return all;
}
