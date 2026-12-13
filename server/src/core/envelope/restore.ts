import type { ContentPart, Message } from "../ir/content";
import type { AssistantSource, BlockBinding } from "../ir/producer";
import type { ReplayKeyring } from "../../security/replayKeys";
import { ENVELOPE_LIMITS } from "./limits";
import { isLegacyValue, LEGACY_V1, legacyReasoningText } from "./legacy";
import { BLOCK_KINDS, RECORD_SCHEMA, STRING_KINDS, joinFragments, parseRecord, publicValue, sameProducer, sha256, sourceOf,
  type BlockDescriptor, type BlockKind, type BlockRecord, type EndRecord, type FragmentRecord } from "./records";
import { EnvelopeCipher, sealerFactory } from "./seal";
import type { CarrierRef, CreateSealer, EnvelopeBinding, InlinedReasoning, RestoreProvenance } from "./types";

/**
 * Restore of the portable envelope (ARCH §6.4, manager ruling 3).
 *
 * `CarrierRef.run` is the 0-based index of the assistant message among the
 * assistant messages of `messages` (raw wire order, before normalization);
 * `directPart` indexes that message's content. A maximal sequence of adjacent
 * assistant messages is one run: a generation never spans a tool output or a
 * user message, and one run may hold several generations (hosted tool loops).
 *
 * Every value is authenticated under the client binding, then validated. A run
 * is rebuilt from its attested generations only when its public content is
 * exactly covered by them (kind by kind, byte-exact, digest-checked); on any
 * mismatch or ambiguity the run keeps its client content with no provenance
 * (fail closed). A null binding never restores anything.
 */

export interface RestoreReport {
  /** Carrier values seen. */
  carriers: number;
  /** Values that failed authentication, validation or reassembly. */
  rejected: number;
  /** Values not processed: bad run index or past an aggregate budget. */
  ignored: number;
  /** Generations restored with at least one bound block. */
  generations: number;
  /** Blocks restored with a binding. */
  restoredBlocks: number;
  /** Runs carrying sealed values that kept their client content unbound. */
  degradedRuns: number;
  /** v1 values whose text was used (ARCH §9.3). */
  legacyTexts: number;
}

export interface RestoreResult {
  messages: Message[];
  report: RestoreReport;
}

interface Direct { message: number; part: number }

interface Opened<R> { record: R; bytes: Buffer; direct?: Direct }

interface Run {
  /** Message indexes of the run, ascending and adjacent. */
  messages: number[];
  opened: Opened<BlockRecord | EndRecord>[];
  fragments: Opened<FragmentRecord>[];
  legacy: string[];
}

interface Entry {
  descriptor: BlockDescriptor;
  /** The authenticated block, absent when its record is missing or invalid. */
  block?: BlockRecord;
  direct?: Direct;
}

interface Generation {
  turn: string;
  source: AssistantSource;
  entries: Entry[];
  /** Every descriptor has a valid block. */
  complete: boolean;
}

/** Pre-rewrite replay fields and ownership a client part may carry; never trusted. */
const UNTRUSTED_PART_FIELDS = ["binding", ...LEGACY_V1.PART_FIELDS] as const;

function emptyReport(): RestoreReport {
  return { carriers: 0, rejected: 0, ignored: 0, generations: 0, restoredBlocks: 0, degradedRuns: 0, legacyTexts: 0 };
}

/** Adjacent assistant messages grouped into runs, plus assistant ordinal -> run. */
function assistantRuns(messages: readonly Message[]): { runs: Run[]; assistantAt: number[]; runOf: Map<number, Run> } {
  const runs: Run[] = [];
  const assistantAt: number[] = [];
  const runOf = new Map<number, Run>();
  messages.forEach((m, i) => {
    if (m.role !== "assistant") return;
    const last = runs[runs.length - 1];
    const run = last && last.messages[last.messages.length - 1] === i - 1 ? last : { messages: [], opened: [], fragments: [], legacy: [] };
    if (run !== last) runs.push(run);
    run.messages.push(i);
    assistantAt.push(i);
    runOf.set(i, run);
  });
  return { runs, assistantAt, runOf };
}

function cleanPart(part: ContentPart): ContentPart {
  const copy = { ...part } as Record<string, unknown>;
  for (const field of UNTRUSTED_PART_FIELDS) delete copy[field];
  return copy as unknown as ContentPart;
}

