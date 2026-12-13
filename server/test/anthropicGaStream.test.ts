/** Independent GA streaming state-machine tests; fixtures derive from official schemas. */
import { describe, expect, it } from "vitest";
import { parseStream, serializeStream } from "../src/core/format";
import { buildResponse } from "../src/core/format/registry";
import { collectStream, fabricateStream, parseSSE } from "../src/core/ir/stream";
import {
  GA, browserCall, citations, drain, message, metadata, nativeCall, nativeFrames, nativeResults,
  programmaticCall, signedTurn, source, sse, usage, type Wire,
} from "./fixtures/anthropicGa";

async function collectedWire(frames: Wire[]): Promise<{ body: Wire; incomplete: boolean }> {
  const { data, incomplete } = await collectStream(parseStream("anthropic", source(frames.map(sse))));
  return { body: buildResponse("anthropic", data).render("anthropic", GA.service), incomplete };
}

async function relayedWire(frames: Wire[]): Promise<{ body: Wire; incomplete: boolean }> {
  const wire = await drain(serializeStream("anthropic", parseStream("anthropic", source(frames.map(sse))), { model: GA.service }));
  const { data, incomplete } = await collectStream(parseStream("anthropic", source(wire)));
  return { body: buildResponse("anthropic", data).render("anthropic", GA.service), incomplete };
}

describe("State Transition UC4: citations bind to indexed text blocks", () => {
  it.each(citations)("collects and relays $type independently of adjacent uncited text", async citation => {
    const content = [{ type: "text", text: "Before." }, { type: "text", text: "Claim.", citations: [citation] }, { type: "text", text: "After." }];
    const frames = nativeFrames(message(content));
    for (const run of [collectedWire, relayedWire]) {
      const result = await run(frames);
      expect(result.incomplete).toBe(false);
      expect(result.body.content).toEqual(content);
    }
  });

  it("preserves citations in block_start then appends delta citations exactly once", async () => {
    const content = [{ type: "text", text: "First", citations: [citations[0], citations[1]] }, { type: "text", text: "Second", citations: [citations[4]] }];
    const frames = nativeFrames(message(content));
    const start = frames.find(frame => frame.type === "content_block_start" && frame.index === 0)!;
    start.content_block = { type: "text", text: "First", citations: [citations[0]] };
    const filtered = frames.filter(frame => !(frame.type === "content_block_delta" && frame.index === 0 &&
      (frame.delta.type === "text_delta" || frame.delta.citation?.type === "char_location")));
    expect((await relayedWire(filtered)).body.content).toEqual(content);
  });

  it("does not merge five claims or move a citation to the neighboring block", async () => {
    const content = citations.map((citation, index) => ({ type: "text", text: `Claim ${index} 你好🙂`, citations: [citation] }));
    const frames = nativeFrames(message(content));
    expect((await collectedWire(frames)).body.content).toEqual(content);
    expect((await relayedWire(frames)).body.content).toEqual(content);
  });
});

describe("State Transition UC3/UC5/UC6/UC7: exact native block order", () => {
  const contents: Array<{ label: string; content: Wire[] }> = [
    { label: "omitted/summarized/redacted thinking between tool and text", content: signedTurn },
    { label: "browser namespaced call", content: [browserCall] },
    { label: "programmatic caller", content: [programmaticCall] },
    ...nativeResults.map(result => ({ label: `${result.type}:${result.tool_use_id}`, content: [nativeCall, result, { type: "text", text: GA.answer }] })),
  ];
  it.each(contents)("collects and reserializes $label", async ({ content }) => {
    const frames = nativeFrames(message(content, { stop_reason: content.at(-1)?.type === "tool_use" ? "tool_use" : "end_turn", stop_sequence: null }));
    expect((await collectedWire(frames)).body.content).toEqual(content);
    expect((await relayedWire(frames)).body.content).toEqual(content);
  });

  it("fabrication preserves native block boundaries as well as live parse/serialize", async () => {
    const { data } = await collectStream(parseStream("anthropic", source(nativeFrames(message(signedTurn)).map(sse))));
    const wire = await drain(serializeStream("anthropic", fabricateStream(data, Infinity), { model: GA.service }));
    const replay = await collectStream(parseStream("anthropic", source(wire)));
    expect(buildResponse("anthropic", replay.data).render("anthropic", GA.service).content).toEqual(signedTurn);
  });

  it("retains signature bytes before block close and closes each block before opening the next", async () => {
    const wire = serializeStream("anthropic", parseStream("anthropic", source(nativeFrames(message(signedTurn)).map(sse))), { model: GA.service });
    let active: number | undefined;
    const types: string[] = [];
    const signatures: string[] = [];
    for await (const frame of parseSSE(wire)) {
      const event = JSON.parse(frame.data);
      if (event.type === "content_block_start") {
        expect(active).toBeUndefined(); active = event.index; types.push(event.content_block.type);
        if (event.content_block.type === "thinking" && event.content_block.signature) signatures.push(event.content_block.signature);
      } else if (event.type === "content_block_delta") {
        expect(event.index).toBe(active);
        if (event.delta.type === "signature_delta") signatures.push(event.delta.signature);
      } else if (event.type === "content_block_stop") {
        expect(event.index).toBe(active); active = undefined;
      }
    }
    expect(active).toBeUndefined();
    expect(types).toEqual(signedTurn.map(block => block.type));
    expect(signatures).toEqual([GA.signature, "second-opaque-signature"]);
  });
});

