/**
 * multipart/form-data framing: the boundary is taken only from a real, single
 * `boundary` parameter, and a form whose field names cannot be read reliably
 * is unusable for routing.
 *
 * Black-box regression suite. The proxy reads the text `model` field to pick a
 * service and rewrites it for the upstream. If the proxy and the upstream
 * disagree about where parts begin (a look-alike `xboundary=` parameter, a
 * `boundary=` inside another quoted value, two boundaries, RFC 2231 forms) or
 * about what a part is called (`name*=`), a client can route as one model and
 * have the upstream serve another.
 *
 * Pure functions over in-memory buffers; no I/O.
 */
import { describe, expect, it } from "vitest";
import * as multipart from "../src/core/upstream/multipart";

const { multipartBoundary, readMultipartField, rewriteMultipartField } = multipart;

/** Every literal the suite relies on, named once. */
const M = {
  mediaType: "multipart/form-data",
  /** RFC 2046: a boundary is 1..70 characters. */
  maxBoundaryLength: 70,
  boundaryFill: "b",
  simple: "abc",
  withSpace: "abc def",
  typical: "----hydrogenStrictFrame7",
  /** The look-alike / decoy boundary and the real one. */
  decoy: "AAA",
  real: "BBB",
  charsetParam: "charset=utf-8",
  field: "model",
  value: { real: "real", evil: "evil", mapped: "mapped", extended: "extended" },
  fileField: "file",
  fileName: "audio.wav",
  fileType: "application/octet-stream",
  /** RFC 2231 extended parameter spelling of the routed field name. */
  extendedName: "name*=UTF-8''model",
  controlChar: "\u0001",
  crlf: "\r\n",
} as const;

const contentType = (...params: string[]): string => [M.mediaType, ...params].join("; ");
const boundaryOfLength = (length: number): string => M.boundaryFill.repeat(length);

/** One part with the given Content-Disposition parameters and raw content. */
const part = (boundary: string, disposition: string, content: string | Buffer, extraHeaders: string[] = []): Buffer =>
  Buffer.concat([
    Buffer.from([`--${boundary}`, `Content-Disposition: form-data; ${disposition}`, ...extraHeaders, "", ""].join(M.crlf)),
    Buffer.isBuffer(content) ? content : Buffer.from(content),
    Buffer.from(M.crlf),
  ]);
const textPart = (boundary: string, name: string, value: string): Buffer => part(boundary, `name="${name}"`, value);
const filePart = (boundary: string, bytes: Buffer): Buffer =>
  part(boundary, `name="${M.fileField}"; filename="${M.fileName}"`, bytes, [`Content-Type: ${M.fileType}`]);
const form = (boundary: string, ...parts: Buffer[]): Buffer =>
  Buffer.concat([...parts, Buffer.from(`--${boundary}--${M.crlf}`)]);

/** The new helper, looked up at call time so the suite loads before it lands. */
function multipartContentType(boundary: string): string {
  const render = (multipart as unknown as { multipartContentType?: (b: string) => string }).multipartContentType;
  if (typeof render !== "function") throw new Error("multipartContentType is not exported from core/upstream/multipart");
  return render(boundary);
}

// Technique: Equivalence Partitioning -- valid headers: bare token / quoted
// string / with unrelated parameters before and after / any parameter-name case.
describe("multipartBoundary accepts a single well-formed boundary parameter", () => {
  it.each([
    ["bare token", contentType(`boundary=${M.simple}`), M.simple],
    ["quoted value with a space", contentType(`boundary="${M.withSpace}"`), M.withSpace],
    ["quoted token", contentType(`boundary="${M.typical}"`), M.typical],
    ["unrelated parameter before", contentType(M.charsetParam, `boundary=${M.simple}`), M.simple],
    ["unrelated parameter after", contentType(`boundary=${M.simple}`, M.charsetParam), M.simple],
    ["unrelated parameters on both sides", contentType(M.charsetParam, `boundary="${M.withSpace}"`, "x=y"), M.withSpace],
    ["upper-case parameter name", contentType(`BOUNDARY=${M.simple}`), M.simple],
    ["mixed-case parameter name", contentType(`Boundary=${M.simple}`), M.simple],
    ["no space after the separator", `${M.mediaType};boundary=${M.simple}`, M.simple],
  ])("%s", (_label, header, expected) => {
    expect(multipartBoundary(header)).toBe(expected);
  });
});