function bindingOf(generation: Generation, block: BlockRecord): BlockBinding {
  return {
    source: generation.source, turn: generation.turn, ordinal: block.ordinal,
    ...(block.replay ? { replay: block.replay } : {}), ...(block.call ? { call: block.call } : {}),
  };
}

/** Half-open position range: UTF-8 bytes of a string kind's concatenated
 * public text, or the index of a discrete part among its kind. */
type Span = readonly [number, number];

/** One resolved entry: its rebuilt part (null when omitted, never synthesized)
 * and the public range it was resolved from. */
interface Placed { part: ContentPart | null; span: Span }

/** The range each public part of one kind occupies, in the coordinates of
 * {@link Placed.span}. */
function partSpans(kind: BlockKind, parts: readonly ContentPart[]): Map<ContentPart, Span> {
  const spans = new Map<ContentPart, Span>();
  let start = 0;
  for (const [i, part] of parts.entries()) {
    const end = STRING_KINDS.includes(kind) ? start + Buffer.byteLength((part as { text: string }).text) : i + 1;
    spans.set(part, [STRING_KINDS.includes(kind) ? start : i, end]);
    start = end;
  }
  return spans;
}

/** Whether a part at `part` is associated with the value resolved at `entry`:
 * a non-empty part overlaps it, an empty part (a signature-only tail) touches it. */
function associated(part: Span, entry: Span): boolean {
  return part[1] > part[0] ? part[0] < entry[1] && entry[0] < part[1] : entry[0] <= part[0] && part[0] <= entry[1];
}

/** Split concatenated string parts back into the attested blocks by exact UTF-8
 * byte ranges; null on any mismatch. Hidden reasoning is rebuilt from the seal;
 * missing answer text is never synthesized. */
function resolveStrings(kind: BlockKind, parts: ContentPart[], entries: Entry[]): Placed[] | null {
  const texts = parts.map(p => (p as { text: string }).text);
  const joined = Buffer.from(texts.join(""));
  if (joined.length === 0) {
    return entries.map(e => ({ span: [0, 0], part: kind === "reasoning"
      ? (e.block ? { type: "reasoning", text: e.block.text ?? "" } : null)
      : (e.descriptor.length === 0 ? { type: "text", text: "" } : null) }));
  }
  if (joined.length !== entries.reduce((sum, e) => sum + e.descriptor.length, 0)) return null;
  const partAt = new Map<string, ContentPart>();
  for (const [p, [start, end]] of partSpans(kind, parts)) partAt.set(start + ":" + end, p);
  let offset = 0;
  const resolved: Placed[] = [];
  for (const e of entries) {
    const end = offset + e.descriptor.length;
    const slice = joined.subarray(offset, end);
    const text = slice.toString();
    if (!Buffer.from(text).equals(slice) || (e.block && sha256(slice) !== e.block.digest)) return null;
    const reused = e.descriptor.length > 0 ? partAt.get(offset + ":" + end) : undefined;
    resolved.push({ part: reused ? cleanPart(reused) : { type: kind as "text" | "reasoning", text }, span: [offset, end] });
    offset = end;
  }
  return resolved;
}

/**
 * The string kinds of a run whose readable reasoning a lossy presentation
 * inlined into the answer text with the deterministic spelling `inline`
 * (ARCH §6.4: `think_tags`). The public text must be exactly the canonical
 * concatenation of each authenticated reasoning text in that spelling and each
 * attested text block (length and digest checked), in canonical order; no
 * public reasoning part may be present. Reasoning is rebuilt from the seal,
 * never from the public text, so neither an edited answer nor an edited inlined
 * thought can verify. Null on any mismatch.
 */
function resolvePresented(parts: ContentPart[], entries: Entry[], inline: InlinedReasoning): Map<Entry, Placed> | null {
  if (parts.some(p => p.type === "reasoning")) return null;
  const joined = Buffer.from(parts.flatMap(p => p.type === "text" ? [p.text] : []).join(""));
  const out = new Map<Entry, Placed>();
  let offset = 0;
  for (const e of entries) {
    if (!STRING_KINDS.includes(e.descriptor.kind)) continue;
    const start = offset;
    if (e.descriptor.kind === "reasoning") {
      // A reasoning record that is missing cannot say what was inlined for it.
      if (!e.block) { if (e.descriptor.length > 0) return null; out.set(e, { part: null, span: [start, start] }); continue; }
      const text = e.block.text ?? "";
      const shown = Buffer.from(text ? inline(text) : "");
      if (!joined.subarray(offset, offset + shown.length).equals(shown)) return null;
      offset += shown.length;
      out.set(e, { part: { type: "reasoning", text }, span: [start, offset] });
      continue;
    }
    const slice = joined.subarray(offset, offset + e.descriptor.length);
    const text = slice.toString();
    if (slice.length !== e.descriptor.length || !Buffer.from(text).equals(slice) || (e.block && sha256(slice) !== e.block.digest)) return null;
    offset += slice.length;
    out.set(e, { part: { type: "text", text }, span: [start, offset] });
  }
  return offset === joined.length ? out : null;
}