describe("State Transition UC9: metadata and cumulative usage", () => {
  it("retains diagnostics from start and final container/stop fields across stream boundaries", async () => {
    const finalMetadata = { ...metadata, stop_reason: "refusal", stop_sequence: null,
      stop_details: { type: "refusal", category: "general_harms", explanation: "Synthetic refusal" } };
    const frames = nativeFrames(message(undefined, finalMetadata));
    for (const run of [collectedWire, relayedWire]) {
      const { body, incomplete } = await run(frames);
      expect(incomplete).toBe(false);
      for (const key of ["diagnostics", "container", "stop_reason", "stop_sequence", "stop_details"]) expect(body[key]).toEqual(finalMetadata[key as keyof typeof finalMetadata]);
      expect(body.usage).toEqual(usage);
    }
  });

  it.each(["stop_sequence", "pause_turn", "model_context_window_exceeded", "future_ga_reason"])("retains raw %s rather than reducing it to a generic stop", async stop_reason => {
    const frames = nativeFrames(message(undefined, { stop_reason, stop_sequence: stop_reason === "stop_sequence" ? "END-FIXTURE" : null }));
    const result = await relayedWire(frames);
    expect(result.body.stop_reason).toBe(stop_reason);
    expect(result.body.stop_sequence).toBe(stop_reason === "stop_sequence" ? "END-FIXTURE" : null);
  });

  it("partial cumulative snapshots retain omitted metadata without adding old token totals", async () => {
    const frames = nativeFrames(message());
    const final = frames.find(frame => frame.type === "message_delta")!;
    final.usage = { output_tokens: 19, output_tokens_details: { thinking_tokens: 14 } };
    const { body } = await relayedWire(frames);
    expect(body.usage).toEqual({ ...usage, output_tokens: 19, output_tokens_details: { thinking_tokens: 14 } });
  });

  it("explicit zero counters replace earlier nonzero counters and preserve non-counter metadata", async () => {
    const frames = nativeFrames(message());
    const final = frames.find(frame => frame.type === "message_delta")!;
    final.usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0,
      cache_creation: { ephemeral_5m_input_tokens: 0, ephemeral_1h_input_tokens: 0 },
      server_tool_use: { web_search_requests: 0, web_fetch_requests: 0 }, output_tokens_details: { thinking_tokens: 0 } };
    expect((await relayedWire(frames)).body.usage).toEqual({ ...usage, ...final.usage });
  });
});

describe("State Transition UC10: additive events, corruption and cancellation", () => {
  it("handles ping and a future event gracefully without changing known blocks", async () => {
    const content = [{ type: "text", text: GA.answer, citations: [citations[0]] }];
    const frames = nativeFrames(message(content));
    frames.splice(2, 0, { type: "ping" }, { type: "future_ga_event", payload: { opaque: [1, 2] } });
    const result = await relayedWire(frames);
    expect(result.incomplete).toBe(false);
    expect(result.body.content).toEqual(content);
  });

  it.each([1, 2, 7])("keeps UTF-8 and citation JSON exact across %s-byte chunks", async size => {
    const content = [{ type: "text", text: GA.answer, citations: [citations[0]] }];
    const bytes = Buffer.from(nativeFrames(message(content)).map(sse).join(""));
    async function* chunks() { for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size); }
    const result = await collectStream(parseStream("anthropic", chunks()));
    expect(result.incomplete).toBe(false);
    expect(buildResponse("anthropic", result.data).render("anthropic", GA.service).content).toEqual(content);
  });

  it("does not declare completion when EOF omits message_stop", async () => {
    const frames = nativeFrames(message());
    frames.pop();
    const { incomplete } = await collectStream(parseStream("anthropic", source(frames.map(sse))));
    expect(incomplete).toBe(true);
  });

  it("does not declare completion when EOF arrives inside a tool argument", async () => {
    const frames = nativeFrames(message([programmaticCall]));
    const cut = frames.findIndex(frame => frame.type === "content_block_delta");
    const { incomplete } = await collectStream(parseStream("anthropic", source(frames.slice(0, cut + 1).map(sse))));
    expect(incomplete).toBe(true);
  });

  it("does not fabricate an empty valid tool input from malformed complete JSON", async () => {
    const frames = nativeFrames(message([programmaticCall]));
    const deltas = frames.filter(frame => frame.type === "content_block_delta" && frame.delta.type === "input_json_delta");
    deltas[0].delta.partial_json = "{bad"; deltas[1].delta.partial_json = " JSON";
    let result;
    try { result = await collectStream(parseStream("anthropic", source(frames.map(sse)))); }
    catch { return; } // Explicit parse failure is valid; successful empty {} is not.
    expect(result.incomplete).toBe(true);
  });

  it("propagates upstream error instead of yielding a successful complete answer", async () => {
    const frames = nativeFrames(message());
    frames.splice(-2, 2, { type: "error", error: { type: "overloaded_error", message: "Synthetic overload" } });
    let result;
    try { result = await collectStream(parseStream("anthropic", source(frames.map(sse)))); }
    catch { return; }
    expect(result.incomplete).toBe(true);
  });

  it("closes its underlying async source immediately when the consumer cancels", async () => {
    let closed = false;
    async function* cancellable() {
      try { yield* nativeFrames(message(signedTurn)).map(sse); }
      finally { closed = true; }
    }
    const parsed = parseStream("anthropic", cancellable());
    await parsed.next();
    await parsed.return(undefined as never);
    expect(closed).toBe(true);
  });
});
