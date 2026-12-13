/**
 * T1 — structure tests (ARCH §1.1 dependency rules, §10.2 attribution, R13).
 * Static reads of the source tree only; no module is executed.
 *
 * Techniques: decision table over (layer, import target, type-only?) per rule.
 */
import { readdirSync, readFileSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
import { describe, expect } from "vitest";
import { cardIt } from "./fixtures/rewrite/pending";
import { MARKERS } from "./fixtures/rewrite/constants";

const SRC = resolve(__dirname, "..", "src");
const REPO = resolve(SRC, "..", "..");
const NOTICES = join(REPO, "THIRD_PARTY_NOTICES.md");
const ADAPTED = "Adapted from";
/** Required phrases of the adapted-file header (ARCH §10.2). */
const HEADER_PHRASES = Object.freeze(["MIT", "Copyright (c)", "Modified for Hydrogen", "See THIRD_PARTY_NOTICES.md"]);
const CODECS = Object.freeze(["core/format/anthropic.ts", "core/format/completion.ts", "core/format/responses.ts", "core/format/google/"]);

interface Import { from: string; target: string; typeOnly: boolean }

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : path.endsWith(".ts") ? [path] : [];
  });
}

const FILES = walk(SRC).map(path => relative(SRC, path));
const source = (file: string) => readFileSync(join(SRC, file), "utf8");

/** Static imports and re-exports of a file, resolved to src-relative paths (or bare module names). */
function importsOf(file: string): Import[] {
  const text = source(file);
  const out: Import[] = [];
  const pattern = /(?:^|\n)\s*(import|export)\s+(type\s+)?([^;]*?)\s*from\s*["']([^"']+)["']/g;
  for (const m of text.matchAll(pattern)) {
    const spec = m[4]!;
    const names = m[3] ?? "";
    const inlineTypes = /^\{[^}]*\}$/.test(names.trim()) && names.replace(/[{}\s]/g, "").split(",").filter(Boolean).every(n => n.startsWith("type"));
    const target = spec.startsWith(".") ? relative(SRC, resolve(dirname(join(SRC, file)), spec)).replace(/\.ts$/, "") : spec;
    out.push({ from: file, target, typeOnly: Boolean(m[2]) || inlineTypes });
  }
  return out;
}

const inDir = (file: string, dir: string) => file.startsWith(dir + "/");
const valueImports = (dir: string) => FILES.filter(f => inDir(f, dir)).flatMap(importsOf).filter(i => !i.typeOnly);