/** Pair discrete public parts with the attested blocks in order; null on any
 * mismatch. Absent public parts are omitted, never synthesized from a seal. */
function resolveDiscrete(parts: ContentPart[], entries: Entry[]): Placed[] | null {
  if (parts.length === 0) return entries.map((_, i) => ({ part: null, span: [i, i + 1] }));
  if (parts.length !== entries.length) return null;
  const resolved: Placed[] = [];
  for (const [i, e] of entries.entries()) {
    const part = parts[i]!;
    if (e.block && sha256(publicValue(part)) !== e.block.digest) return null;
    resolved.push({ part: cleanPart(part), span: [i, i + 1] });
  }
  return resolved;
}

class ProvenanceRestorer {
  constructor(private readonly cipher: EnvelopeCipher, private readonly inlined: readonly InlinedReasoning[]) {}

  restore(messages: Message[], refs: CarrierRef[], binding: EnvelopeBinding | null): RestoreResult {
    const report = emptyReport();
    const { runs, assistantAt, runOf } = assistantRuns(messages);
    this.collect(messages, refs, binding, assistantAt, runOf, report);
    const generations = runs.map(run => this.generations(run, report));
    this.dropSharedTurns(generations);
    const out = [...messages];
    const replaced = new Map<number, Message[]>();
    runs.forEach((run, i) => {
      const rebuilt = this.rebuild(messages, run, generations[i]!, report);
      if (rebuilt) replaced.set(run.messages[0]!, rebuilt);
      else this.applyLegacy(out, run, report);
    });
    const result: Message[] = [];
    out.forEach((m, i) => {
      const run = runOf.get(i);
      if (!run || !replaced.has(run.messages[0]!)) result.push(m);
      else if (run.messages[0] === i) result.push(...replaced.get(i)!);
    });
    return { messages: result, report };
  }

  /** Authenticate and bucket every value by run, within aggregate budgets. */
  private collect(messages: Message[], refs: CarrierRef[], binding: EnvelopeBinding | null, assistantAt: number[],
    runOf: Map<number, Run>, report: RestoreReport): void {
    let decoded = 0;
    let frames = 0;
    for (const ref of refs) {
      report.carriers++;
      const index = Number.isSafeInteger(ref.run) ? assistantAt[ref.run] : undefined;
      const run = index === undefined ? undefined : runOf.get(index);
      if (index === undefined || !run || typeof ref.value !== "string") { report.ignored++; continue; }
      if (isLegacyValue(ref.value)) {
        const text = legacyReasoningText(ref.value);
        if (text !== null) run.legacy.push(text);
        continue;
      }
      if (!binding || frames >= ENVELOPE_LIMITS.MAX_FRAMES || decoded > ENVELOPE_LIMITS.MAX_DECODED_BYTES) { report.ignored++; continue; }
      frames++;
      const bytes = this.cipher.open(ref.value, binding);
      decoded += bytes?.length ?? 0;
      const record = bytes && decoded <= ENVELOPE_LIMITS.MAX_DECODED_BYTES ? parseRecord(bytes) : null;
      if (!bytes || !record) { report.rejected++; continue; }
      const direct = ref.directPart !== undefined && messages[index]
        ? { message: index, part: ref.directPart } : undefined;
      if (record.type === RECORD_SCHEMA.TYPE.FRAGMENT) run.fragments.push({ record, bytes, direct });
      else run.opened.push({ record, bytes, direct });
    }
  }

