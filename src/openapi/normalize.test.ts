import { describe, expect, it } from "vitest";

import type { OpenApiDocument } from "./types.js";

import { collectDefinitions, createSchemaNormalizer } from "./normalize.js";

const documentWith = (
  schemas: Record<string, Record<string, unknown>>,
): OpenApiDocument => ({
  components: { schemas },
  openapi: "3.0.3",
});

describe("$ref hoisting", () => {
  it("moves a component schema into $defs and points at it", () => {
    const normalizer = createSchemaNormalizer(
      documentWith({
        Pet: { properties: { id: { type: "integer" } }, type: "object" },
      }),
    );

    expect(normalizer.normalize({ $ref: "#/components/schemas/Pet" })).toEqual({
      $ref: "#/$defs/Pet",
    });

    expect(normalizer.definitions.Pet).toEqual({
      properties: { id: { type: "integer" } },
      type: "object",
    });
  });

  it("renames a component whose name would need escaping in a pointer", () => {
    const normalizer = createSchemaNormalizer(
      documentWith({ "Pet / Owner": { type: "object" } }),
    );

    const schema = normalizer.normalize({
      $ref: "#/components/schemas/Pet%20%2F%20Owner",
    });

    expect(schema).toEqual({ $ref: "#/$defs/Pet_Owner" });
    expect(normalizer.definitions.Pet_Owner).toEqual({ type: "object" });
  });

  it("hoists a pointer to anywhere in the document, not just components", () => {
    // The shape a bundler produces when it collapses a repeated inline schema:
    // the second occurrence becomes a pointer at the first.
    const document: OpenApiDocument = {
      openapi: "3.0.3",
      paths: {
        "/pets": {
          get: {
            responses: {
              "200": {
                content: { "application/json": { schema: { type: "object" } } },
              },
            },
          },
        },
      },
    };

    const normalizer = createSchemaNormalizer(document);
    const schema = normalizer.normalize({
      $ref: "#/paths/~1pets/get/responses/200/content/application~1json/schema",
    });

    expect(schema).toEqual({ $ref: "#/$defs/schema" });
    expect(normalizer.definitions.schema).toEqual({ type: "object" });
  });

  it("drops a ref that points at nothing rather than emitting one AJV cannot compile", () => {
    const normalizer = createSchemaNormalizer(documentWith({}));

    expect(
      normalizer.normalize({
        $ref: "#/components/schemas/Missing",
        description: "kept",
      }),
    ).toEqual({ description: "kept" });
  });

  it("terminates on a self-referential schema", () => {
    const normalizer = createSchemaNormalizer(
      documentWith({
        Node: {
          properties: { child: { $ref: "#/components/schemas/Node" } },
          type: "object",
        },
      }),
    );

    expect(normalizer.normalize({ $ref: "#/components/schemas/Node" })).toEqual(
      {
        $ref: "#/$defs/Node",
      },
    );

    expect(normalizer.definitions.Node).toEqual({
      properties: { child: { $ref: "#/$defs/Node" } },
      type: "object",
    });
  });
});

