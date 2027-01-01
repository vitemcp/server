import type { OpenApiDocument, OpenApiSchema } from "./types.js";

import {
  toUnicodePattern,
  toUnicodePatternProperties,
} from "../unicodePatterns.js";

export type SchemaNormalizer = {
  /**
   * Every definition hoisted so far, keyed by its `$defs` name. Grows as
   * schemas are normalized; `collectDefinitions` picks the subset one tool
   * actually references.
   */
  definitions: Record<string, OpenApiSchema>;
  /** Rewrites one document schema fragment into standalone JSON Schema. */
  normalize: (schema: unknown) => OpenApiSchema;
};

/**
 * Keywords whose *keys* are arbitrary names rather than keywords, so the map
 * itself is not a schema and must not be run through the keyword rewrites — a
 * property genuinely named `nullable` or `required` would otherwise be
 * mangled into the keyword of the same name and lost.
 *
 * `dependentRequired` and draft-07 `dependencies` are keyed by property names
 * too. Their lists of names come through each rewrite as they are, and a
 * schema `dependencies` holds is rewritten like any other. Read as schemas, a
 * rule on a property named `nullable` was dropped, and with it the rule the
 * body is held to, so a body that broke it was sent (fastmcp#693).
 */
const SCHEMA_MAP_KEYWORDS = new Set([
  "$defs",
  "definitions",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

/**
 * Keywords whose subschemas describe the object the schema holding them does,
 * so a `required` list in one can name a property that schema declares.
 *
 * Not `if`, whose condition would then hold of objects the document says it
 * does not, nor `not`, which would then refuse them. Nor a request's `oneOf`:
 * a branch left requiring nothing matches every object, so one another branch
 * matched would match two and be refused. A response reads `oneOf` as `anyOf`
 * (see `schemaFor`), which any one branch satisfies.
 */
const SAME_OBJECT_KEYWORDS = new Set(["allOf", "anyOf", "else", "then"]);

/**
 * Keywords holding instance data rather than sub-schemas. Descending into
 * these would rewrite a `$ref`-shaped key inside somebody's example payload.
 */
const VALUE_KEYWORDS = new Set([
  "const",
  "default",
  "enum",
  "example",
  "examples",
]);

/**
 * Builds a normalizer that turns document schemas into JSON Schema the MCP
 * client — and AJV, via `jsonSchemaAdapter` — will accept.
 *
 * Two jobs. It hoists every local `$ref` into a flat `$defs` table under a
 * name safe to write in a pointer, so a tool's input schema stands alone once
 * detached from the document. And it reconciles the places where OpenAPI is
 * not quite JSON Schema (see `normalizeKeywords`), which real documents lean
 * on constantly.
 */
export const createSchemaNormalizer = (
  document: OpenApiDocument,
): SchemaNormalizer => {
  const definitions: Record<string, OpenApiSchema> = {};
  const namesByPointer = new Map<string, string>();
  const takenNames = new Set<string>();

  /**
   * Hoists whatever `pointer` addresses into `$defs`, returning its name.
   *
   * Names are slugified rather than reused verbatim: a `components.schemas`
   * key may contain a space, a slash or a tilde, each of which has to be
   * escaped to survive a round trip through a `$ref` pointer. Renaming once,
   * here, is simpler than encoding correctly at every use.
   */
  const hoist = (pointer: string): string | undefined => {
    const existing = namesByPointer.get(pointer);

    if (existing !== undefined) {
      return existing;
    }

    const target = readPointer(document, pointer);

    if (!target || typeof target !== "object") {
      return undefined;
    }

    const segments = pointer.split("/");
    const base =
      slugify(decodeSegment(segments[segments.length - 1] ?? "")) || "schema";
    let name = base;

    for (let suffix = 2; takenNames.has(name); suffix++) {
      name = `${base}_${suffix}`;
    }

    takenNames.add(name);
    // Registered before the target is normalized, so that a schema that
    // references itself finds the name already reserved instead of recursing
    // forever.
    namesByPointer.set(pointer, name);
    definitions[name] = {};
    definitions[name] = normalize(target);

    return name;
  };

  const normalize = (value: unknown): OpenApiSchema => {
    const rewritten = rewrite(value);

    return rewritten &&
      typeof rewritten === "object" &&
      !Array.isArray(rewritten)
      ? (rewritten as OpenApiSchema)
      : {};
  };

  const rewrite = (value: unknown): unknown => {
    if (Array.isArray(value)) {
      return value.map((entry) => rewrite(entry));
    }

    if (!value || typeof value !== "object") {
      return value;
    }

    const source = value as Record<string, unknown>;
    const result: Record<string, unknown> = {};

    for (const [key, entry] of Object.entries(source)) {
      if (key === "$ref" && typeof entry === "string") {
        const name = entry.startsWith("#")
          ? hoist(toPointer(entry))
          : undefined;

        // A dangling or external ref becomes an unconstrained schema rather
        // than a compile error: one bad pointer in a large document should
        // cost that one field its validation, not the whole server.
        if (name !== undefined) {
          result.$ref = `#/$defs/${name}`;
        }

        continue;
      }

      if (VALUE_KEYWORDS.has(key)) {
        result[key] = entry;
        continue;
      }

      if (SCHEMA_MAP_KEYWORDS.has(key) && entry && typeof entry === "object") {
        const schemas = Object.fromEntries(
          Object.entries(entry as Record<string, unknown>).map(
            ([name, schema]) => [name, rewrite(schema)],
          ),
        );

        // A `patternProperties` key is a pattern as well, which AJV compiles
        // as it does a `pattern` (fastmcp#767).
        result[key] =
          key === "patternProperties"
            ? toUnicodePatternProperties(schemas)
            : schemas;
        continue;
      }

      result[key] = rewrite(entry);
    }

    return normalizeKeywords(result);
  };

  return { definitions, normalize };
};

/**
 * Returns the transitive closure of the `$defs` a schema references, or
 * `undefined` when it references none.
 *
 * Only the ones actually reached: attaching every definition in the document
 * to every tool would multiply the `tools/list` payload by the tool count for
 * no benefit, and on a large document that alone can run to megabytes.
 */
export const collectDefinitions = (
  schema: unknown,
  definitions: Record<string, OpenApiSchema>,
): Record<string, OpenApiSchema> | undefined => {
  const referenced = new Set<string>();
  const stack: unknown[] = [schema];

  while (stack.length > 0) {
    const node = stack.pop();

    if (Array.isArray(node)) {
      // One at a time rather than spread: see `hasExternalRef` in loadSpec.ts.
      for (const entry of node) {
        stack.push(entry);
      }

      continue;
    }

    if (!node || typeof node !== "object") {
      continue;
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "$ref" && typeof value === "string") {
        const name = value.startsWith("#/$defs/")
          ? value.slice("#/$defs/".length)
          : undefined;

        if (
          name !== undefined &&
          name in definitions &&
          !referenced.has(name)
        ) {
          referenced.add(name);
          stack.push(definitions[name]);
        }

        continue;
      }

      stack.push(value);
    }
  }

  if (referenced.size === 0) {
    return undefined;
  }

  return Object.fromEntries(
    [...referenced].sort().map((name) => [name, definitions[name]]),
  );
};

/**
 * `schema` as one direction of the exchange sees it: each property flagged for
 * the other direction alone taken out of the `required` list beside it, at any
 * depth. OpenAPI 3.0 has a `required` naming a `readOnly` property "take effect
 * on the response only", and one naming a `writeOnly` property "on the request
 * only"; JSON Schema, which 3.1 defers to, means the same by the two.
 * Generators reuse one schema for both directions, so a server-assigned `id`
 * left required refused every call that did not invent one, and a `password`
 * left required failed every response that, rightly, did not echo it.
 *
 * The property itself stays, so a model may still send a value it has, such as
 * the unchanged one on a PUT. Builds new nodes rather than editing `schema`:
 * the same definitions describe the other direction, where the requirement
 * stands. A property may be flagged on the definition it references instead
 * (see `isMarked`), so `definitions` are the ones `schema`'s `$ref`s name.
 *
 * A `dependentRequired` or `dependencies` rule requires a name as `required`
 * does, and so does a branch that describes the same object, where that
 * object declares the property: `enclosing` holds the schemas that do, with
 * `schema` in a subschema of theirs (see `SAME_OBJECT_KEYWORDS`).
 *
 * A response also reads each `oneOf` as `anyOf`. The branches of a
 * discriminated union usually overlap, each requiring only the discriminator,
 * so an answer meant for one matched several and failed `oneOf`: a valid
 * response came back as a tool error. A request keeps `oneOf`, which holds a
 * call to what the API accepts before anything is sent.
 */
export const schemaFor = (
  schema: unknown,
  direction: "request" | "response",
  definitions: Record<string, OpenApiSchema>,
  enclosing: readonly unknown[] = [],
): unknown => {
  if (Array.isArray(schema)) {
    return schema.map((entry) =>
      schemaFor(entry, direction, definitions, enclosing),
    );
  }

  if (!schema || typeof schema !== "object") {
    return schema;
  }

  const otherDirectionOnly = direction === "request" ? "readOnly" : "writeOnly";
  // This schema and those that describe the same object, with it in a
  // subschema of theirs (see `SAME_OBJECT_KEYWORDS`).
  const scopes = [schema, ...enclosing];
  const kept = (names: unknown[]): unknown[] =>
    names.filter(
      (name) =>
        typeof name !== "string" ||
        !scopes.some((scope) =>
          declaresMarked(scope, name, otherDirectionOnly, definitions),
        ),
    );
  const result: Record<string, unknown> = {};

  for (const [key, entry] of Object.entries(schema)) {
    if (VALUE_KEYWORDS.has(key)) {
      result[key] = entry;
    } else if (
      (key === "dependencies" || key === "dependentRequired") &&
      entry &&
      typeof entry === "object" &&
      !Array.isArray(entry)
    ) {
      // A rule that requires a name requires it as `required` does, and one
      // left requiring none is left out, as is the keyword once none is left
      // (fastmcp#834). A schema `dependencies` holds describes this object.
      const rules = Object.entries(entry).flatMap(([name, rule]) => {
        if (!Array.isArray(rule)) {
          return [[name, schemaFor(rule, direction, definitions, scopes)]];
        }

        const names = kept(rule);

        return names.length > 0 ? [[name, names]] : [];
      });

      if (rules.length > 0) {
        result[key] = Object.fromEntries(rules);
      }
    } else if (
      SCHEMA_MAP_KEYWORDS.has(key) &&
      entry &&
      typeof entry === "object"
    ) {
      // A `dependentSchemas` member describes this object; any other map's, a
      // value in it or a definition of its own.
      const within = key === "dependentSchemas" ? scopes : [];

      result[key] = Object.fromEntries(
        Object.entries(entry as Record<string, unknown>).map(
          ([name, member]) => [
            name,
            schemaFor(member, direction, definitions, within),
          ],
        ),
      );
    } else {
      const sameObject =
        SAME_OBJECT_KEYWORDS.has(key) ||
        (key === "oneOf" && direction === "response");

      result[key] = schemaFor(
        entry,
        direction,
        definitions,
        sameObject ? scopes : [],
      );
    }
  }

  if (Array.isArray(result.required)) {
    const names = kept(result.required);

    if (names.length > 0) {
      result.required = names;
    } else {
      delete result.required;
    }
  }

  if (direction === "response" && Array.isArray(result.oneOf)) {
    const branches = result.oneOf;

    // `discriminator` goes with it: a validator that implements the keyword
    // requires `oneOf` beside it.
    delete result.discriminator;
    delete result.oneOf;

    if (result.anyOf === undefined) {
      result.anyOf = branches;
    } else {
      // Both have to hold, so the alternatives join `allOf` instead.
      result.allOf = [
        ...(Array.isArray(result.allOf) ? result.allOf : []),
        { anyOf: branches },
      ];
    }
  }

  return result;
};

/**
 * Whether `schema` declares a property `name` that `isMarked` finds flagged:
 * among its own `properties`, or those of the definition its `$ref` names or
 * of an `allOf` branch, which describe the same object. An object that takes
 * its fields from a shared definition, as `allOf: [{ $ref: Base }, { required:
 * [id] }]` does, requires them beside it.
 *
 * `seen` keeps a definition that references itself from being followed for
 * ever.
 */
const declaresMarked = (
  schema: unknown,
  name: string,
  flag: "readOnly" | "writeOnly",
  definitions: Record<string, OpenApiSchema>,
  seen = new Set<string>(),
): boolean => {
  if (!schema || typeof schema !== "object") {
    return false;
  }

  const { $ref, allOf, properties } = schema as OpenApiSchema;

  if (
    properties &&
    typeof properties === "object" &&
    Object.hasOwn(properties, name) &&
    isMarked((properties as Record<string, unknown>)[name], flag, definitions)
  ) {
    return true;
  }

  if (typeof $ref === "string" && $ref.startsWith("#/$defs/")) {
    const definition = $ref.slice("#/$defs/".length);

    if (!seen.has(definition)) {
      seen.add(definition);

      if (
        declaresMarked(definitions[definition], name, flag, definitions, seen)
      ) {
        return true;
      }
    }
  }

  return (
    Array.isArray(allOf) &&
    allOf.some((branch) =>
      declaresMarked(branch, name, flag, definitions, seen),
    )
  );
};

/**
 * Whether `schema` flags what it describes `readOnly` or `writeOnly`: with the
 * keyword of its own, or in a schema that always applies with it, which is the
 * definition its `$ref` names and each `allOf` branch. A document that shares
 * a field such as `createdAt` flags it once, on the definition every property
 * holding one references. Read off the property alone, the flag went unseen,
 * and the property stayed required in the direction it is never sent in.
 *
 * `seen` keeps a definition that references itself from being followed for
 * ever.
 */
export const isMarked = (
  schema: unknown,
  flag: "readOnly" | "writeOnly",
  definitions: Record<string, OpenApiSchema>,
  seen = new Set<string>(),
): boolean => {
  if (!schema || typeof schema !== "object") {
    return false;
  }

  const { $ref, allOf, anyOf, [flag]: value, oneOf } = schema as OpenApiSchema;

  if (value === true) {
    return true;
  }

  if (typeof $ref === "string" && $ref.startsWith("#/$defs/")) {
    const name = $ref.slice("#/$defs/".length);

    if (!seen.has(name)) {
      seen.add(name);

      if (isMarked(definitions[name], flag, definitions, seen)) {
        return true;
      }
    }
  }

  // The `null` branch of a nullable reference (see `allowNull`) is not another
  // way to write the property, so its one other branch counts as an `allOf`
  // branch does.
  const alternatives = [anyOf, oneOf].flatMap((branches) => {
    const others = Array.isArray(branches)
      ? branches.filter(
          (branch) => (branch as null | OpenApiSchema)?.type !== "null",
        )
      : [];

    return others.length === 1 ? others : [];
  });

  return [...(Array.isArray(allOf) ? allOf : []), ...alternatives].some(
    (branch) => isMarked(branch, flag, definitions, seen),
  );
};

/**
 * Reconciles the places published documents diverge from the JSON Schema
 * dialect AJV compiles, each of which is common enough to be worth handling
 * rather than reporting.
 *
 * `nullable: true` widens a sibling `type` in OpenAPI 3.0 but is not itself a
 * JSON Schema keyword, and AJV rejects one that has no `type` to widen — which
 * documents do emit, as a sibling of `oneOf` or `$ref` (see `allowNull`).
 * Draft-04's boolean
 * `exclusiveMinimum`/`exclusiveMaximum` qualify a sibling bound rather than
 * being one. A `required: true` left over from draft-04 belongs on the
 * parent as a list, not on the property as a flag; there is nothing to
 * translate it into here, so it is dropped. And a `type` list that names a
 * type twice, as PostHog's `["boolean", "null", "null"]` does, is refused by
 * every dialect's meta-schema, which failed the tool's whole input schema;
 * naming each type once means the same.
 *
 * And a `pattern` AJV cannot compile is rewritten, or left out, by
 * `toUnicodePattern`. OpenAPI 3.0 patterns follow ECMA-262 5.1, which takes an
 * escape on any punctuation, and documents write them, as in `^\d{2}\:\d{2}$`
 * or `^[A-Z0-9\_]+$`, which AJV's `u` flag refuses. In an input schema such a
 * pattern failed every call to the tool before it was sent, and in an output
 * schema it failed the call after the API had been called (fastmcp#745). Left
 * out, the API checks the value itself.
 */
const normalizeKeywords = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  const pattern =
    typeof schema.pattern === "string"
      ? toUnicodePattern(schema.pattern)
      : schema.pattern;

  if (
    !("nullable" in schema) &&
    !("required" in schema) &&
    typeof schema.exclusiveMaximum !== "boolean" &&
    typeof schema.exclusiveMinimum !== "boolean" &&
    !repeatsAType(schema.type) &&
    pattern === schema.pattern
  ) {
    return schema;
  }

  const result = { ...schema };

  if (pattern === undefined) {
    delete result.pattern;
  } else {
    result.pattern = pattern;
  }

  if ("required" in result && !Array.isArray(result.required)) {
    delete result.required;
  }

  for (const [flag, bound] of [
    ["exclusiveMaximum", "maximum"],
    ["exclusiveMinimum", "minimum"],
  ] as const) {
    if (typeof result[flag] !== "boolean") {
      continue;
    }

    const inclusive = result[bound];

    if (result[flag] === true && typeof inclusive === "number") {
      result[flag] = inclusive;
      delete result[bound];
    } else {
      delete result[flag];
    }
  }

  if ("nullable" in result) {
    const nullable = result.nullable;

    delete result.nullable;

    if (nullable === true) {
      allowNull(result);
    }
  }

  if (repeatsAType(result.type)) {
    result.type = [...new Set(result.type)];
  }

  return result;
};