// Technique: Decision Table.
//   real boundary param | look-alike / decoy                     | expected
//   BBB                 | xboundary=AAA before it                | BBB
//   BBB                 | xboundary=AAA after it                 | BBB
//   BBB                 | boundary=AAA inside a quoted x value   | BBB
//   none                | xboundary=AAA only                     | null
//   none                | boundary=AAA inside a quoted value only| null
//   AAA and BBB         | (two real parameters)                  | null
//   BBB twice           | (duplicate, same value)                | null
describe("multipartBoundary is not fooled by look-alike or embedded parameters", () => {
  it("a parameter merely ending in 'boundary' does not win over the real one", () => {
    expect(multipartBoundary(contentType(`xboundary=${M.decoy}`, `boundary=${M.real}`))).toBe(M.real);
  });

  it("the look-alike placed after the real parameter changes nothing", () => {
    expect(multipartBoundary(contentType(`boundary=${M.real}`, `xboundary=${M.decoy}`))).toBe(M.real);
  });

  it("a boundary= inside another parameter's quoted value is not a parameter", () => {
    expect(multipartBoundary(contentType(`x="; boundary=${M.decoy}"`, `boundary=${M.real}`))).toBe(M.real);
  });

  it("only a look-alike parameter present: no boundary", () => {
    expect(multipartBoundary(contentType(`xboundary=${M.decoy}`))).toBeNull();
  });

  it("only a boundary= inside a quoted value present: no boundary", () => {
    expect(multipartBoundary(contentType(`x="; boundary=${M.decoy}"`))).toBeNull();
  });

  it("two boundary parameters with different values are rejected", () => {
    expect(multipartBoundary(contentType(`boundary=${M.decoy}`, `boundary=${M.real}`))).toBeNull();
  });

  it("two boundary parameters are rejected even when they agree", () => {
    expect(multipartBoundary(contentType(`boundary=${M.real}`, `boundary=${M.real}`))).toBeNull();
  });

  it("two boundary parameters differing only in name case are rejected", () => {
    expect(multipartBoundary(contentType(`boundary=${M.decoy}`, `BOUNDARY=${M.real}`))).toBeNull();
  });
});

// Technique: Equivalence Partitioning -- invalid partitions: RFC 2231 forms,
// missing, empty, undefined, characters outside RFC 2046 bchars.
describe("multipartBoundary rejects unusable headers", () => {
  it.each([
    ["RFC 2231 extended form alone", contentType(`boundary*=UTF-8''${M.decoy}`)],
    ["RFC 2231 continuation alone", contentType(`boundary*0=${M.decoy}`)],
    ["RFC 2231 extended form beside a plain boundary", contentType(`boundary=${M.real}`, `boundary*=UTF-8''${M.decoy}`)],
    ["RFC 2231 continuation beside a plain boundary", contentType(`boundary*0=${M.decoy}`, `boundary=${M.real}`)],
    ["RFC 2231 extended continuation beside a plain boundary", contentType(`boundary=${M.real}`, `boundary*0*=UTF-8''${M.decoy}`)],
    ["no parameters at all", M.mediaType],
    ["only unrelated parameters", contentType(M.charsetParam)],
    ["empty bare value", contentType("boundary=")],
    ["empty quoted value", contentType('boundary=""')],
    ["empty header", ""],
    ["a control character in the value", contentType(`boundary="ab${M.controlChar}cd"`)],
    ["an escaped double quote inside the quoted value", contentType('boundary="ab\\"cd"')],
    ["a bare double quote inside an unquoted value", contentType('boundary=ab"cd')],
    ["a line break in the value", contentType(`boundary="ab${M.crlf}cd"`)],
  ])("%s -> null", (_label, header) => {
    expect(multipartBoundary(header)).toBeNull();
  });

  it("undefined -> null", () => {
    expect(multipartBoundary(undefined)).toBeNull();
  });
});

