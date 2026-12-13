/**
 * Ceilings on one streamed upstream response.
 *
 * Black-box regression suite. An upstream that keeps trickling bytes resets the
 * idle timeout on every chunk, so the idle timeout alone lets it hold a request
 * (and everything accumulating its output) open without end. `boundedStream`
 * adds a total-size and a total-duration ceiling: the body passes through
 * unchanged until either is exceeded, then the returned stream fails and the
 * source is destroyed. `UpstreamClient.postStream` must hand its body out
 * through that guard.
 *
 * Synthetic in-memory streams only; `undici.request` is mocked, so nothing
 * touches the network.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { PassThrough, Readable } from "node:stream";

const outboundRequest = vi.hoisted(() => vi.fn());
vi.mock("undici", async (importOriginal) => ({ ...(await importOriginal<typeof import("undici")>()), request: outboundRequest }));

import {
  boundedStream,
  MAX_STREAM_BODY_BYTES,
  MAX_STREAM_DURATION_MS,
  STREAM_TOO_LARGE,
  STREAM_TOO_LONG,
  UpstreamClient,
} from "../src/core/upstream/client";
import { SsrfGuard } from "../src/core/upstream/ssrf";

/** Every literal the suite relies on, named once. */
const S = {
  /** Small ceilings so the boundaries are cheap to reach. */
  maxBytes: 64,
  maxMs: 1_000,
  /** A duration ceiling far beyond any size-only case. */
  roomyMs: 60_000,
  /** A size ceiling far beyond any duration-only case. */
  roomyBytes: 1_024 * 1_024,
  fill: "x",
  chunkBytes: 16,
  trickleEveryMs: 100,
  expected: {
    maxBodyBytes: 128 * 1024 * 1024,
    maxDurationMs: 2 * 60 * 60 * 1000,
    tooLarge: "128 MiB",
    tooLong: "2 hour",
  },
  /** Only these are faked: streams rely on real nextTick/setImmediate. */
  fakedTimers: ["setTimeout", "clearTimeout", "Date"] as const,
  upstream: { url: "http://127.0.0.1:9/v1/chat/completions", status: 200, headers: { "content-type": "text/event-stream" }, timeoutMs: 5_000 },
  frames: ["data: one\n\n", "data: two\n\n"],
  /** Real-time grace for stream events to propagate. */
  settleMs: 20,
} as const;

interface Outcome { bytes: Buffer; error: Error | null; ended: boolean }

/** Drain a stream to its end or its failure. */
function drain(stream: Readable): Promise<Outcome> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let ended = false;
    stream.on("data", (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
    stream.on("end", () => { ended = true; });
    stream.on("error", (error: Error) => resolve({ bytes: Buffer.concat(chunks), error, ended }));
    stream.on("close", () => resolve({ bytes: Buffer.concat(chunks), error: null, ended }));
  });
}

const bytesOf = (length: number): Buffer => Buffer.alloc(length, S.fill);
/** A finished source delivering `total` bytes in chunks of `chunk`. */
const sourceOf = (total: number, chunk: number = total || 1): Readable =>
  Readable.from((function* () { for (let sent = 0; sent < total; sent += chunk) yield bytesOf(Math.min(chunk, total - sent)); })(), { objectMode: false });
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const useFakeClock = (): void => { vi.useFakeTimers({ toFake: [...S.fakedTimers] }); };

afterEach(() => {
  vi.useRealTimers();
  outboundRequest.mockReset();
});

// Technique: Equivalence Partitioning on the documented constants (one value each).
describe("published ceilings", () => {
  it("are 128 MiB and 2 hours, with messages that name them", () => {
    expect(MAX_STREAM_BODY_BYTES).toBe(S.expected.maxBodyBytes);
    expect(MAX_STREAM_DURATION_MS).toBe(S.expected.maxDurationMs);
    expect(STREAM_TOO_LARGE).toContain(S.expected.tooLarge);
    expect(STREAM_TOO_LONG).toContain(S.expected.tooLong);
    expect(STREAM_TOO_LARGE).not.toBe(STREAM_TOO_LONG);
  });
});

