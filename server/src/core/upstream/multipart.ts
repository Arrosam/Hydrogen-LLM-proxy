/**
 * Minimal multipart/form-data surgery for transcription and image-edit passthroughs.
 *
 * The proxy forwards the client's multipart body VERBATIM (same boundary, file
 * parts untouched) and only needs to (a) read the text `model` field to route
 * to a service, (b) replace that field's value with the mapped upstream model
 * name, and (c) set the step's override parameters as text fields. Full
 * parsing/re-framing would buffer and re-encode file parts for no benefit.
 */

const FORM_DATA = "multipart/form-data";
const BOUNDARY_PARAM = "boundary";
/** RFC 2046 boundary: 1-70 "bchars", not ending in a space. */
const VALID_BOUNDARY = /^[0-9A-Za-z'()+_,\-./:=? ]{0,69}[0-9A-Za-z'()+_,\-./:=?]$/;
/** One `; key=value` parameter, value bare or quoted. Shared by the Content-Type
 * and Content-Disposition readers so both tokenize parameters the same way. */
const headerParams = (): RegExp => /(?:^|;)[ \t]*([^=;\s]+)[ \t]*=[ \t]*(?:"((?:\\.|[^"\\])*)"|([^;\r\n]*))/g;
const paramValue = (m: RegExpMatchArray): string => (m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3].trim());

/**
 * The form's boundary, or null unless the header names exactly one.
 *
 * Parameters are tokenized, never searched for: a substring match would take
 * `xboundary=A` (or a `boundary=` inside another quoted value) for the real
 * one, and this proxy would then authorize and rewrite a different form from
 * the one the upstream parses. Duplicates and RFC 2231 `boundary*` forms are
 * refused for the same reason -- parsers disagree on which one wins.
 */
export function multipartBoundary(contentType: string | undefined): string | null {
  if (!contentType) return null;
  const typeEnd = contentType.indexOf(";");
  if (typeEnd === -1 || contentType.slice(0, typeEnd).trim().toLowerCase() !== FORM_DATA) return null;
  const found = [...contentType.slice(typeEnd).matchAll(headerParams())].filter((m) => m[1].toLowerCase().startsWith(BOUNDARY_PARAM));
  if (found.length !== 1 || found[0][1].toLowerCase() !== BOUNDARY_PARAM) return null;
  const boundary = paramValue(found[0]);
  return VALID_BOUNDARY.test(boundary) ? boundary : null;
}

/**
 * The Content-Type to send upstream for a form framed with `boundary`. The
 * client's own header is never forwarded: the upstream must be handed the one
 * boundary this proxy parsed with, not a header it might read differently.
 */
export function multipartContentType(boundary: string): string {
  return `${FORM_DATA}; ${BOUNDARY_PARAM}="${boundary}"`;
}

/** A configured value as a multipart text field: scalars go in plain,
 * structured values as JSON, matching the media passthrough representation. */
export function formFieldValue(v: unknown): string {
  if (typeof v === "string") return v;
  return typeof v === "object" ? JSON.stringify(v) : String(v);
}

interface Part {
  /** Offset of the part's content (just past the blank line). */
  contentStart: number;
  /** Offset one past the content's last byte (before the next delimiter's CRLF). */
  contentEnd: number;
  /** The part's header block, decoded as UTF-8. */
  headers: string;
}

interface Delimiter {
  start: number;
  /** Offset just past the delimiter line, including its CRLF. */
  end: number;
  closing: boolean;
}

/** A boundary is a whole delimiter line, never a substring of binary content.
 * Allow MIME transport padding, but not lookalikes such as --boundary--pixels. */
function findDelimiter(body: Buffer, marker: Buffer, from = 0): Delimiter | null {
  let pos = body.indexOf(marker, from);
  while (pos !== -1) {
    if (pos === 0 || (body[pos - 2] === 13 && body[pos - 1] === 10)) {
      let end = pos + marker.length;
      const closing = body[end] === 45 && body[end + 1] === 45;
      if (closing) end += 2;
      while (body[end] === 32 || body[end] === 9) end++;
      if (body[end] === 13 && body[end + 1] === 10) return { start: pos, end: end + 2, closing };
      if (closing && end === body.length) return { start: pos, end, closing };
    }
    pos = body.indexOf(marker, pos + marker.length);
  }
  return null;
}