/** The keywords a schema is made of others with, and what goes with them. */
const COMPOSITION_KEYWORDS = [
  "$ref",
  "allOf",
  "anyOf",
  "discriminator",
  "oneOf",
] as const;

/**
 * Lets `schema` take `null`, as OpenAPI 3.0's `nullable: true` says it does:
 * by widening its `type`, and, where it is made of others, with `$ref`,
 * `allOf`, `anyOf` or `oneOf`, which refuse `null` whatever `type` says, by
 * moving those into one branch of an `anyOf` beside `{ type: "null" }`.
 * Generators write a nullable reference so, and `null` was refused for it, in
 * a request and in a response (fastmcp#774). A `discriminator` goes with its
 * `oneOf`, and the other keywords stay where they are.
 */
const allowNull = (schema: Record<string, unknown>): void => {
  const { type } = schema;

  if (typeof type === "string") {
    schema.type = [type, "null"];
  } else if (Array.isArray(type) && !type.includes("null")) {
    schema.type = [...type, "null"];
  }

  const composition = COMPOSITION_KEYWORDS.filter((key) => key in schema);

  if (composition.every((key) => key === "discriminator")) {
    return;
  }

  const branch = Object.fromEntries(
    composition.map((key) => [key, schema[key]]),
  );

  for (const key of composition) {
    delete schema[key];
  }

  schema.anyOf = [branch, { type: "null" }];
};