  /** Reassemble fragments, then validate each generation of the run. */
  private generations(run: Run, report: RestoreReport): Generation[] {
    const sets = new Map<string, Opened<FragmentRecord>[]>();
    for (const f of run.fragments) {
      const key = f.record.turn + ":" + f.record.record;
      sets.set(key, [...(sets.get(key) ?? []), f]);
    }
    for (const set of sets.values()) {
      const bytes = joinFragments(set.map(f => f.record));
      const record = bytes ? parseRecord(bytes, false) : null;
      if (!bytes || !record || record.type === RECORD_SCHEMA.TYPE.FRAGMENT || record.turn !== set[0]!.record.turn) {
        report.rejected += set.length;
        continue;
      }
      run.opened.push({ record, bytes, direct: set.find(f => f.direct)?.direct });
    }
    const byTurn = new Map<string, Opened<BlockRecord | EndRecord>[]>();
    for (const o of run.opened) byTurn.set(o.record.turn, [...(byTurn.get(o.record.turn) ?? []), o]);
    return [...byTurn.entries()]
      .map(([turn, records]) => ({ turn, records, first: run.opened.findIndex(o => o.record.turn === turn) }))
      .sort((a, b) => a.first - b.first)
      .flatMap(({ turn, records }) => this.generation(turn, records) ?? []);
  }

  /** One trusted generation: exactly one end, one producer, hash-matched blocks. */
  private generation(turn: string, records: Opened<BlockRecord | EndRecord>[]): Generation | null {
    const ends = new Map<string, EndRecord>();
    const blocks = new Map<number, Map<string, Opened<BlockRecord>>>();
    for (const o of records) {
      const hash = sha256(o.bytes);
      if (o.record.type === RECORD_SCHEMA.TYPE.END) { ends.set(hash, o.record); continue; }
      const versions = blocks.get(o.record.ordinal) ?? new Map<string, Opened<BlockRecord>>();
      if (!versions.has(hash)) versions.set(hash, o as Opened<BlockRecord>);
      blocks.set(o.record.ordinal, versions);
    }
    if (ends.size !== 1) return null;
    const end = [...ends.values()][0]!;
    if (!records.every(o => sameProducer(o.record.producer, end.producer))) return null;
    const entries: Entry[] = end.blocks.map(descriptor => {
      const versions = blocks.get(descriptor.ordinal);
      const only = versions?.size === 1 ? [...versions.entries()][0] : undefined;
      const valid = only && only[0] === descriptor.hash && only[1].record.kind === descriptor.kind
        && only[1].record.length === descriptor.length;
      return valid ? { descriptor, block: only[1].record, direct: only[1].direct } : { descriptor };
    });
    const heads = new Map(entries.flatMap(e => e.block ? [[e.descriptor.ordinal, e.block] as const] : []));
    for (const e of entries) {
      const replay = e.block?.replay;
      if (replay?.kind !== "responses_item") continue;
      const head = heads.get(replay.group);
      const headReplay = head?.replay;
      if (replay.group > e.descriptor.ordinal || headReplay?.kind !== "responses_item" || headReplay.group !== replay.group) {
        delete e.block;
      }
    }
    return { turn, source: sourceOf(end.producer), entries, complete: entries.every(e => e.block) };
  }

  /** A generation claimed by two runs is ambiguous: trusted in neither. */
  private dropSharedTurns(perRun: Generation[][]): void {
    const count = new Map<string, number>();
    for (const gens of perRun) for (const g of gens) count.set(g.turn, (count.get(g.turn) ?? 0) + 1);
    perRun.forEach((gens, i) => { perRun[i] = gens.filter(g => count.get(g.turn) === 1); });
  }

  /** The run's replacement messages (one per generation), or null to keep it. */
  private rebuild(messages: Message[], run: Run, generations: Generation[], report: RestoreReport): Message[] | null {
    const sealed = run.opened.length + run.fragments.length > 0;
    const resolved = generations.length > 0 ? this.resolve(messages, run, generations) : null;
    if (!resolved) {
      if (sealed) report.degradedRuns++;
      return null;
    }
    const first = messages[run.messages[0]!]!;
    const out: Message[] = [];
    for (const g of generations) {
      const content: ContentPart[] = [];
      for (const e of g.entries) {
        const part = resolved.get(e);
        if (!part) continue;
        if (e.block) {
          content.push({ ...part, binding: bindingOf(g, e.block) } as ContentPart);
          report.restoredBlocks++;
        } else content.push(part);
      }
      if (content.length === 0) continue;
      if (g.entries.some(e => e.block)) report.generations++;
      out.push({
        role: "assistant", content,
        ...(first.anthropic ? { anthropic: true } : {}), ...(first.name ? { name: first.name } : {}),
        ...(g.complete ? { source: g.source } : {}),
      });
    }
    return out;
  }

