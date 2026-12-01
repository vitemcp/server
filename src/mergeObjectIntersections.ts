import type { JsonSchema } from "xsschema";

type Schema = Record<string, unknown>;

/** Keywords whose value is one subschema. */
const SUBSCHEMA = new Set([
  "additionalItems",
  "additionalProperties",
  "contains",
  "else",
  "if",
  "not",
  "propertyNames",
  "then",
  "unevaluatedItems",
  "unevaluatedProperties",
]);

/** Keywords whose value is a list of subschemas. */
const SUBSCHEMA_LIST = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);

/** Keywords whose value maps names to subschemas. */
const SUBSCHEMA_MAP = new Set([
  "$defs",
  "definitions",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

/** What an operand may say and still be merged: an object's shape, and labels. */
const OPERAND_KEYWORDS = new Set([
  "additionalProperties",
  "description",
  "properties",
  "required",
  "title",
  "type",
]);

/** What may sit beside an `allOf` that is merged, and stays there. */
const HOST_KEYWORDS = new Set([
  "$defs",
  "$id",
  "$schema",
  "allOf",
  "definitions",
  "description",
  "title",
  "type",
]);

/**
 * An output schema with each intersection of objects that closes one of them
 * merged into a single object.
 *
 * Zod describes `a.and(b)` as an `allOf` of the two and, in output mode,
 * closes each `z.object()` to the keys it declares, since parsing strips the
 * rest. Under `allOf` every operand has to accept the whole result, and each
 * refuses the keys the others declare, so the schema matched no result at
 * all: the client refused every one, though Zod had just produced it. Zod
 * merges them itself from 4.5 on.
 *
 * The merged object declares every operand's properties, requires what any of
 * them required, and is closed only if all of them were: a key one operand
 * leaves open can reach the result. A property declared twice, differently,
 * must match both declarations, so it becomes an `allOf` of them, merged the
 * same way.
 *
 * Anything else is left as it was: an operand behind a `$ref`, one with a rest
 * schema or composition of its own, or an `allOf` with no closed operand,
 * which every result can already satisfy. Only subschemas are walked; `const`,
 * `default`, `enum` and `examples` hold data, which may look like a schema.
 * Returns `schema` itself when nothing was merged.
 */
export const mergeObjectIntersections = (schema: JsonSchema): JsonSchema =>
  walk(schema) as JsonSchema;

const walk = (schema: unknown): unknown => {
  if (!isSchema(schema)) {
    return schema;
  }

  const entries = Object.entries(schema);
  const walked = entries.map(([keyword, value]): [string, unknown] => [
    keyword,
    walkKeyword(keyword, value),
  ]);
  const node = walked.some(([, value], index) => value !== entries[index][1])
    ? (Object.fromEntries(walked) as Schema)
    : schema;

  return mergeAllOf(node) ?? node;
};

const walkKeyword = (keyword: string, value: unknown): unknown => {
  // `items` is one subschema, or a list of them before draft 2020-12.
  if (keyword === "items") {
    return Array.isArray(value) ? walkList(value) : walk(value);
  }

  if (SUBSCHEMA.has(keyword)) {
    return walk(value);
  }

  if (SUBSCHEMA_LIST.has(keyword)) {
    return Array.isArray(value) ? walkList(value) : value;
  }

  if (SUBSCHEMA_MAP.has(keyword) && isSchema(value)) {
    const entries = Object.entries(value);
    const walked = entries.map(([name, subschema]): [string, unknown] => [
      name,
      walk(subschema),
    ]);

    return walked.some(
      ([, subschema], index) => subschema !== entries[index][1],
    )
      ? Object.fromEntries(walked)
      : value;
  }

  return value;
};

const walkList = (list: unknown[]): unknown[] => {
  const walked = list.map(walk);

  return walked.some((item, index) => item !== list[index]) ? walked : list;
};

/** `node` with its `allOf` merged into one object, if it should be. */
const mergeAllOf = (node: Schema): Schema | undefined => {
  const operands = node.allOf;

  if (
    !Array.isArray(operands) ||
    operands.length === 0 ||
    Object.keys(node).some((keyword) => !HOST_KEYWORDS.has(keyword)) ||
    (node.type !== undefined && node.type !== "object") ||
    !operands.every(isObjectOperand)
  ) {
    return undefined;
  }

  const closures = operands.map(closureOf);

  if (closures.includes(undefined) || !closures.includes("closed")) {
    return undefined;
  }

  const declared = new Map<string, unknown[]>();
  const required = new Set<string>();

  for (const operand of operands) {
    for (const [name, subschema] of Object.entries(operand.properties ?? {})) {
      declared.set(name, [...(declared.get(name) ?? []), subschema]);
    }

    for (const name of operand.required ?? []) {
      required.add(name);
    }
  }

  const properties = [...declared].map(
    ([name, declarations]): [string, unknown] => {
      const distinct = [
        ...new Map(
          declarations.map((declaration) => [
            JSON.stringify(declaration),
            declaration,
          ]),
        ).values(),
      ];

      if (distinct.length === 1) {
        return [name, distinct[0]];
      }

      const intersection = { allOf: distinct };

      return [name, mergeAllOf(intersection) ?? intersection];
    },
  );

  return {
    ...Object.fromEntries(
      Object.entries(node).filter(([keyword]) => keyword !== "allOf"),
    ),
    ...(closures.every((closure) => closure === "closed") && {
      additionalProperties: false,
    }),
    properties: Object.fromEntries(properties),
    ...(required.size > 0 && { required: [...required] }),
    type: "object",
  };
};

type ObjectOperand = {
  properties?: Schema;
  required?: string[];
} & Schema;

const isObjectOperand = (operand: unknown): operand is ObjectOperand =>
  isSchema(operand) &&
  operand.type === "object" &&
  Object.keys(operand).every((keyword) => OPERAND_KEYWORDS.has(keyword)) &&
  (operand.properties === undefined || isSchema(operand.properties)) &&
  (operand.required === undefined ||
    (Array.isArray(operand.required) &&
      operand.required.every((name) => typeof name === "string")));

/**
 * Whether an operand refuses undeclared keys or allows any. `undefined` for a
 * rest schema, which constrains them in a way a merge would have to keep.
 */
const closureOf = (operand: ObjectOperand): "closed" | "open" | undefined => {
  const rest = operand.additionalProperties;

  if (rest === false) {
    return "closed";
  }

  if (
    rest === undefined ||
    rest === true ||
    (isSchema(rest) && Object.keys(rest).length === 0)
  ) {
    return "open";
  }

  return undefined;
};

const isSchema = (value: unknown): value is Schema =>
  typeof value === "object" && value !== null && !Array.isArray(value);