// Technique: Boundary Value Analysis on the RFC 2046 length limit (1..70).
describe("multipartBoundary length limit", () => {
  it.each([
    ["minimum length 1", 1],
    ["one below the maximum", M.maxBoundaryLength - 1],
    ["exactly the maximum", M.maxBoundaryLength],
  ])("%s is accepted (bare and quoted)", (_label, length) => {
    const boundary = boundaryOfLength(length);
    expect(multipartBoundary(contentType(`boundary=${boundary}`))).toBe(boundary);
    expect(multipartBoundary(contentType(`boundary="${boundary}"`))).toBe(boundary);
  });

  it.each([
    ["one above the maximum", M.maxBoundaryLength + 1],
    ["far above the maximum", M.maxBoundaryLength * 2],
  ])("%s is rejected (bare and quoted)", (_label, length) => {
    const boundary = boundaryOfLength(length);
    expect(multipartBoundary(contentType(`boundary=${boundary}`))).toBeNull();
    expect(multipartBoundary(contentType(`boundary="${boundary}"`))).toBeNull();
  });
});

// Technique: Error Guessing -- the request-smuggling body: the header carries a
// look-alike parameter, and one part's content embeds a complete form framed
// with the look-alike's value that names a different model.
describe("field surgery follows the real boundary when a decoy framing is embedded", () => {
  const header = contentType(`xboundary=${M.decoy}`, `boundary=${M.real}`);
  const embedded = form(M.decoy, textPart(M.decoy, M.field, M.value.evil));
  const carrier = filePart(M.real, embedded);
  const body = (model: string) => form(M.real, carrier, textPart(M.real, M.field, model));

  it("reads the model from the real framing, not the embedded one", () => {
    expect(readMultipartField(body(M.value.real), header, M.field)).toBe(M.value.real);
  });

  it("rewrites only the real model part and leaves the embedded form byte for byte", () => {
    const rewritten = rewriteMultipartField(body(M.value.real), header, M.field, M.value.mapped);
    expect(rewritten).toEqual(body(M.value.mapped));
    expect(rewritten!.includes(embedded)).toBe(true);
  });

  it("the quoted-value decoy header frames the same body the same way", () => {
    const quotedDecoy = contentType(`x="; boundary=${M.decoy}"`, `boundary=${M.real}`);
    expect(readMultipartField(body(M.value.real), quotedDecoy, M.field)).toBe(M.value.real);
    expect(rewriteMultipartField(body(M.value.real), quotedDecoy, M.field, M.value.mapped)).toEqual(body(M.value.mapped));
  });

  it("an ambiguous header (two boundaries) makes the body unreadable rather than guessed", () => {
    const ambiguous = contentType(`boundary=${M.decoy}`, `boundary=${M.real}`);
    expect(readMultipartField(body(M.value.real), ambiguous, M.field)).toBeNull();
    expect(rewriteMultipartField(body(M.value.real), ambiguous, M.field, M.value.mapped)).toBeNull();
  });
});