  /** Map every attested entry to its rebuilt part, kind by kind: as presented
   * byte for byte, else as one of the deterministic lossy presentations that
   * inlined authenticated reasoning into the answer (`think_tags`). Null when
   * neither covers the run's public content exactly. */
  private resolve(messages: Message[], run: Run, generations: Generation[]): Map<Entry, ContentPart | null> | null {
    const entries = generations.flatMap(g => g.entries);
    const parts = run.messages.flatMap(i => messages[i]!.content);
    if (parts.some(p => !(BLOCK_KINDS as readonly string[]).includes(p.type))) return null;
    for (const inline of [undefined, ...this.inlined]) {
      const resolved = this.place(messages, parts, entries, inline);
      if (resolved) return resolved;
    }
    return null;
  }

  /** One reading of the run, kind by kind; null when its public content is not
   * exactly covered, or when a direct value is not associated with the public
   * value it authenticates: a part of another kind, or one that is not the
   * block it was supplied beside (ARCH §6.4 step 4). A companion is addressed
   * by its authenticated descriptor only. */
  private place(messages: Message[], parts: ContentPart[], entries: Entry[], inline?: InlinedReasoning): Map<Entry, ContentPart | null> | null {
    const presented = inline ? resolvePresented(parts, entries, inline) : undefined;
    if (presented === null) return null;
    const out = new Map<Entry, ContentPart | null>();
    for (const kind of BLOCK_KINDS) {
      const kindParts = parts.filter(p => p.type === kind);
      const kindEntries = entries.filter(e => e.descriptor.kind === kind);
      const resolved = presented && STRING_KINDS.includes(kind) ? kindEntries.map(e => presented.get(e)!)
        : STRING_KINDS.includes(kind) ? resolveStrings(kind, kindParts, kindEntries) : resolveDiscrete(kindParts, kindEntries);
      if (!resolved) return null;
      const spans = partSpans(kind, kindParts);
      for (const [i, e] of kindEntries.entries()) {
        const direct = e.direct && e.block ? messages[e.direct.message]?.content[e.direct.part] : undefined;
        const span = direct && spans.get(direct);
        if (e.direct && e.block && !(span && associated(span, resolved[i]!.span))) return null;
        out.set(e, resolved[i]!.part);
      }
    }
    return out;
  }

  /** v1 text fills only a run that has no readable reasoning (never a second copy). */
  private applyLegacy(out: Message[], run: Run, report: RestoreReport): void {
    if (run.legacy.length === 0) return;
    const hasReasoning = run.messages.some(i => out[i]!.content.some(p => p.type === "reasoning" && p.text !== ""));
    if (hasReasoning) return;
    const index = run.messages[0]!;
    const reasoning: ContentPart[] = run.legacy.map(text => ({ type: "reasoning", text }));
    out[index] = { ...out[index]!, content: [...reasoning, ...out[index]!.content] };
    report.legacyTexts += run.legacy.length;
  }
}

/** The envelope bound to one keyring: generation sealers and the restore. */
export interface ReplayEnvelope {
  createSealer: CreateSealer;
  restoreProvenance: RestoreProvenance;
  /** Same as restoreProvenance, plus content-free counters for progress events. */
  restoreWithReport(messages: Message[], refs: CarrierRef[], binding: EnvelopeBinding | null): RestoreResult;
}

/** `inlined`: the deterministic spellings in which a lossy client presentation
 * may have inlined authenticated readable reasoning into answer text; supplied
 * by the composition, since the envelope never imports a presentation. */
export function createReplayEnvelope(keyring: ReplayKeyring, inlined: readonly InlinedReasoning[] = []): ReplayEnvelope {
  const cipher = new EnvelopeCipher(keyring);
  const restorer = new ProvenanceRestorer(cipher, inlined);
  const restoreWithReport = (messages: Message[], refs: CarrierRef[], binding: EnvelopeBinding | null) =>
    restorer.restore(messages, refs, binding);
  return {
    createSealer: sealerFactory(cipher),
    restoreProvenance: (messages, refs, binding) => restoreWithReport(messages, refs, binding).messages,
    restoreWithReport,
  };
}