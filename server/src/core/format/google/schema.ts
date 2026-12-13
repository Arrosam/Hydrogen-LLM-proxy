// Adapted from @earendil-works/pi-ai@1.5.2 dist/api/google-shared.js (rewriteConstAsEnum and its
// schema keyword sets) (MIT, Copyright (c) 2025 Mario Zechner; Copyright (c) 2026 Earendil Inc.).
// Modified for Hydrogen. See THIRD_PARTY_NOTICES.md.

/** JSON-schema keyword sets the Gemini schema rewrite walks (pi-ai). */
const SCHEMA_KEYWORDS = Object.freeze({
  /** Keywords whose values map names to subschemas, so their keys are not keywords. */
  NAME_MAPS: new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]),
  /** Keywords containing a subschema or an array of subschemas, not literal data. */
  SUBSCHEMAS: new Set(["additionalProperties", "unevaluatedProperties", "propertyNames", "items", "prefixItems",
    "additionalItems", "unevaluatedItems", "contains", "allOf", "anyOf", "oneOf", "not", "if", "then", "else", "contentSchema"]),
  CONST: "const",
  ENUM: "enum",
});

/**
 * Rewrite string and number `const` values to single-value `enum`s: Gemini
 * ignores `const` in `parametersJsonSchema` but honors `enum`. Returns a copy.
 */
export function rewriteConstAsEnum(schema: unknown, isNameMap = false): unknown {
  if (Array.isArray(schema)) return schema.map(item => rewriteConstAsEnum(item));
  if (typeof schema !== "object" || schema === null) return schema;
  // fromEntries keeps names such as __proto__ as own properties.
  const result: Record<string, unknown> = Object.fromEntries(Object.entries(schema).map(([key, value]) => {
    if (isNameMap || SCHEMA_KEYWORDS.SUBSCHEMAS.has(key)) return [key, rewriteConstAsEnum(value)];
    if (SCHEMA_KEYWORDS.NAME_MAPS.has(key)) return [key, rewriteConstAsEnum(value, true)];
    return [key, value];
  }));
  if (!isNameMap && SCHEMA_KEYWORDS.CONST in result && result[SCHEMA_KEYWORDS.ENUM] === undefined) {
    const value = result[SCHEMA_KEYWORDS.CONST];
    if (typeof value === "string" || typeof value === "number") {
      delete result[SCHEMA_KEYWORDS.CONST];
      result[SCHEMA_KEYWORDS.ENUM] = [value];
    }
  }
  return result;
}