function scanMultipart(body: Buffer, boundary: string): { parts: Part[]; closingStart: number } | null {
  const marker = Buffer.from(`--${boundary}`);
  const parts: Part[] = [];
  let current = findDelimiter(body, marker);
  if (!current) return null;
  while (!current.closing) {
    const next = findDelimiter(body, marker, current.end);
    const headerEnd = body.indexOf("\r\n\r\n", current.end);
    if (!next || headerEnd === -1 || headerEnd + 4 > next.start - 2) return null;
    const headers = body.subarray(current.end, headerEnd).toString("utf8");
    // An RFC 2231 `name*` is a field name this scan would not see but an
    // upstream may decode -- a second, unrewritten "model". Refuse the form.
    if (dispositionParams(headers).some(([key]) => key === EXTENDED_NAME_PARAM)) return null;
    parts.push({
      contentStart: headerEnd + 4,
      contentEnd: next.start - 2, // exclude the delimiter's leading CRLF
      headers,
    });
    current = next;
  }
  return { parts, closingStart: current.start };
}

const EXTENDED_NAME_PARAM = "name*";

/** A form-data part's Content-Disposition parameters, lower-cased keys in order;
 * empty for any other part. Every parameter is tokenized so a semicolon inside
 * another quoted value cannot masquerade as a name. */
function dispositionParams(headers: string): Array<[key: string, value: string]> {
  const disposition = /(?:^|\r\n)content-disposition:[ \t]*([^\r\n]*)/i.exec(headers)?.[1];
  if (!disposition || !/^form-data(?:[ \t]*;|[ \t]*$)/i.test(disposition)) return [];
  return [...disposition.matchAll(headerParams())].map((m) => [m[1].toLowerCase(), paramValue(m)]);
}

/** Field names are literal, not regular expressions. */
function isTextField(headers: string, name: string): boolean {
  const params = dispositionParams(headers);
  if (params.some(([key]) => key === "filename" || key === "filename*")) return false;
  return params.filter(([key]) => key === "name").at(-1)?.[1] === name;
}

/** Read a text field's value from a multipart body, or null when absent. */
export function readMultipartField(body: Buffer, contentType: string | undefined, field: string): string | null {
  const boundary = multipartBoundary(contentType);
  if (!boundary) return null;
  const scanned = scanMultipart(body, boundary);
  if (!scanned) return null;
  for (const p of scanned.parts) {
    if (isTextField(p.headers, field)) return body.subarray(p.contentStart, p.contentEnd).toString("utf8").trim();
  }
  return null;
}

/** Replace every matching text field, leaving file parts untouched; null if absent. */
export function rewriteMultipartField(
  body: Buffer,
  contentType: string | undefined,
  field: string,
  value: string,
): Buffer | null {
  const boundary = multipartBoundary(contentType);
  if (!boundary) return null;
  const scanned = scanMultipart(body, boundary);
  if (!scanned) return null;
  const chunks: Buffer[] = [];
  const replacement = Buffer.from(value, "utf8");
  let cursor = 0;
  for (const p of scanned.parts) {
    if (!isTextField(p.headers, field)) continue;
    chunks.push(body.subarray(cursor, p.contentStart), replacement);
    cursor = p.contentEnd;
  }
  if (!chunks.length) return null;
  chunks.push(body.subarray(cursor));
  return Buffer.concat(chunks);
}

/**
 * Set a text field's value, appending a new part when the field is absent.
 * Returns null when the body has no usable framing. Locate the closing
 * delimiter via the same line-aware scan so files and epilogues stay untouched.
 */
export function upsertMultipartField(
  body: Buffer,
  contentType: string | undefined,
  field: string,
  value: string,
): Buffer | null {
  const replaced = rewriteMultipartField(body, contentType, field, value);
  if (replaced) return replaced;
  const boundary = multipartBoundary(contentType);
  if (!boundary) return null;
  const scanned = scanMultipart(body, boundary);
  if (!scanned) return null;
  const at = scanned.closingStart;
  const part = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`, "utf8");
  return Buffer.concat([body.subarray(0, at), part, body.subarray(at)]);
}