describe("OpenAPI keywords that JSON Schema does not have", () => {
  const normalize = (schema: Record<string, unknown>) =>
    createSchemaNormalizer(documentWith({})).normalize(schema);

  it("folds nullable into the type it widens", () => {
    expect(normalize({ nullable: true, type: "string" })).toEqual({
      type: ["string", "null"],
    });

    expect(normalize({ nullable: true, type: ["string"] })).toEqual({
      type: ["string", "null"],
    });
  });

  it("drops a nullable that has no type to widen", () => {
    // AJV rejects this outright: '"nullable" cannot be used without "type"'.
    expect(normalize({ description: "Any", nullable: true })).toEqual({
      description: "Any",
    });
  });

  // A composition refuses null whatever `type` says, and the null a document
  // allowed was refused (fastmcp#774).
  it.each([
    ["oneOf", { oneOf: [{ type: "string" }] }],
    ["anyOf", { anyOf: [{ type: "string" }, { type: "integer" }] }],
    ["allOf", { allOf: [{ minLength: 1 }, { type: "string" }] }],
    [
      "oneOf with its discriminator",
      {
        discriminator: { propertyName: "kind" },
        oneOf: [{ type: "object" }],
      },
    ],
  ])("lets a nullable %s take null", (_label, composition) => {
    expect(
      normalize({ ...composition, description: "Kept", nullable: true }),
    ).toEqual({
      anyOf: [composition, { type: "null" }],
      description: "Kept",
    });
  });

  it("lets a nullable reference take null, and widens a type beside it", () => {
    const normalizer = createSchemaNormalizer(
      documentWith({ Owner: { type: "object" } }),
    );

    expect(
      normalizer.normalize({
        $ref: "#/components/schemas/Owner",
        nullable: true,
        type: "object",
      }),
    ).toEqual({
      anyOf: [{ $ref: "#/$defs/Owner" }, { type: "null" }],
      type: ["object", "null"],
    });
  });

  it("leaves a composition alone under nullable: false", () => {
    expect(normalize({ nullable: false, oneOf: [{ type: "string" }] })).toEqual(
      { oneOf: [{ type: "string" }] },
    );
  });

  it("drops nullable: false without disturbing the type", () => {
    expect(normalize({ nullable: false, type: "string" })).toEqual({
      type: "string",
    });
  });

  it("turns a draft-04 boolean exclusive bound into the value it qualified", () => {
    expect(normalize({ exclusiveMinimum: true, minimum: 0 })).toEqual({
      exclusiveMinimum: 0,
    });

    expect(normalize({ exclusiveMaximum: false, maximum: 10 })).toEqual({
      maximum: 10,
    });
  });

  it("drops a required flag that belongs on the parent as a list", () => {
    expect(normalize({ required: true, type: "string" })).toEqual({
      type: "string",
    });

    expect(normalize({ required: ["a"], type: "object" })).toEqual({
      required: ["a"],
      type: "object",
    });
  });

  it("leaves a property that happens to be named after a keyword alone", () => {
    expect(
      normalize({
        properties: {
          nullable: { type: "boolean" },
          required: { type: "string" },
        },
        type: "object",
      }),
    ).toEqual({
      properties: {
        nullable: { type: "boolean" },
        required: { type: "string" },
      },
      type: "object",
    });
  });

  it("leaves a dependency rule on a property named after a keyword alone", () => {
    const rules = {
      dependencies: {
        nullable: { required: ["foo"] },
        required: { required: ["foo"] },
      },
      dependentRequired: { nullable: ["foo"], required: ["foo"] },
      type: "object",
    };

    expect(normalize(rules)).toEqual(rules);
    expect(normalize({ dependencies: { nullable: ["foo"] } })).toEqual({
      dependencies: { nullable: ["foo"] },
    });
  });

  it("still rewrites the schema a dependency rule holds", () => {
    expect(
      normalize({
        dependencies: {
          card: { properties: { cvc: { nullable: true, type: "string" } } },
        },
      }),
    ).toEqual({
      dependencies: {
        card: { properties: { cvc: { type: ["string", "null"] } } },
      },
    });
  });

  // PostHog's document writes `["boolean", "null", "null"]`. Every dialect's
  // meta-schema refuses a type list that repeats a member, so the tool's whole
  // input schema failed to compile, and every call to it with it.
  it("names each member of a type list once", () => {
    expect(
      normalize({
        properties: { enabled: { type: ["boolean", "null", "null"] } },
        type: "object",
      }),
    ).toEqual({
      properties: { enabled: { type: ["boolean", "null"] } },
      type: "object",
    });

    expect(normalize({ nullable: true, type: ["string", "string"] })).toEqual({
      type: ["string", "null"],
    });
  });

  // OpenAPI 3.0 patterns may escape any punctuation. AJV and the MCP SDK
  // client compile them with the `u` flag, which refuses an escape that is not
  // needed, so every call to a tool with such a pattern failed.
  it.each([
    // Anchore's document: a colon needs no backslash.
    [String.raw`^\d{2}:\d{2}(?:\:\d+)?$`, String.raw`^\d{2}:\d{2}(?::\d+)?$`],
    // Threat Jammer's: nor does an underscore.
    [String.raw`^([A-Z0-9\_]+)$`, "^([A-Z0-9_]+)$"],
    // A hyphen keeps its backslash inside a class, where it could form a range.
    [String.raw`^[a\-z\@]+\-\d$`, String.raw`^[a\-z@]+-\d$`],
    // An escaped backslash or bracket opens and closes nothing.
    [String.raw`^\\\[\-\]\:$`, String.raw`^\\\[-\]:$`],
    // A pattern that compiles already is left as written.
    [String.raw`^[\w.\-]+\/é$`, String.raw`^[\w.\-]+\/é$`],
  ])("drops the escapes a pattern does not need: %s", (pattern, expected) => {
    expect(normalize({ pattern, type: "string" })).toEqual({
      pattern: expected,
      type: "string",
    });
  });

  it("leaves out a pattern that is not a JavaScript regular expression", () => {
    expect(
      normalize({
        properties: {
          name: { pattern: "(?i)^[a-z]+$", type: "string" },
          pattern: { type: "string" },
        },
        type: "object",
      }),
    ).toEqual({
      properties: { name: { type: "string" }, pattern: { type: "string" } },
      type: "object",
    });
  });

  // AJV compiles a key of `patternProperties` as it does a `pattern`, so one
  // like `^x\-` failed every call to the tool (fastmcp#767).
  it("rewrites a patternProperties key AJV cannot compile, and admits any name for one no form of compiles", () => {
    expect(
      normalize({
        additionalProperties: false,
        patternProperties: {
          "(?i)^y-": { type: "integer" },
          "^x\\-": { pattern: "^\\d\\:\\d$", type: "string" },
        },
        type: "object",
      }),
    ).toEqual({
      additionalProperties: false,
      patternProperties: {
        ".*": {},
        "^x-": { pattern: "^\\d:\\d$", type: "string" },
      },
      type: "object",
    });
  });

  it("leaves a repeated type list inside example data alone", () => {
    expect(
      normalize({
        const: { type: ["a", "a"] },
        example: { type: ["a", "a"] },
        type: "object",
      }),
    ).toEqual({
      const: { type: ["a", "a"] },
      example: { type: ["a", "a"] },
      type: "object",
    });
  });

  it("does not rewrite a $ref-shaped key inside example data", () => {
    const normalizer = createSchemaNormalizer(
      documentWith({ Pet: { type: "object" } }),
    );

    expect(
      normalizer.normalize({
        example: { $ref: "#/components/schemas/Pet" },
        type: "object",
      }),
    ).toEqual({
      example: { $ref: "#/components/schemas/Pet" },
      type: "object",
    });
  });
});

describe("collectDefinitions", () => {
  const definitions = {
    Owner: { properties: { pet: { $ref: "#/$defs/Pet" } }, type: "object" },
    Pet: { type: "object" },
    Unused: { type: "object" },
  };

  it("follows references transitively and leaves the rest behind", () => {
    expect(
      collectDefinitions({ owner: { $ref: "#/$defs/Owner" } }, definitions),
    ).toEqual({ Owner: definitions.Owner, Pet: definitions.Pet });
  });

  it("returns undefined when nothing is referenced", () => {
    expect(collectDefinitions({ type: "string" }, definitions)).toBeUndefined();
  });
});