const repeatsAType = (type: unknown): type is unknown[] =>
  Array.isArray(type) && new Set(type).size < type.length;

/**
 * Reads an RFC 6901 JSON Pointer, given as the path part of a fragment.
 *
 * Pointers are not followed through a `$ref` encountered mid-walk. They do not
 * need to be: a target that is itself a `$ref` normalizes into another `$ref`,
 * which hoists in turn, so chains resolve without a second traversal that a
 * cyclic document could trap.
 * Segments arrive percent-encoded (the bundler writes a path like
 * `/pets/{petId}` as `~1pets~1%7BpetId%7D`), so each needs decoding before its
 * `~1`/`~0` escapes are undone.
 */
const readPointer = (root: unknown, pointer: string): unknown => {
  if (pointer === "") {
    return root;
  }

  let node: unknown = root;

  for (const segment of pointer.split("/").slice(1)) {
    node = (node as Record<string, unknown> | undefined)?.[
      decodeSegment(segment)
    ];
  }

  return node;
};

/**
 * Undoes the two encodings a pointer segment carries: percent-encoding, from
 * being written as a URI fragment, and then RFC 6901's `~1`/`~0` escapes.
 */
const decodeSegment = (segment: string): string => {
  let decoded = segment;

  try {
    decoded = decodeURIComponent(segment);
  } catch {
    // Not valid percent-encoding, so it was never encoded: use it verbatim.
  }

  return decoded.replaceAll("~1", "/").replaceAll("~0", "~");
};

const slugify = (value: string): string =>
  value
    .replace(/[^a-zA-Z0-9_.-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");

const toPointer = (ref: string): string => ref.slice(1);