// Technique: Boundary Value Analysis on total bytes (0 | max - 1 | max | max + 1),
// plus Equivalence Partitioning on how the bytes are chunked (one chunk | many).
describe("size ceiling", () => {
  it.each([0, 1, S.maxBytes - 1, S.maxBytes])("passes a %i-byte body through unchanged", async (total) => {
    const source = sourceOf(total);
    const out = await drain(boundedStream(source, S.maxBytes, S.roomyMs));
    expect(out.error).toBeNull();
    expect(out.ended).toBe(true);
    expect(out.bytes.equals(bytesOf(total))).toBe(true);
  });

  it("fails with STREAM_TOO_LARGE one byte over the ceiling and destroys the source", async () => {
    const source = sourceOf(S.maxBytes + 1);
    const out = await drain(boundedStream(source, S.maxBytes, S.roomyMs));
    expect(out.error?.message).toBe(STREAM_TOO_LARGE);
    expect(out.ended).toBe(false);
    expect(source.destroyed).toBe(true);
  });

  it("counts bytes cumulatively across chunks: exactly the ceiling in many chunks passes", async () => {
    const out = await drain(boundedStream(sourceOf(S.maxBytes, S.chunkBytes), S.maxBytes, S.roomyMs));
    expect(out.error).toBeNull();
    expect(out.bytes.length).toBe(S.maxBytes);
  });

  it("counts bytes cumulatively across chunks: the chunk that crosses the ceiling fails the stream", async () => {
    // A live source: only the destroy proves the upstream is torn down.
    const source = new PassThrough();
    const guard = boundedStream(source, S.maxBytes, S.roomyMs);
    const done = drain(guard);
    for (let sent = 0; sent < S.maxBytes; sent += S.chunkBytes) source.write(bytesOf(S.chunkBytes));
    await settle();
    expect(guard.destroyed).toBe(false);
    source.write(bytesOf(1));
    const out = await done;
    expect(out.error?.message).toBe(STREAM_TOO_LARGE);
    // Never more than the ceiling reaches the consumer.
    expect(out.bytes.length).toBeLessThanOrEqual(S.maxBytes);
    expect(source.destroyed).toBe(true);
  });

  it("preserves arbitrary (non-text) bytes exactly", async () => {
    const payload = Buffer.from(Array.from({ length: S.maxBytes }, (_, i) => i * 7 % 256));
    const out = await drain(boundedStream(Readable.from([payload.subarray(0, S.chunkBytes), payload.subarray(S.chunkBytes)]), S.maxBytes, S.roomyMs));
    expect(out.bytes.equals(payload)).toBe(true);
  });
});