describe("T1 dependency rules (ARCH §1.1)", () => {
  cardIt(["C13"], "core/ir has no value import from core/format (except registry), core/context or core/envelope", () => {
    const bad = valueImports("core/ir").filter(i => /^core\/(format|context|envelope)\//.test(i.target) && i.target !== "core/format/registry");
    expect(bad).toEqual([]);
  });

  cardIt(["C3"], "core/context imports only core/ir, its own modules and node:crypto at runtime; never a codec, transport or envelope", () => {
    const bad = valueImports("core/context").filter(i =>
      !(/^core\/(ir|context)\//.test(i.target) || i.target === "node:crypto" || i.target === "crypto"));
    expect(bad).toEqual([]);
    const anyCodec = FILES.filter(f => inDir(f, "core/context")).flatMap(importsOf)
      .filter(i => /^core\/format\//.test(i.target) || /^core\/upstream\/(?!transport$)/.test(i.target));
    expect(anyCodec).toEqual([]);
  });

  cardIt(["C3"], "core/context performs no I/O (no fs, net, http, undici, process.env)", () => {
    const io = FILES.filter(f => inDir(f, "core/context")).filter(f => /from\s+["'](node:)?(fs|net|http|https|undici|child_process)["']|process\.env/.test(source(f)));
    expect(io).toEqual([]);
  });

  cardIt(["C4"], "core/envelope imports only core/ir types, security/replayKeys, the frozen markers and node built-ins", () => {
    const bad = FILES.filter(f => inDir(f, "core/envelope")).flatMap(importsOf).filter(i =>
      !(i.target.startsWith("core/envelope/") || i.target === "security/replayKeys" || i.target.startsWith("node:") || i.target === "crypto"
        || (i.typeOnly && i.target.startsWith("core/ir/"))));
    expect(bad).toEqual([]);
  });

  cardIt(["C4"], "C4 imports the frozen C0 markers, which keep their released values (R13)", () => {
    const users = FILES.filter(f => inDir(f, "core/envelope") && f !== "core/envelope/markers.ts")
      .filter(f => importsOf(f).some(i => i.target === "core/envelope/markers"));
    expect(users.length).toBeGreaterThan(0);
    const markers = source("core/envelope/markers.ts");
    for (const value of [MARKERS.MAGIC, MARKERS.ID_PREFIX, MARKERS.CHAT_DETAIL_FORMAT]) expect(markers).toContain(`"${value}"`);
  });

  cardIt(["C5", "C6"], "a codec never imports another codec, key material or the envelope implementation", () => {
    const codecFiles = FILES.filter(f => CODECS.some(c => c.endsWith("/") ? f.startsWith(c) : f === c));
    const bad = codecFiles.flatMap(importsOf).filter(i => {
      const otherCodec = CODECS.some(c => (c.endsWith("/") ? i.target.startsWith(c) : i.target === c.replace(/\.ts$/, "")) && !i.from.startsWith(c.replace(/\.ts$/, "")));
      const keys = i.target === "security/replayKeys";
      const envelopeImpl = /^core\/envelope\/(seal|records|restore|limits|legacy)$/.test(i.target);
      return otherCodec || keys || envelopeImpl;
    });
    expect(bad).toEqual([]);
  });

  cardIt(["C3", "C9"], "only execution (and core/context itself) calls project()", () => {
    const callers = FILES.filter(f => !inDir(f, "core/context") && !inDir(f, "execution"))
      .filter(f => importsOf(f).some(i => i.target === "core/context/project"));
    expect(callers).toEqual([]);
  });

  cardIt(["C9"], "execution imports project() (the projection runs per attempt)", () => {
    expect(FILES.filter(f => inDir(f, "execution")).some(f => importsOf(f).some(i => i.target === "core/context/project"))).toBe(true);
  });
});

describe("T1 attribution (ARCH §10.2)", () => {
  const notices = existsSync(NOTICES) ? readFileSync(NOTICES, "utf8") : "";
  const listed = [...notices.matchAll(/`((?:core|execution|security|transport)\/[^`]+\.ts)`/g)].map(m => m[1]!);
  const header = (file: string) => (source(file).match(/^(\s*\/\/[^\n]*\n)+/)?.[0] ?? "").replace(/\n\/\/\s*/g, " ");

  cardIt(["C3"], "THIRD_PARTY_NOTICES.md exists with MIT text and the DSH and both pi-ai copyright lines", () => {
    expect(notices).toContain("MIT");
    for (const holder of ["Copyright (c) 2026 DeepSeek", "Copyright (c) 2025 Mario Zechner", "Copyright (c) 2026 Earendil Inc."]) expect(notices).toContain(holder);
  });

  cardIt(["C3"], "every file containing 'Adapted from' is listed in the notices table", () => {
    const adapted = FILES.filter(f => source(f).includes(ADAPTED));
    expect(adapted.filter(f => !listed.includes(f))).toEqual([]);
  });

  cardIt(["C3"], "every adapted file's leading header names license, holder, modification and the notices file", () => {
    const adapted = FILES.filter(f => source(f).trimStart().startsWith("// " + ADAPTED));
    expect(adapted.length).toBeGreaterThan(0);
    for (const file of adapted) for (const phrase of HEADER_PHRASES) expect(header(file), `${file}: ${phrase}`).toContain(phrase);
  });

  // Vice versa: a listed file that exists must carry the header. Split by owning card.
  const OWNER: Readonly<Record<string, string>> = { "core/ir/producer.ts": "C1", "core/ir/stream.ts": "C2", "core/upstream/providerError.ts": "C9" };
  for (const file of [...new Set(listed)]) {
    const owner = OWNER[file] ?? (file.includes("/google") ? "C8" : file.includes("responses") ? "C7" : "C3");
    cardIt([owner], `listed file ${file} exists and starts with an 'Adapted from' header`, () => {
      expect(FILES).toContain(file);
      expect(header(file)).toContain(ADAPTED);
    });
  }
});