// Technique: Decision Table.
//   plain name="model" part | part with name* | read "model" | rewrite "model"
//   no                      | no              | null         | null
//   yes                     | no              | value        | rewritten (control)
//   no                      | yes             | null         | null
//   yes                     | yes (model)     | null         | null
//   yes                     | yes (other)     | null         | null
describe("a part named through RFC 2231 name* makes the form unusable for routing", () => {
  const header = contentType(`boundary=${M.typical}`);
  const plainModel = textPart(M.typical, M.field, M.value.real);
  const otherField = textPart(M.typical, "prompt", "hello");
  const extendedModel = part(M.typical, M.extendedName, M.value.extended);
  const extendedOther = part(M.typical, "name*=UTF-8''prompt", "hello");
  const extendedBesidePlainName = part(M.typical, `name="${M.fileField}"; ${M.extendedName}`, M.value.extended);
  const body = (...parts: Buffer[]) => form(M.typical, ...parts);

  it("no model part at all: read and rewrite both return null", () => {
    expect(readMultipartField(body(otherField), header, M.field)).toBeNull();
    expect(rewriteMultipartField(body(otherField), header, M.field, M.value.mapped)).toBeNull();
  });

  it("control: a plain model part alone is read and rewritten", () => {
    expect(readMultipartField(body(otherField, plainModel), header, M.field)).toBe(M.value.real);
    expect(rewriteMultipartField(body(otherField, plainModel), header, M.field, M.value.mapped))
      .toEqual(body(otherField, textPart(M.typical, M.field, M.value.mapped)));
  });

  it("only an extended-name model part: read and rewrite both return null", () => {
    expect(readMultipartField(body(extendedModel), header, M.field)).toBeNull();
    expect(rewriteMultipartField(body(extendedModel), header, M.field, M.value.mapped)).toBeNull();
  });

  it.each([
    ["after the plain model part", [plainModel, extendedModel]],
    ["before the plain model part", [extendedModel, plainModel]],
  ])("an extended-name model part %s: read and rewrite both return null", (_label, parts) => {
    expect(readMultipartField(body(...parts), header, M.field)).toBeNull();
    expect(rewriteMultipartField(body(...parts), header, M.field, M.value.mapped)).toBeNull();
  });

  it("an extended name on an unrelated part still disables routing", () => {
    expect(readMultipartField(body(plainModel, extendedOther), header, M.field)).toBeNull();
    expect(rewriteMultipartField(body(plainModel, extendedOther), header, M.field, M.value.mapped)).toBeNull();
  });

  it("a part carrying both a plain name and name* still disables routing", () => {
    expect(readMultipartField(body(plainModel, extendedBesidePlainName), header, M.field)).toBeNull();
    expect(rewriteMultipartField(body(plainModel, extendedBesidePlainName), header, M.field, M.value.mapped)).toBeNull();
  });

  // Error guessing: `name*` as part of another parameter's name or inside a
  // quoted value is not the extended name parameter.
  it("control: filename*= on a file part does not disable routing of the plain model part", () => {
    const upload = part(M.typical, `name="${M.fileField}"; filename*=UTF-8''${M.fileName}`, Buffer.from([0xff, 0x00]), [`Content-Type: ${M.fileType}`]);
    expect(readMultipartField(body(upload, plainModel), header, M.field)).toBe(M.value.real);
    expect(rewriteMultipartField(body(upload, plainModel), header, M.field, M.value.mapped))
      .toEqual(body(upload, textPart(M.typical, M.field, M.value.mapped)));
  });
});

// Technique: Equivalence Partitioning (token / needs-quoting) with Boundary
// Value Analysis on length (1, 70) -- the rendered header must round-trip.
describe("multipartContentType renders a header multipartBoundary reads back", () => {
  const representative = [
    ["a simple token", M.simple],
    ["a typical generated boundary", M.typical],
    ["a boundary containing a space", M.withSpace],
    ["a boundary of length 1", boundaryOfLength(1)],
    ["a boundary of the maximum length", boundaryOfLength(M.maxBoundaryLength)],
    ["a boundary with RFC 2046 punctuation", "a'(b)+_,-./:=?c"],
  ] as const;

  it.each(representative)("%s round-trips", (_label, boundary) => {
    expect(multipartBoundary(multipartContentType(boundary))).toBe(boundary);
  });

  it.each(representative)("%s is rendered with exactly one boundary parameter on a multipart/form-data type", (_label, boundary) => {
    const header = multipartContentType(boundary);
    // No representative value contains the word itself, so this counts parameters.
    expect(header.toLowerCase().split("boundary").length - 1).toBe(1);
    expect(header.toLowerCase().startsWith(M.mediaType)).toBe(true);
  });

  it("frames a body the surgery functions can read", () => {
    const header = multipartContentType(M.withSpace);
    const source = form(M.withSpace, textPart(M.withSpace, M.field, M.value.real));
    expect(readMultipartField(source, header, M.field)).toBe(M.value.real);
  });
});