// Technique: Boundary Value Analysis on elapsed time (max - 1 | max), with fake timers.
describe("duration ceiling", () => {
  it("a silent open stream is still alive 1 ms before the ceiling and fails with STREAM_TOO_LONG at it", async () => {
    useFakeClock();
    const source = new PassThrough();
    const guard = boundedStream(source, S.roomyBytes, S.maxMs);
    const done = drain(guard);
    vi.advanceTimersByTime(S.maxMs - 1);
    await settle();
    expect(guard.destroyed).toBe(false);
    expect(source.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    const out = await done;
    expect(out.error?.message).toBe(STREAM_TOO_LONG);
    expect(source.destroyed).toBe(true);
  });

  it("an upstream that keeps trickling bytes does not postpone the deadline", async () => {
    useFakeClock();
    const source = new PassThrough();
    const guard = boundedStream(source, S.roomyBytes, S.maxMs);
    const done = drain(guard);
    for (let elapsed = S.trickleEveryMs; elapsed < S.maxMs; elapsed += S.trickleEveryMs) {
      vi.advanceTimersByTime(S.trickleEveryMs);
      source.write(bytesOf(1));
      await settle();
    }
    expect(guard.destroyed).toBe(false);
    vi.advanceTimersByTime(S.trickleEveryMs);
    const out = await done;
    expect(out.error?.message).toBe(STREAM_TOO_LONG);
    expect(out.bytes.length).toBe(S.maxMs / S.trickleEveryMs - 1);
    expect(source.destroyed).toBe(true);
  });

  it("fires on a real (short) timer as well", async () => {
    const source = new PassThrough();
    const out = await drain(boundedStream(source, S.roomyBytes, S.settleMs));
    expect(out.error?.message).toBe(STREAM_TOO_LONG);
    expect(source.destroyed).toBe(true);
  });
});

// Technique: Decision Table.
//   bytes > max | deadline passed | expected
//   no          | no              | passes through, ends cleanly
//   yes         | no              | STREAM_TOO_LARGE
//   no          | yes             | STREAM_TOO_LONG
//   yes (first) | yes (later)     | STREAM_TOO_LARGE only; the deadline adds no second error
describe("size and duration together", () => {
  it("under both ceilings the body ends cleanly", async () => {
    const out = await drain(boundedStream(sourceOf(S.maxBytes, S.chunkBytes), S.maxBytes, S.maxMs));
    expect(out).toMatchObject({ error: null, ended: true });
  });

  it("a size failure is reported once; the deadline passing afterwards adds nothing", async () => {
    useFakeClock();
    const guard = boundedStream(sourceOf(S.maxBytes + 1), S.maxBytes, S.maxMs);
    const errors: Error[] = [];
    guard.on("error", (error: Error) => errors.push(error));
    guard.resume();
    await vi.waitFor(() => expect(guard.destroyed).toBe(true));
    vi.advanceTimersByTime(S.maxMs * 2);
    await settle();
    expect(errors.map((error) => error.message)).toEqual([STREAM_TOO_LARGE]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Technique: State Transition.
//   [open] --source ends--> [ended]: deadline cleared, no late error
//   [open] --consumer destroys guard--> [destroyed]: source destroyed, deadline cleared
//   [open] --source errors--> [failed]: the source's own error surfaces, deadline cleared
describe("stream lifecycle", () => {
  it("a stream that ends normally clears its deadline: no late error, no timer left", async () => {
    useFakeClock();
    const guard = boundedStream(sourceOf(S.maxBytes, S.chunkBytes), S.maxBytes, S.maxMs);
    const errors: Error[] = [];
    guard.on("error", (error: Error) => errors.push(error));
    const out = await drain(guard);
    expect(out).toMatchObject({ error: null, ended: true });
    await settle();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(S.maxMs * 2);
    await settle();
    expect(errors).toEqual([]);
  });

  it("destroying the returned stream destroys the source and clears the deadline", async () => {
    useFakeClock();
    const source = new PassThrough();
    const guard = boundedStream(source, S.roomyBytes, S.maxMs);
    guard.on("error", () => undefined);
    source.write(bytesOf(S.chunkBytes));
    await settle();
    guard.destroy();
    await vi.waitFor(() => expect(source.destroyed).toBe(true));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("a failing source fails the returned stream with the source's own error", async () => {
    useFakeClock();
    const source = new PassThrough();
    const done = drain(boundedStream(source, S.roomyBytes, S.maxMs));
    const upstreamFailure = new Error("synthetic upstream reset");
    source.destroy(upstreamFailure);
    expect((await done).error).toBe(upstreamFailure);
    await settle();
    expect(vi.getTimerCount()).toBe(0);
  });
});

// Technique: Equivalence Partitioning (healthy body | never-ending body) on the
// real client, with the outbound HTTP call mocked.
describe("UpstreamClient.postStream returns its body through the guard", () => {
  const client = (): UpstreamClient => new UpstreamClient(new SsrfGuard({ allowPrivate: true, allowlist: () => [] }));
  const respondWith = (body: Readable): void => {
    outboundRequest.mockResolvedValue({ statusCode: S.upstream.status, headers: S.upstream.headers, body });
  };
  const post = (c: UpstreamClient) => c.postStream(S.upstream.url, {}, { stream: true }, { timeoutMs: S.upstream.timeoutMs });

  it("relays status, headers and the body bytes unchanged", async () => {
    respondWith(Readable.from(S.frames.map((frame) => Buffer.from(frame))));
    const res = await post(client());
    expect(outboundRequest).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(S.upstream.status);
    expect(res.headers).toEqual(S.upstream.headers);
    const out = await drain(res.body as Readable);
    expect(out.error).toBeNull();
    expect(out.bytes.toString()).toBe(S.frames.join(""));
  });

  it("a body that never ends is cut off with STREAM_TOO_LONG at the default duration ceiling", async () => {
    // Faked before the call: the guard arms its deadline inside postStream.
    useFakeClock();
    const source = new PassThrough();
    respondWith(source);
    const guarded = await post(client());
    const done = drain(guarded.body as Readable);
    source.write(Buffer.from(S.frames[0]));
    vi.advanceTimersByTime(MAX_STREAM_DURATION_MS - 1);
    await settle();
    expect(source.destroyed).toBe(false);
    vi.advanceTimersByTime(1);
    const out = await done;
    expect(out.error?.message).toBe(STREAM_TOO_LONG);
    expect(out.bytes.toString()).toBe(S.frames[0]);
    expect(source.destroyed).toBe(true);
  });

  it("destroying the returned body tears the upstream body down", async () => {
    const source = new PassThrough();
    respondWith(source);
    const res = await post(client());
    const body = res.body as Readable;
    body.on("error", () => undefined);
    body.destroy();
    await vi.waitFor(() => expect(source.destroyed).toBe(true));
  });
});
