import type { JsonSchema } from "xsschema";

/**
 * Keywords whose value is a subschema, or a list of them. Not those whose value
 * is data the schema describes — `const`, `default`, `enum`, `examples` — which
 * may hold a key called `id` of its own.
 */
const SUBSCHEMA_KEYWORDS = [
  "additionalItems",
  "additionalProperties",
  "allOf",
  "anyOf",
  "contains",
  "contentSchema",
  "else",
  "if",
  "items",
  "not",
  "oneOf",
  "prefixItems",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
];

/** Keywords whose value maps names to subschemas. */
const SUBSCHEMA_MAP_KEYWORDS = [
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
];

/**
 * A Zod schema's JSON Schema without the `id` that Zod before 4.4 copies in
 * from `.meta({ id })`, beside the definition the id names. No draft since 4
 * has that keyword — it is `$id` now — and the SDK client's Ajv refuses to
 * compile a schema that has one, so a client could call no tool whose output
 * schema did. The definition keeps the name it is filed under, which is what
 * its `$ref`s point at, and a property called `id`, a key rather than a
 * keyword, stays.
 *
 * `json` itself when it has no such `id`, so that a schema without one is still
 * advertised as its library wrote it.
 */
export const withoutRegistryIds = (json: JsonSchema): JsonSchema => {
  const copy = structuredClone(json);

  return dropIds(copy) ? copy : json;
};

/** Deletes the `id` of `schema` and of its subschemas; whether it found one. */
const dropIds = (schema: unknown): boolean => {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return false;
  }

  const node = schema as Record<string, unknown>;
  let dropped = Object.hasOwn(node, "id");

  delete node.id;

  for (const keyword of SUBSCHEMA_KEYWORDS) {
    const value = node[keyword];

    for (const subschema of Array.isArray(value) ? value : [value]) {
      dropped = dropIds(subschema) || dropped;
    }
  }

  for (const keyword of SUBSCHEMA_MAP_KEYWORDS) {
    const value = node[keyword];

    if (typeof value === "object" && value !== null) {
      for (const subschema of Object.values(value)) {
        dropped = dropIds(subschema) || dropped;
      }
    }
  }

  return dropped;
};
