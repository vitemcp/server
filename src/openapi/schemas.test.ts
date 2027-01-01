import { describe, expect, it } from "vitest";

import type { ToolBinding } from "./schemas.js";
import type {
  HttpRoute,
  OpenApiDocument,
  OpenApiParameter,
  OpenApiResponse,
  OpenApiSchema,
} from "./types.js";

import { createSchemaNormalizer } from "./normalize.js";
import { extractRoutes } from "./routes.js";
import { buildToolBinding } from "./schemas.js";

const bind = (document: OpenApiDocument, withOutputSchema = false) => {
  const routes = extractRoutes(document);
  const normalizer = createSchemaNormalizer(document);

  return routes.map((route: HttpRoute) => ({
    binding: buildToolBinding(route, normalizer, withOutputSchema),
    route,
  }));
};

const jsonBody = (schema: Record<string, unknown>, required = true) => ({
  content: { "application/json": { schema } },
  required,
});

/** Where each argument goes: `body`, or its parameter's `location:name`. */
const destinations = (binding: ToolBinding) =>
  Object.fromEntries(
    Object.entries(binding.parameters).map(([key, target]) => [
      key,
      target.kind === "body"
        ? "body"
        : `${target.parameter.in}:${target.parameter.name}`,
    ]),
  );

describe("flattening parameters into a tool schema", () => {
  it("puts every location into one flat argument list", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets/{petId}": {
          get: {
            parameters: [
              { in: "path", name: "petId", schema: { type: "integer" } },
              { in: "query", name: "verbose", schema: { type: "boolean" } },
              { in: "header", name: "X-Trace", schema: { type: "string" } },
            ],
          },
        },
      },
    });

    expect(binding.inputSchema).toEqual({
      additionalProperties: false,
      properties: {
        petId: { type: "integer" },
        verbose: { type: "boolean" },
        "X-Trace": { type: "string" },
      },
      required: ["petId"],
      type: "object",
    });
  });

  it("makes a path parameter required even when the document forgets to", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets/{petId}": {
          get: {
            parameters: [
              {
                in: "path",
                name: "petId",
                required: false,
                schema: { type: "string" },
              },
            ],
          },
        },
      },
    });

    expect(binding.inputSchema.required).toEqual(["petId"]);
  });

  it("suffixes a name that collides across locations", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets/{id}": {
          get: {
            parameters: [
              { in: "path", name: "id", schema: { type: "integer" } },
              { in: "query", name: "id", schema: { type: "string" } },
            ],
          },
        },
      },
    });

    expect(Object.keys(binding.inputSchema.properties ?? {}).sort()).toEqual([
      "id__path",
      "id__query",
    ]);
    expect(binding.parameters.id__query).toEqual({
      kind: "parameter",
      parameter: { in: "query", name: "id", schema: { type: "string" } },
    });
  });

  it("lets a body property keep the bare name when a parameter collides with it", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            parameters: [
              { in: "query", name: "name", schema: { type: "string" } },
            ],
            requestBody: jsonBody({
              properties: { name: { type: "string" } },
              required: ["name"],
              type: "object",
            }),
          },
        },
      },
    });

    expect(Object.keys(binding.inputSchema.properties ?? {}).sort()).toEqual([
      "name",
      "name__query",
    ]);
    expect(binding.parameters.name).toEqual({ kind: "body", name: "name" });
  });

  it.each([false, true])(
    "moves a suffix aside when a parameter already has that name (reversed: %s)",
    (reversed) => {
      const parameters: OpenApiParameter[] = [
        { in: "path", name: "id", schema: { type: "string" } },
        {
          explode: false,
          in: "query",
          name: "id",
          schema: { items: { type: "string" }, type: "array" },
        },
        {
          in: "query",
          name: "id__query",
          required: true,
          schema: { type: "integer" },
        },
        { in: "header", name: "id__query_2", schema: { type: "boolean" } },
      ];

      const [{ binding }] = bind({
        openapi: "3.0.3",
        paths: {
          "/items/{id}": {
            get: {
              parameters: reversed ? parameters.toReversed() : parameters,
            },
          },
        },
      });

      expect(destinations(binding)).toEqual({
        id__path: "path:id",
        id__query: "query:id__query",
        id__query_2: "header:id__query_2",
        id__query_3: "query:id",
      });
      expect(binding.inputSchema.properties?.id__query_3).toEqual({
        items: { type: "string" },
        type: "array",
      });
      expect(binding.inputSchema.required).toEqual(["id__path", "id__query"]);
    },
  );

  it.each(["path", "query", "header", "cookie"] as const)(
    "moves a suffix aside when a body property already has that name (%s)",
    (location) => {
      const other = location === "query" ? "path" : "query";
      const [{ binding }] = bind({
        openapi: "3.0.3",
        paths: {
          "/items/{id}": {
            post: {
              parameters: [
                { in: location, name: "id", schema: { type: "string" } },
                { in: other, name: "id", schema: { type: "boolean" } },
              ],
              requestBody: jsonBody({
                properties: { [`id__${location}`]: { type: "integer" } },
                type: "object",
              }),
            },
          },
        },
      });

      expect(destinations(binding)).toEqual({
        [`id__${location}_2`]: `${location}:id`,
        [`id__${location}`]: "body",
        [`id__${other}`]: `${other}:id`,
      });
    },
  );

  it("leaves a suffix alone when the parameter of that name is suffixed too", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/items/{id}": {
          get: {
            parameters: [
              { in: "path", name: "id" },
              { in: "query", name: "id" },
              { in: "query", name: "id__path" },
              { in: "header", name: "id__path" },
            ],
          },
        },
      },
    });

    expect(destinations(binding)).toEqual({
      id__path: "path:id",
      id__path__header: "header:id__path",
      id__path__query: "query:id__path",
      id__query: "query:id",
    });
  });

  it("gives a repeated name and location an argument each", () => {
    // OpenAPI forbids the repeat, but nothing before this point removes it.
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/items": {
          get: {
            parameters: [
              { in: "query", name: "x", required: true },
              { in: "query", name: "x", schema: { type: "integer" } },
            ],
          },
        },
      },
    });

    expect(binding.inputSchema.properties).toEqual({
      x__query: { type: "string" },
      x__query_2: { type: "integer" },
    });
    expect(binding.inputSchema.required).toEqual(["x__query"]);
  });

  it("suffixes a parameter called __proto__, which no argument could reach", () => {
    // The SDK's Zod parsing drops a `__proto__` key from the schema and from
    // the arguments alike, so under the bare name the path could not be built.
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/items/{__proto__}": {
          get: {
            parameters: [
              { in: "path", name: "__proto__", schema: { type: "string" } },
            ],
          },
        },
      },
    });

    expect(destinations(binding)).toEqual({
      __proto____path: "path:__proto__",
    });
    expect(binding.inputSchema.required).toEqual(["__proto____path"]);
  });

  it("suffixes a body property called __proto__, past a name already taken", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/items": {
          post: {
            requestBody: jsonBody({
              properties: {
                ["__proto__"]: { type: "string" },
                __proto____body: { type: "integer" },
              },
              required: ["__proto__"],
              type: "object",
            }),
          },
        },
      },
    });

    expect(binding.parameters).toEqual({
      __proto____body: { kind: "body", name: "__proto____body" },
      __proto____body_2: { kind: "body", name: "__proto__" },
    });
    expect(binding.inputSchema.required).toEqual(["__proto____body_2"]);
  });

  it("carries a parameter's own description and deprecation into the schema", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets": {
          get: {
            parameters: [
              {
                deprecated: true,
                description: "Maximum number to return.",
                in: "query",
                name: "limit",
                schema: { type: "integer" },
              },
            ],
          },
        },
      },
    });

    expect(binding.inputSchema.properties?.limit).toEqual({
      description: "Deprecated. Maximum number to return.",
      type: "integer",
    });
  });

  it("attaches only the definitions the operation reaches", () => {
    const [{ binding }] = bind({
      components: {
        schemas: {
          Pet: {
            properties: { tag: { $ref: "#/components/schemas/Tag" } },
            type: "object",
          },
          Tag: { type: "string" },
          Unrelated: { type: "object" },
        },
      },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: { requestBody: jsonBody({ $ref: "#/components/schemas/Pet" }) },
        },
      },
    });

    // `Pet` itself is gone: its properties were flattened into arguments, so
    // only what those properties still point at has to travel with the tool.
    expect(Object.keys(binding.inputSchema.$defs as object)).toEqual(["Tag"]);
    expect(binding.inputSchema.properties).toEqual({
      tag: { $ref: "#/$defs/Tag" },
    });
  });
});

describe("parameters given as content", () => {
  const filter = { properties: { status: { type: "string" } }, type: "object" };
  const bindFilter = (parameter: Partial<OpenApiParameter>) =>
    bind({
      openapi: "3.1.0",
      paths: {
        "/pets": {
          get: { parameters: [{ in: "query", name: "filter", ...parameter }] },
        },
      },
    })[0].binding;

  // Taken as a string, as every parameter without a `schema` was, a JSON
  // parameter refused the object it carries (fastmcp#559, fastmcp#690).
  it.each([
    "application/json",
    "application/vnd.api+json",
    "Application/JSON; charset=utf-8",
  ])("takes the schema of %s content, to send as JSON", (mediaType) => {
    const binding = bindFilter({
      content: { [mediaType]: { schema: filter } },
      description: "Which pets",
    });

    expect(binding.inputSchema.properties).toEqual({
      filter: { ...filter, description: "Which pets" },
    });
    expect(binding.parameters.filter).toMatchObject({ json: true });
  });

  it("takes any JSON value when the media type gives no schema", () => {
    const binding = bindFilter({ content: { "application/json": {} } });

    expect(binding.inputSchema.properties).toEqual({ filter: {} });
    expect(binding.parameters.filter).toMatchObject({ json: true });
  });

  it.each([
    ["a media type that is not JSON", "application/xml"],
    ["a range", "application/*+json"],
  ])("keeps a string for %s", (_label, mediaType) => {
    const binding = bindFilter({
      content: { [mediaType]: { schema: filter } },
    });

    expect(binding.inputSchema.properties).toEqual({
      filter: { type: "string" },
    });
    expect(binding.parameters.filter).not.toHaveProperty("json");
  });

  it("lets a schema written beside the content win", () => {
    const binding = bindFilter({
      content: { "application/json": { schema: filter } },
      schema: { type: "integer" },
    });

    expect(binding.inputSchema.properties).toEqual({
      filter: { type: "integer" },
    });
    expect(binding.parameters.filter).not.toHaveProperty("json");
  });
});

describe("request bodies", () => {
  it("flattens an object body into individual arguments", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            requestBody: jsonBody({
              properties: { name: { type: "string" }, tag: { type: "string" } },
              required: ["name"],
              type: "object",
            }),
          },
        },
      },
    });

    expect(binding.wholeBodyKey).toBeUndefined();
    expect(binding.bodyEncoding).toEqual({
      contentType: "application/json",
      kind: "json",
    });
    expect(binding.inputSchema.required).toEqual(["name"]);
    expect(binding.inputSchema).not.toHaveProperty("if");
  });

  it.each([false, undefined])(
    "requires an optional body's required properties only once it is sent (required: %s)",
    (bodyRequired) => {
      const [{ binding }] = bind({
        openapi: "3.0.3",
        paths: {
          "/jobs/{id}": {
            post: {
              parameters: [
                { in: "path", name: "id", schema: { type: "string" } },
              ],
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      properties: {
                        enabled: { type: "boolean" },
                        mode: { type: "string" },
                        name: { type: "string" },
                      },
                      required: ["name", "mode"],
                      type: "object",
                    },
                  },
                },
                ...(bodyRequired === undefined
                  ? {}
                  : { required: bodyRequired }),
              },
            },
          },
        },
      });

      expect(binding.bodyRequired).toBe(false);
      expect(binding.inputSchema.required).toEqual(["id"]);
      expect(binding.inputSchema.if).toEqual({
        anyOf: [
          { required: ["enabled"] },
          { required: ["mode"] },
          { required: ["name"] },
        ],
      });
      expect(binding.inputSchema.then).toEqual({ required: ["mode", "name"] });
    },
  );

  it("names a suffixed body property in that condition by its argument", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/items": {
          post: {
            requestBody: jsonBody(
              {
                properties: {
                  ["__proto__"]: { type: "string" },
                  enabled: { type: "boolean" },
                },
                required: ["__proto__"],
                type: "object",
              },
              false,
            ),
          },
        },
      },
    });

    expect(binding.inputSchema.required).toBeUndefined();
    expect(binding.inputSchema.if).toEqual({
      anyOf: [{ required: ["__proto____body"] }, { required: ["enabled"] }],
    });
    expect(binding.inputSchema.then).toEqual({
      required: ["__proto____body"],
    });
  });

  it("adds no condition for an optional body that requires nothing", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            requestBody: jsonBody(
              {
                properties: { name: { type: "string" } },
                type: "object",
              },
              false,
            ),
          },
        },
      },
    });

    expect(binding.inputSchema).not.toHaveProperty("required");
    expect(binding.inputSchema).not.toHaveProperty("if");
    expect(binding.inputSchema).not.toHaveProperty("then");
  });

  it("keeps a __proto__ property that an allOf branch contributes", () => {
    // Merged onto an ordinary object by `Object.assign`, it became that
    // object's prototype, and the tool never offered the argument.
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/items": {
          post: {
            requestBody: jsonBody({
              allOf: [
                {
                  properties: { ["__proto__"]: { type: "string" } },
                  type: "object",
                },
                { properties: { name: { type: "string" } }, type: "object" },
              ],
            }),
          },
        },
      },
    });

    expect(destinations(binding)).toEqual({
      __proto____body: "body",
      name: "body",
    });
  });

  /**
   * A request body's `description` lives beside its schema, as a parameter's
   * does, and never reached the model unless folded into the argument.
   */
  describe("described", () => {
    const argumentsFor = (
      requestBody: Record<string, unknown>,
      schemas: Record<string, OpenApiSchema> = {},
    ) =>
      bind({
        components: { schemas },
        openapi: "3.1.0",
        paths: { "/widgets": { post: { requestBody } } },
      })[0].binding.inputSchema.properties;

    const names = { items: { type: "string" }, type: "array" };

    it("describes the argument that carries the whole body", () => {
      expect(
        argumentsFor({ ...jsonBody(names), description: "Names to import." }),
      ).toEqual({ body: { ...names, description: "Names to import." } });
    });

    it("describes one that refers to its schema beside the reference", () => {
      expect(
        argumentsFor(
          {
            ...jsonBody({ $ref: "#/components/schemas/Names" }),
            description: "Names to import.",
          },
          { Names: names },
        ),
      ).toEqual({
        body: { $ref: "#/$defs/Names", description: "Names to import." },
      });
    });

    it("describes a text body", () => {
      expect(
        argumentsFor({
          content: { "text/plain": { schema: { type: "string" } } },
          description: "The note to file.",
        }),
      ).toEqual({ body: { description: "The note to file.", type: "string" } });
    });

    it("prefers it to the schema's own, as a parameter's", () => {
      expect(
        argumentsFor({
          ...jsonBody({ ...names, description: "Widget names." }),
          description: "Names to import.",
        }),
      ).toEqual({ body: { ...names, description: "Names to import." } });
    });

    it("leaves out a blank one", () => {
      expect(argumentsFor({ ...jsonBody(names), description: "  " })).toEqual({
        body: names,
      });
    });

    it("leaves a flattened body's arguments their own", () => {
      const properties = {
        name: { description: "The widget's name.", type: "string" },
        tag: { type: "string" },
      };

      expect(
        argumentsFor({
          ...jsonBody({ properties, type: "object" }),
          description: "The widget to create.",
        }),
      ).toEqual(properties);
    });
  });

  describe("composed", () => {
    const TENANT = {
      properties: { tenant_id: { type: "string" } },
      required: ["tenant_id"],
      type: "object",
    };
    const QUEUE = {
      properties: { queue: { type: "string" } },
      required: ["queue"],
      type: "object",
    };

    const bindBody = (schema: Record<string, unknown>, openapi = "3.0.3") => {
      const [{ binding }] = bind({
        components: { schemas: { Tenant: TENANT } },
        openapi,
        paths: { "/jobs": { post: { requestBody: jsonBody(schema) } } },
      });

      return binding;
    };

    // The branches alone were merged, so `name` was no argument at all, and
    // the closed input schema refused every call that sent it.
    it("merges what an allOf body declares beside its branches", () => {
      const binding = bindBody({
        allOf: [{ $ref: "#/components/schemas/Tenant" }, QUEUE],
        properties: { name: { type: "string" } },
        required: ["name"],
        type: "object",
      });

      expect(binding.wholeBodyKey).toBeUndefined();
      expect(destinations(binding)).toEqual({
        name: "body",
        queue: "body",
        tenant_id: "body",
      });
      expect(binding.inputSchema.required).toEqual([
        "name",
        "queue",
        "tenant_id",
      ]);
    });

    it("merges what a body declares beside its $ref", () => {
      const binding = bindBody(
        {
          $ref: "#/components/schemas/Tenant",
          properties: { name: { type: "string" } },
          required: ["name"],
        },
        "3.1.0",
      );

      expect(destinations(binding)).toEqual({
        name: "body",
        tenant_id: "body",
      });
      expect(binding.inputSchema.required).toEqual(["name", "tenant_id"]);
    });

    it("keeps a requirement an allOf body adds to its branches", () => {
      const binding = bindBody({
        allOf: [
          {
            properties: { name: { type: "string" }, tag: { type: "string" } },
            type: "object",
          },
        ],
        required: ["tag"],
      });

      expect(binding.inputSchema.required).toEqual(["tag"]);
    });

    it("keeps its own declaration of a property it restates from a branch", () => {
      const binding = bindBody({
        allOf: [{ $ref: "#/components/schemas/Tenant" }],
        properties: { tenant_id: { format: "uuid", type: "string" } },
      });

      expect(binding.inputSchema.properties?.tenant_id).toEqual({
        format: "uuid",
        type: "string",
      });
    });

    // Flattened from its own properties, the body was sent without what its
    // branches require, and a call that supplied that was refused.
    it.each(["anyOf", "oneOf"])(
      "keeps a body offering alternatives with %s whole",
      (composition) => {
        const binding = bindBody({
          [composition]: [{ $ref: "#/components/schemas/Tenant" }, QUEUE],
          properties: { name: { type: "string" } },
          required: ["name"],
          type: "object",
        });

        expect(binding.wholeBodyKey).toBe("body");
        expect(destinations(binding)).toEqual({ body: "body" });
        expect(binding.inputSchema.required).toEqual(["body"]);
        expect(binding.inputSchema.properties?.body).toMatchObject({
          [composition]: [{ $ref: "#/$defs/Tenant" }, QUEUE],
          properties: { name: { type: "string" } },
        });
        expect(binding.inputSchema.$defs).toHaveProperty("Tenant");
      },
    );

    it.each(["anyOf", "oneOf"])(
      "keeps an allOf body whole when a branch offers alternatives with %s",
      (composition) => {
        const binding = bindBody({
          allOf: [
            { $ref: "#/components/schemas/Tenant" },
            {
              [composition]: [{ required: ["a"] }, { required: ["b"] }],
              properties: { a: { type: "string" }, b: { type: "string" } },
              type: "object",
            },
          ],
        });

        expect(binding.wholeBodyKey).toBe("body");
      },
    );

    it.each(["anyOf", "oneOf"])(
      "still flattens an object with %s inside one of its properties",
      (composition) => {
        const field = {
          [composition]: [{ type: "string" }, { type: "integer" }],
        };
        const binding = bindBody({
          properties: { name: field },
          required: ["name"],
          type: "object",
        });

        expect(binding.wholeBodyKey).toBeUndefined();
        expect(destinations(binding)).toEqual({ name: "body" });
        expect(binding.inputSchema.properties?.name).toEqual(field);
      },
    );
  });

  it("exposes a non-object body as a single argument", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            requestBody: jsonBody({ items: { type: "string" }, type: "array" }),
          },
        },
      },
    });

    expect(binding.wholeBodyKey).toBe("body");
    expect(binding.inputSchema.properties?.body).toEqual({
      items: { type: "string" },
      type: "array",
    });
    expect(binding.inputSchema.required).toEqual(["body"]);
  });

  // The second shape is how a generator writes a record: zod-to-json-schema's
  // OpenAPI target puts an empty `properties` beside the value schema.
  it.each([
    { additionalProperties: { type: "string" }, type: "object" },
    {
      additionalProperties: { type: "string" },
      properties: {},
      type: "object",
    },
  ])("exposes a dictionary body as a single argument: %j", (schema) => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: { "/labels": { put: { requestBody: jsonBody(schema) } } },
    });

    expect(binding.wholeBodyKey).toBe("body");
    expect(binding.inputSchema.properties).toEqual({ body: schema });
    expect(binding.inputSchema.required).toEqual(["body"]);
  });

  // Flattened, the keys a body names became arguments of a tool that refuses
  // any other, so the keys it takes besides them could never be sent.
  it.each([
    ["a schema", { type: "string" }],
    ["true", true],
  ])(
    "keeps a body whole that takes keys besides those it names, with additionalProperties %s",
    (_label, additionalProperties) => {
      const schema = {
        additionalProperties,
        properties: { name: { type: "string" } },
        required: ["name"],
        type: "object",
      };
      const [{ binding }] = bind({
        openapi: "3.0.3",
        paths: { "/labels": { put: { requestBody: jsonBody(schema) } } },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({ body: schema });
      expect(binding.inputSchema.required).toEqual(["body"]);
    },
  );

  it.each([
    ["a schema", { type: "string" }],
    ["true", true],
  ])(
    "keeps a body whole that takes keys besides those it names, with unevaluatedProperties %s",
    (_label, unevaluatedProperties) => {
      const schema = {
        properties: { name: { type: "string" } },
        required: ["name"],
        type: "object",
        unevaluatedProperties,
      };
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: { "/labels": { put: { requestBody: jsonBody(schema) } } },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({ body: schema });
    },
  );

  it("keeps a body whole whose definition takes keys besides those it names", () => {
    const label = {
      additionalProperties: { type: "string" },
      properties: { name: { type: "string" } },
      type: "object",
    };
    const [{ binding }] = bind({
      components: { schemas: { Label: label } },
      openapi: "3.0.3",
      paths: {
        "/labels": {
          put: {
            requestBody: jsonBody({ $ref: "#/components/schemas/Label" }),
          },
        },
      },
    });

    expect(binding.wholeBodyKey).toBe("body");
    expect(binding.inputSchema.properties).toEqual({
      body: { $ref: "#/$defs/Label" },
    });
    expect(binding.inputSchema.$defs).toEqual({ Label: label });
  });

  it.each([
    ["leaves additionalProperties out", {}],
    ["sets additionalProperties to false", { additionalProperties: false }],
    ["gives patternProperties no pattern", { patternProperties: {} }],
    ["sets unevaluatedProperties to false", { unevaluatedProperties: false }],
    [
      "sets additionalProperties to false beside unevaluatedProperties",
      {
        additionalProperties: false,
        unevaluatedProperties: { type: "string" },
      },
    ],
  ])("flattens a body that names its keys and %s", (_label, closed) => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/labels": {
          put: {
            requestBody: jsonBody({
              ...closed,
              properties: { name: { type: "string" } },
              type: "object",
            }),
          },
        },
      },
    });

    expect(binding.wholeBodyKey).toBeUndefined();
    expect(binding.inputSchema.properties).toEqual({
      name: { type: "string" },
    });
  });

  it("flattens a body whose not holds one property alone", () => {
    const name = { not: { const: "" }, type: "string" };
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/labels": {
          put: {
            requestBody: jsonBody({ properties: { name }, type: "object" }),
          },
        },
      },
    });

    // The rule goes with the property, as its argument's own schema.
    expect(binding.wholeBodyKey).toBeUndefined();
    expect(binding.inputSchema.properties).toEqual({ name });
  });

  it("keeps a form body whole that takes keys besides those it names", () => {
    const schema = {
      additionalProperties: { type: "string" },
      properties: { name: { type: "string" } },
      type: "object",
    };
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/labels": {
          put: {
            requestBody: {
              content: { "application/x-www-form-urlencoded": { schema } },
            },
          },
        },
      },
    });

    expect(binding.wholeBodyKey).toBe("body");
    expect(binding.bodyEncoding?.kind).toBe("form");
    expect(binding.inputSchema.properties).toEqual({ body: schema });
  });

  // Flattened, the keys its patterns take had no argument to go in, and the
  // tool, which refuses any key it does not list, refused every call that sent
  // one.
  describe("a body that takes keys by pattern", () => {
    const widget = {
      patternProperties: { "^x-": { type: "integer" } },
      properties: { name: { type: "string" } },
      required: ["name"],
      type: "object",
    };

    it.each([
      ["on the body", widget],
      [
        "beside additionalProperties: false",
        { ...widget, additionalProperties: false },
      ],
      ["in an allOf branch", { allOf: [widget] }],
    ])("is kept whole when the pattern is %s", (_label, schema) => {
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: { "/widgets": { post: { requestBody: jsonBody(schema) } } },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({ body: schema });
    });

    it("is kept whole when the pattern is on the definition its $ref names", () => {
      const [{ binding }] = bind({
        components: { schemas: { Widget: widget } },
        openapi: "3.1.0",
        paths: {
          "/widgets": {
            post: {
              requestBody: jsonBody({ $ref: "#/components/schemas/Widget" }),
            },
          },
        },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({
        body: { $ref: "#/$defs/Widget" },
      });
      expect(binding.inputSchema.$defs).toEqual({ Widget: widget });
    });
  });

  // Flattened, a key only the rule names was refused, and a body that broke the
  // rule was sent.
  describe("a body with a rule that depends on what it holds", () => {
    const payment = {
      properties: { card: { type: "string" }, name: { type: "string" } },
      required: ["name"],
      type: "object",
    };
    const cvc = { properties: { cvc: { type: "string" } }, required: ["cvc"] };

    it.each([
      ["an if", { ...payment, if: { required: ["card"] }, then: cvc }],
      ["dependentSchemas", { ...payment, dependentSchemas: { card: cvc } }],
      [
        "a draft-07 dependencies schema",
        { ...payment, dependencies: { card: cvc } },
      ],
      [
        "a draft-07 dependencies list",
        { ...payment, dependencies: { card: ["name"] } },
      ],
      [
        "dependentRequired",
        { ...payment, dependentRequired: { card: ["name"] } },
      ],
      ["a not", { ...payment, not: { required: ["card", "name"] } }],
      [
        "an if in an allOf branch",
        { allOf: [{ ...payment, if: { required: ["card"] }, then: cvc }] },
      ],
    ])("is kept whole when it has %s", (_label, schema) => {
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: { "/payments": { post: { requestBody: jsonBody(schema) } } },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({ body: schema });
    });

    it.each([
      ["an empty dependentSchemas", { dependentSchemas: {} }],
      ["an empty dependentRequired", { dependentRequired: {} }],
      [
        "a dependentRequired list that names no key",
        { dependentRequired: { card: [] } },
      ],
      [
        "a draft-07 dependencies list that names no key",
        { dependencies: { card: [] } },
      ],
    ])("is flattened when it has %s", (_label, rules) => {
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: {
          "/payments": {
            post: { requestBody: jsonBody({ ...payment, ...rules }) },
          },
        },
      });

      expect(binding.wholeBodyKey).toBeUndefined();
      expect(Object.keys(binding.inputSchema.properties ?? {})).toEqual([
        "card",
        "name",
      ]);
    });
  });

  // Flattened, the limit was lost, and a body that must change at least one
  // field was sent as `{}` (fastmcp#753).
  describe("a body that limits how many keys it holds", () => {
    const user = {
      properties: { email: { type: "string" }, name: { type: "string" } },
      type: "object",
    };

    it.each([
      ["minProperties", { ...user, minProperties: 1 }],
      ["maxProperties", { ...user, maxProperties: 1 }],
      [
        "minProperties in an allOf branch",
        { allOf: [{ ...user, minProperties: 1 }] },
      ],
    ])("is kept whole when it has %s", (_label, schema) => {
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: { "/users/{id}": { patch: { requestBody: jsonBody(schema) } } },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({ body: schema });
    });

    it("is flattened when minProperties is 0, which limits nothing", () => {
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: {
          "/users/{id}": {
            patch: { requestBody: jsonBody({ ...user, minProperties: 0 }) },
          },
        },
      });

      expect(binding.wholeBodyKey).toBeUndefined();
      expect(Object.keys(binding.inputSchema.properties ?? {})).toEqual([
        "email",
        "name",
      ]);
    });
  });

  // Flattened, the rule was lost: a name it admits beyond the named
  // properties could not be sent, and with false a property was sent that the
  // API refuses (fastmcp#773).
  describe("a body that holds the names of its keys to a rule", () => {
    const lamp = {
      properties: { name: { type: "string" } },
      type: "object",
    };

    it.each([
      ["propertyNames: false", { ...lamp, propertyNames: false }],
      [
        "a propertyNames pattern",
        { ...lamp, propertyNames: { pattern: "^(name|x-[a-z]+)$" } },
      ],
      [
        "propertyNames in an allOf branch",
        { allOf: [{ ...lamp, propertyNames: { maxLength: 8 } }] },
      ],
    ])("is kept whole when it has %s", (_label, schema) => {
      const [{ binding }] = bind({
        openapi: "3.1.0",
        paths: { "/lamps": { post: { requestBody: jsonBody(schema) } } },
      });

      expect(binding.wholeBodyKey).toBe("body");
      expect(binding.inputSchema.properties).toEqual({ body: schema });
    });

    it.each([
      ["propertyNames: true", true],
      ["propertyNames: {}", {}],
    ])(
      "is flattened when it has %s, which admits every name",
      (_label, rule) => {
        const [{ binding }] = bind({
          openapi: "3.1.0",
          paths: {
            "/lamps": {
              post: { requestBody: jsonBody({ ...lamp, propertyNames: rule }) },
            },
          },
        });

        expect(binding.wholeBodyKey).toBeUndefined();
        expect(Object.keys(binding.inputSchema.properties ?? {})).toEqual([
          "name",
        ]);
      },
    );
  });

  it("keeps an object that declares no keys whole, so it can still be sent", () => {
    const schema = {
      additionalProperties: false,
      properties: {},
      type: "object",
    };
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: { "/touch": { post: { requestBody: jsonBody(schema) } } },
    });

    // Flattened into no arguments at all, a required `{}` could not be sent.
    expect(binding.wholeBodyKey).toBe("body");
    expect(binding.inputSchema.properties).toEqual({ body: schema });
  });

  it("ignores a body declared on a GET, which fetch cannot send", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/search": {
          get: {
            requestBody: jsonBody({
              properties: { q: { type: "string" } },
              type: "object",
            }),
          },
        },
      },
    });

    expect(binding.inputSchema.properties).toEqual({});
    expect(binding.bodyEncoding).toBeUndefined();
  });

  it("recognises a form-encoded body", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/token": {
          post: {
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  schema: {
                    properties: { grant_type: { type: "string" } },
                    type: "object",
                  },
                },
              },
            },
          },
        },
      },
    });

    expect(binding.bodyEncoding).toEqual({
      contentType: "application/x-www-form-urlencoded",
      kind: "form",
    });
    expect(Object.keys(binding.inputSchema.properties ?? {})).toEqual([
      "grant_type",
    ]);
  });

  it("says so in the description when the body cannot be modelled", () => {
    const [{ binding }] = bind({
      openapi: "3.0.3",
      paths: {
        "/upload": {
          post: {
            requestBody: {
              content: {
                "multipart/form-data": { schema: { type: "object" } },
              },
            },
          },
        },
      },
    });

    expect(binding.bodyEncoding).toBeUndefined();
    expect(binding.caveat).toMatch(
      /multipart\/form-data body, which this tool cannot construct/,
    );
  });

  // Without them, a field's array was repeated and its object bracketed
  // whatever the document said (fastmcp#692).
  it("records the form fields whose encoding joins their items", () => {
    const list = { items: { type: "string" }, type: "array" };
    const [{ binding }] = bind({
      openapi: "3.1.0",
      paths: {
        "/charges": {
          post: {
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    // A malformed rule is passed over.
                    broken: null,
                    color: { style: "pipeDelimited" },
                    created: { explode: true, style: "deepObject" },
                    id: { explode: false, style: "form" },
                    loud: { explode: true, style: "pipeDelimited" },
                    tags: { style: "form" },
                    words: { explode: false, style: "spaceDelimited" },
                  },
                  schema: {
                    properties: {
                      color: list,
                      created: { type: "object" },
                      id: list,
                      loud: list,
                      tags: list,
                      words: list,
                    },
                    type: "object",
                  },
                },
              },
            },
          },
        },
      },
    } as unknown as OpenApiDocument);

    expect(binding.bodyEncoding).toEqual({
      contentType: "application/x-www-form-urlencoded",
      deepObject: ["created"],
      delimited: {
        color: "pipeDelimited",
        id: "form",
        words: "spaceDelimited",
      },
      exploded: ["tags"],
      kind: "form",
    });
  });

  // Bracketed, as a field without an `encoding` is, such a field's object
  // went as `filter[active]=false` (fastmcp#694).
  it("records the form fields whose encoding explodes them in form style", () => {
    const [{ binding }] = bind({
      openapi: "3.1.0",
      paths: {
        "/charges": {
          post: {
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    both: { explode: true, style: "form" },
                    deep: { explode: true, style: "deepObject" },
                    explode: { explode: true },
                    // Enough for `style` and `explode` to take their defaults.
                    reserved: { allowReserved: true },
                    style: { style: "form" },
                    // None of them: the field is described by its
                    // `contentType` instead.
                    typed: { contentType: "text/plain" },
                  },
                  schema: { type: "object" },
                },
              },
            },
          },
        },
      },
    } as unknown as OpenApiDocument);

    expect(binding.bodyEncoding).toEqual({
      contentType: "application/x-www-form-urlencoded",
      deepObject: ["deep"],
      exploded: ["both", "explode", "reserved", "style"],
      kind: "form",
    });
  });

  // Bracketed, as a field without an `encoding` is, such a field's object
  // went as `address[city]=Oslo` to an API reading `address` as JSON
  // (fastmcp#735).
  it("records the form fields whose encoding gives them a JSON content type", () => {
    const [{ binding }] = bind({
      openapi: "3.1.0",
      paths: {
        "/customers": {
          post: {
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    address: { contentType: "application/json" },
                    // Any JSON type, in any case and with any parameters.
                    profile: {
                      contentType: "Application/Vnd.Api+JSON; charset=utf-8",
                    },
                    // A range is not a type a value can be sent as.
                    range: { contentType: "application/*+json" },
                    // OpenAPI ignores `contentType` beside any of these.
                    reserved: {
                      allowReserved: true,
                      contentType: "application/json",
                    },
                    styled: {
                      contentType: "application/json",
                      style: "deepObject",
                    },
                    text: { contentType: "text/plain" },
                  },
                  schema: { type: "object" },
                },
              },
            },
          },
        },
      },
    } as unknown as OpenApiDocument);

    expect(binding.bodyEncoding).toEqual({
      contentType: "application/x-www-form-urlencoded",
      deepObject: ["styled"],
      exploded: ["reserved"],
      json: ["address", "profile"],
      kind: "form",
    });
  });

  it("does not read an encoding beside a JSON body", () => {
    const [{ binding }] = bind({
      openapi: "3.1.0",
      paths: {
        "/charges": {
          post: {
            requestBody: {
              content: {
                "application/json": {
                  encoding: { id: { explode: false } },
                  schema: { properties: { id: { type: "array" } } },
                },
              },
            },
          },
        },
      },
    });

    expect(binding.bodyEncoding).toEqual({
      contentType: "application/json",
      kind: "json",
    });
  });

  const bindBody = (mediaType: string, schema: Record<string, unknown>) =>
    bind({
      openapi: "3.1.0",
      paths: {
        "/notes": {
          post: { requestBody: { content: { [mediaType]: { schema } } } },
        },
      },
    })[0].binding;

  // Compared as written, `Application/JSON` and a form with a charset were
  // neither, and the operation got no body argument.
  it.each([
    ["Application/JSON", "json"],
    ["application/merge-patch+json; charset=utf-8", "json"],
    ["application/x-www-form-urlencoded; charset=utf-8", "form"],
    ["Application/X-WWW-Form-URLEncoded", "form"],
  ])("reads %s as a %s body", (mediaType, kind) => {
    const binding = bindBody(mediaType, {
      properties: { text: { type: "string" } },
      type: "object",
    });

    expect(binding.bodyEncoding).toEqual({ contentType: mediaType, kind });
    expect(Object.keys(binding.inputSchema.properties ?? {})).toEqual(["text"]);
  });

  // Chosen as written, the range went out as the body's `Content-Type`.
  it.each([
    ["text/*", "text/plain"],
    ["Text/*; charset=utf-8", "text/plain; charset=utf-8"],
  ])("sends a %s body as %s", (mediaType, contentType) => {
    const binding = bindBody(mediaType, { type: "string" });

    expect(binding.bodyEncoding).toEqual({ contentType, kind: "text" });
  });

  it.each([
    ["application/*+xml", { type: "string" }],
    ["application/*+json", { type: "object" }],
    ["application/json-seq", { type: "object" }],
  ])("cannot construct a %s body", (mediaType, schema) => {
    const binding = bindBody(mediaType, schema);

    expect(binding.bodyEncoding).toBeUndefined();
    expect(binding.caveat).toContain(
      `${mediaType} body, which this tool cannot construct`,
    );
  });
});

describe("read-only properties", () => {
  const pet = {
    properties: {
      id: { readOnly: true, type: "integer" },
      name: { type: "string" },
    },
    required: ["id", "name"],
    type: "object",
  };

  /** One operation taking `body`, and one returning `Pet`. */
  const documentTaking = (body: Record<string, unknown>): OpenApiDocument => ({
    components: { schemas: { Pet: pet } },
    openapi: "3.0.3",
    paths: {
      "/pets": {
        get: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: { $ref: "#/components/schemas/Pet" },
                },
              },
            },
          },
        },
        post: { requestBody: jsonBody(body) },
      },
    },
  });

  const bindingFor = (document: OpenApiDocument, method: string) =>
    bind(document, true).find(({ route }) => route.method === method)!.binding;

  it.each([
    ["inline", pet],
    ["by $ref", { $ref: "#/components/schemas/Pet" }],
  ])("are not required by a flattened body described %s", (_, body) => {
    const { inputSchema } = bindingFor(documentTaking(body), "post");

    // OpenAPI: a `required` naming one "will take effect on the response
    // only". The property is still offered.
    expect(inputSchema.required).toEqual(["name"]);
    expect(inputSchema.properties).toHaveProperty("id");
  });

  it("are not required inside the definitions a body references", () => {
    const { inputSchema } = bindingFor(
      documentTaking({
        items: { $ref: "#/components/schemas/Pet" },
        type: "array",
      }),
      "post",
    );

    expect(inputSchema.$defs).toEqual({ Pet: { ...pet, required: ["name"] } });
  });

  it("are not required in an object nested inside the body", () => {
    const { inputSchema } = bindingFor(
      documentTaking({
        properties: { owner: { ...pet, example: pet } },
        type: "object",
      }),
      "post",
    );

    expect(inputSchema.properties?.owner).toEqual({
      ...pet,
      // Instance data, not a schema, so it is left as written.
      example: pet,
      required: ["name"],
    });
  });

  it("leave out the list when every name in it is read-only", () => {
    const { inputSchema } = bindingFor(
      documentTaking({
        properties: {
          owner: {
            properties: { id: { readOnly: true, type: "integer" } },
            required: ["id"],
            type: "object",
          },
        },
        type: "object",
      }),
      "post",
    );

    expect(inputSchema.properties?.owner).not.toHaveProperty("required");
  });

  it("stay required in the response, which carries them", () => {
    // Bound together, so both draw on one normalizer's definitions, which
    // building the input must not have edited.
    const bindings = bind(
      documentTaking({
        items: { $ref: "#/components/schemas/Pet" },
        type: "array",
      }),
      true,
    );
    const of = (method: string) =>
      bindings.find(({ route }) => route.method === method)!.binding;

    expect(of("post").inputSchema.$defs).toEqual({
      Pet: { ...pet, required: ["name"] },
    });
    expect(of("get").outputSchema?.$defs).toEqual({ Pet: pet });
  });
});

describe("write-only properties", () => {
  const user = {
    properties: {
      id: { type: "string" },
      password: { type: "string", writeOnly: true },
    },
    required: ["id", "password"],
    type: "object",
  };

  /** One operation taking `User`, and one returning `response`. */
  const bindUsers = (response: Record<string, unknown>) => {
    const bindings = bind(
      {
        components: { schemas: { User: user } },
        openapi: "3.0.3",
        paths: {
          "/users": {
            get: {
              responses: {
                "200": {
                  content: { "application/json": { schema: response } },
                },
              },
            },
            post: {
              requestBody: jsonBody({ $ref: "#/components/schemas/User" }),
            },
          },
        },
      },
      true,
    );

    return (method: string) =>
      bindings.find(({ route }) => route.method === method)!.binding;
  };

  it("are not required by a response described inline", () => {
    // OpenAPI: a `required` naming one takes effect "on the request only". A
    // response that, rightly, left `password` out failed validation.
    expect(bindUsers(user)("get").outputSchema).toEqual({
      ...user,
      required: ["id"],
    });
  });

  it("are not required inside the definitions a response references", () => {
    const of = bindUsers({ $ref: "#/components/schemas/User" });

    expect(of("get").outputSchema?.$defs).toEqual({
      User: { ...user, required: ["id"] },
    });
    // The request, flattened from the same definition, still requires it.
    expect(of("post").inputSchema.required).toEqual(["id", "password"]);
  });
});

// A document that shares a field flags it once, on its definition, rather than
// on every property that holds one.
describe("properties flagged on the definition they reference", () => {
  const schemas = {
    CreatedAt: { format: "date-time", readOnly: true, type: "string" },
    Loop: { allOf: [{ $ref: "#/components/schemas/Loop" }] },
    Password: { type: "string", writeOnly: true },
    Stamp: { $ref: "#/components/schemas/CreatedAt" },
    Widget: {
      properties: {
        createdAt: { $ref: "#/components/schemas/CreatedAt" },
        name: { type: "string" },
        password: { $ref: "#/components/schemas/Password" },
      },
      required: ["createdAt", "name", "password"],
      type: "object",
    },
  };

  /** One operation taking `body`, and one returning a `Widget`. */
  const bindWidgets = (body: Record<string, unknown>) => {
    const bindings = bind(
      {
        components: { schemas },
        openapi: "3.0.3",
        paths: {
          "/widgets": {
            get: {
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Widget" },
                    },
                  },
                },
              },
            },
            post: { requestBody: jsonBody(body) },
          },
        },
      },
      true,
    );

    return (method: string) =>
      bindings.find(({ route }) => route.method === method)!.binding;
  };

  it("are not required by a flattened body", () => {
    const { inputSchema } = bindWidgets({
      $ref: "#/components/schemas/Widget",
    })("post");

    expect(inputSchema.required).toEqual(["name", "password"]);
    expect(inputSchema.properties).toHaveProperty("createdAt");
  });

  it.each([
    [
      "from an allOf",
      {
        allOf: [{ $ref: "#/components/schemas/CreatedAt" }],
        description: "When it was made",
      },
    ],
    ["through another definition", { $ref: "#/components/schemas/Stamp" }],
  ])("are not required when referenced %s", (_, createdAt) => {
    const { inputSchema } = bindWidgets({
      properties: { createdAt, name: { type: "string" } },
      required: ["createdAt", "name"],
      type: "object",
    })("post");

    expect(inputSchema.required).toEqual(["name"]);
  });

  it("are not required inside the definitions a request or response references", () => {
    const of = bindWidgets({
      items: { $ref: "#/components/schemas/Widget" },
      type: "array",
    });

    expect(of("post").inputSchema.$defs).toMatchObject({
      Widget: { required: ["name", "password"] },
    });
    expect(of("get").outputSchema?.$defs).toMatchObject({
      Widget: { required: ["createdAt", "name"] },
    });
  });

  it("are looked for once in a definition that references itself", () => {
    const { inputSchema } = bindWidgets({
      properties: { loop: { $ref: "#/components/schemas/Loop" } },
      required: ["loop"],
      type: "object",
    })("post");

    expect(inputSchema.required).toEqual(["loop"]);
  });
});

// OpenAPI has a `required` naming a `readOnly` property take effect on the
// response only, and one naming a `writeOnly` property on the request only.
// A rule or branch that names them requires them too. Left there, a server-set
// `id` a `dependentRequired` rule named refused every call that did not invent
// one, and a `password` a `then` branch named failed every response that did
// not echo it (fastmcp#834).
describe("read-only and write-only properties a rule or branch requires", () => {
  const properties = {
    id: { readOnly: true, type: "string" },
    password: { type: "string", writeOnly: true },
    token: { type: "string" },
    user: { type: "string" },
  };

  type Seen = {
    allOf?: unknown[];
    properties?: Record<string, unknown>;
  } & Record<string, unknown>;

  /** `schema` as a request's body argument, and as a response. */
  const seen = (
    schema: Record<string, unknown>,
    schemas: Record<string, OpenApiSchema> = {},
  ) => {
    const bindings = bind(
      {
        components: { schemas },
        openapi: "3.1.0",
        paths: {
          "/accounts": {
            get: {
              responses: {
                "200": {
                  content: { "application/json": { schema } },
                },
              },
            },
            post: { requestBody: jsonBody(schema) },
          },
        },
      },
      true,
    );
    const of = (method: string) =>
      bindings.find(({ route }) => route.method === method)!.binding;

    return {
      request: of("post").inputSchema.properties?.body as Seen,
      response: of("get").outputSchema as Seen,
    };
  };

  it("are left out of dependentRequired and dependencies lists, then an empty list and keyword", () => {
    const { request, response } = seen({
      dependencies: { token: ["id"] },
      dependentRequired: { token: ["password"], user: ["id", "password"] },
      properties,
      type: "object",
    });

    expect(request).not.toHaveProperty("dependencies");
    expect(request.dependentRequired).toEqual({
      token: ["password"],
      user: ["password"],
    });
    expect(response.dependencies).toEqual({ token: ["id"] });
    expect(response.dependentRequired).toEqual({ user: ["id"] });
  });

  it("are left out of what a subschema applying to the same object requires", () => {
    const { request, response } = seen({
      // Each branch an object, as a response's output schema needs
      allOf: [{ required: ["id", "user"], type: "object" }],
      anyOf: [
        { required: ["id"], type: "object" },
        { required: ["token"], type: "object" },
      ],
      dependencies: { user: { required: ["password", "user"] } },
      dependentSchemas: { token: { required: ["id", "token"] } },
      else: { required: ["password"] },
      // Left as written: dropping a name there would make the condition, or
      // what it refuses, hold of other objects than the document says.
      if: { required: ["id", "password"] },
      not: { required: ["id", "password"] },
      properties: {
        ...properties,
        // Another object, whose `id` is its own
        owner: {
          properties: { id: { type: "string" } },
          required: ["id"],
          type: "object",
        },
      },
      then: { required: ["id", "password"] },
      type: "object",
    });

    expect(request).toMatchObject({
      allOf: [{ required: ["user"], type: "object" }],
      dependencies: { user: { required: ["password", "user"] } },
      dependentSchemas: { token: { required: ["token"] } },
      else: { required: ["password"] },
      if: { required: ["id", "password"] },
      not: { required: ["id", "password"] },
      then: { required: ["password"] },
    });
    expect(request.anyOf).toEqual([
      { type: "object" },
      { required: ["token"], type: "object" },
    ]);
    expect(request.properties?.owner).toHaveProperty("required", ["id"]);
    expect(response).toMatchObject({
      allOf: [{ required: ["id", "user"], type: "object" }],
      anyOf: [
        { required: ["id"], type: "object" },
        { required: ["token"], type: "object" },
      ],
      dependencies: { user: { required: ["user"] } },
      dependentSchemas: { token: { required: ["id", "token"] } },
      if: { required: ["id", "password"] },
      not: { required: ["id", "password"] },
      then: { required: ["id"] },
    });
    expect(response.else).toEqual({});
    expect(response.dependencies).toEqual({ user: { required: ["user"] } });
  });

  it("are left out when the object declares them in a definition it composes", () => {
    const { request, response } = seen(
      {
        allOf: [
          { $ref: "#/components/schemas/Account" },
          { required: ["id", "password", "user"], type: "object" },
        ],
        dependentRequired: { user: ["id", "password"] },
        required: ["id", "password", "user"],
        type: "object",
      },
      { Account: { properties, type: "object" } },
    );

    expect(request.allOf?.[1]).toEqual({
      required: ["password", "user"],
      type: "object",
    });
    expect(request.dependentRequired).toEqual({ user: ["password"] });
    expect(request.required).toEqual(["password", "user"]);
    expect(response.allOf?.[1]).toEqual({
      required: ["id", "user"],
      type: "object",
    });
    expect(response.dependentRequired).toEqual({ user: ["id"] });
    expect(response.required).toEqual(["id", "user"]);
  });

  it("stay in a request's oneOf branches, and leave a response's", () => {
    const branches = [
      { required: ["id"], type: "object" },
      { required: ["password"], type: "object" },
      { required: ["token"], type: "object" },
    ];
    const { request, response } = seen({
      oneOf: branches,
      properties,
      type: "object",
    });

    // Left requiring nothing, a branch would match every body, so one that
    // another branch matched would match two and be refused.
    expect(request.oneOf).toEqual(branches);
    // A response reads `oneOf` as `anyOf`, which any branch satisfies alone.
    expect(response.anyOf).toEqual([
      { required: ["id"], type: "object" },
      { type: "object" },
      { required: ["token"], type: "object" },
    ]);
  });
});

describe("output schemas", () => {
  const documentReturning = (
    schema: Record<string, unknown>,
  ): OpenApiDocument => ({
    openapi: "3.0.3",
    paths: {
      "/pets": {
        get: {
          responses: {
            "200": { content: { "application/json": { schema } } },
          },
        },
      },
    },
  });

  it("is absent unless asked for", () => {
    const [{ binding }] = bind(documentReturning({ type: "object" }));

    expect(binding.outputSchema).toBeUndefined();
  });

  it("declares an object response", () => {
    const [{ binding }] = bind(
      documentReturning({
        properties: { id: { type: "integer" } },
        type: "object",
      }),
      true,
    );

    expect(binding.outputSchema).toEqual({
      properties: { id: { type: "integer" } },
      type: "object",
    });
  });

  it("reads a JSON response's schema in any case and with any parameters", () => {
    const [{ binding }] = bind(
      {
        openapi: "3.0.3",
        paths: {
          "/pets": {
            get: {
              responses: {
                "200": {
                  content: {
                    "Application/JSON; charset=utf-8": {
                      schema: { type: "object" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      true,
    );

    expect(binding.outputSchema).toEqual({ type: "object" });
  });

  it("declines an array response, which structured content cannot carry", () => {
    const [{ binding }] = bind(
      documentReturning({ items: { type: "string" }, type: "array" }),
      true,
    );

    expect(binding.outputSchema).toBeUndefined();
  });

  it("follows a $ref to decide whether the response is an object", () => {
    const [{ binding }] = bind(
      {
        components: {
          schemas: { Pet: { properties: { id: {} }, type: "object" } },
        },
        openapi: "3.0.3",
        paths: {
          "/pets": {
            get: {
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Pet" },
                    },
                  },
                },
              },
            },
          },
        },
      },
      true,
    );

    expect(binding.outputSchema).toEqual({
      $defs: { Pet: { properties: { id: {} }, type: "object" } },
      $ref: "#/$defs/Pet",
      type: "object",
    });
  });

  /** An operation that declares `responses`, among them its successes. */
  const documentResponding = (
    responses: Record<string, OpenApiResponse>,
    schemas: Record<string, OpenApiSchema> = {},
  ): OpenApiDocument => ({
    components: { schemas },
    openapi: "3.0.3",
    paths: { "/jobs": { post: { responses } } },
  });

  const json = (schema: OpenApiSchema): OpenApiResponse => ({
    content: { "application/json": { schema } },
  });

  const requiring = (key: string): OpenApiSchema => ({
    properties: { [key]: { type: "string" } },
    required: [key],
    type: "object",
  });

  it("accepts any of the successes an operation declares", () => {
    // Declared from the 200 alone, a 202 answering with its own shape failed
    // validation, and the call was reported as an error.
    const [{ binding }] = bind(
      documentResponding({
        "200": json(requiring("id")),
        "202": json(requiring("jobId")),
        "404": json(requiring("message")),
      }),
      true,
    );

    expect(binding.outputSchema).toEqual({
      anyOf: [requiring("id"), requiring("jobId")],
      type: "object",
    });
  });

  it("counts the 2XX range as a success", () => {
    // Left out, a 202 answering with the range's shape was checked against the
    // 200's alone, and failed.
    const [{ binding }] = bind(
      documentResponding({
        "200": json(requiring("id")),
        "2XX": json(requiring("jobId")),
      }),
      true,
    );

    expect(binding.outputSchema).toEqual({
      anyOf: [requiring("id"), requiring("jobId")],
      type: "object",
    });
  });

  it("collects the definitions each alternative references", () => {
    const [{ binding }] = bind(
      documentResponding(
        {
          "200": json({ $ref: "#/components/schemas/Result" }),
          "202": json({ $ref: "#/components/schemas/Job" }),
        },
        { Job: requiring("jobId"), Result: requiring("id") },
      ),
      true,
    );

    expect(binding.outputSchema).toEqual({
      $defs: { Job: requiring("jobId"), Result: requiring("id") },
      anyOf: [{ $ref: "#/$defs/Result" }, { $ref: "#/$defs/Job" }],
      type: "object",
    });
  });

  it("declares a schema its successes share once", () => {
    const [{ binding }] = bind(
      documentResponding(
        {
          "200": json({ $ref: "#/components/schemas/Pet" }),
          "201": json({ $ref: "#/components/schemas/Pet" }),
        },
        { Pet: requiring("id") },
      ),
      true,
    );

    expect(binding.outputSchema).toEqual({
      $defs: { Pet: requiring("id") },
      $ref: "#/$defs/Pet",
      type: "object",
    });
  });

  it("accepts any of the JSON media types a success offers", () => {
    // The request asks for neither, so the server may answer in either.
    // Declared from the first alone, an answer in the other failed validation,
    // and the call was reported as an error.
    const [{ binding }] = bind(
      documentResponding({
        "200": {
          content: {
            // A range, which no answer is sent as.
            "application/*+json": {},
            "application/json": { schema: requiring("id") },
            "application/vnd.summary+json": { schema: requiring("count") },
            // Not JSON.
            "text/plain": { schema: { type: "string" } },
          },
        },
      }),
      true,
    );

    expect(binding.outputSchema).toEqual({
      anyOf: [requiring("id"), requiring("count")],
      type: "object",
    });
  });

  it("declares a schema a success's media types share once", () => {
    const map = { schema: { $ref: "#/components/schemas/Map" } };
    const [{ binding }] = bind(
      documentResponding(
        {
          "200": {
            content: {
              "application/geo+json": map,
              "application/vnd.map+json": map,
            },
          },
        },
        { Map: requiring("features") },
      ),
      true,
    );

    expect(binding.outputSchema).toEqual({
      $defs: { Map: requiring("features") },
      $ref: "#/$defs/Map",
      type: "object",
    });
  });

  it.each<[string, { schema?: OpenApiSchema }]>([
    ["an array", { schema: { items: { type: "string" }, type: "array" } }],
    ["declared without a schema", {}],
  ])(
    "declines when another of a success's JSON media types is %s",
    (_, mediaType) => {
      const [{ binding }] = bind(
        documentResponding({
          "200": {
            content: {
              "application/json": { schema: requiring("id") },
              "application/vnd.list+json": mediaType,
            },
          },
        }),
        true,
      );

      expect(binding.outputSchema).toBeUndefined();
    },
  );

  it.each<[string, string, OpenApiResponse]>([
    ["an empty 204", "204", {}],
    ["an empty 2XX range", "2XX", {}],
    ["an array", "202", json({ items: { type: "string" }, type: "array" })],
    [
      "a text/plain body",
      "202",
      { content: { "text/plain": { schema: { type: "string" } } } },
    ],
  ])(
    "declines when another success is %s, which structured content cannot carry",
    (_, status, response) => {
      const [{ binding }] = bind(
        documentResponding({
          "200": json(requiring("id")),
          [status]: response,
        }),
        true,
      );

      expect(binding.outputSchema).toBeUndefined();
    },
  );

  /**
   * A document whose `Root` component reaches `total - 1` others, which is how
   * a large document's schemas relate: one root, the rest pulled in
   * transitively. `Root` counts toward the total, so the response schema
   * collects exactly `total` definitions.
   */
  const documentReferencing = (
    total: number,
    withRequestBody = false,
  ): OpenApiDocument => {
    const parts = total - 1;
    const schemas: Record<string, OpenApiSchema> = {
      Root: {
        properties: Object.fromEntries(
          Array.from({ length: parts }, (_, index) => [
            `field${index}`,
            { $ref: `#/components/schemas/Part${index}` },
          ]),
        ),
        type: "object",
      },
    };

    for (let index = 0; index < parts; index++) {
      schemas[`Part${index}`] = { properties: { id: {} }, type: "object" };
    }

    return {
      components: { schemas },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            ...(withRequestBody
              ? {
                  requestBody: jsonBody({
                    properties: {
                      payload: { $ref: "#/components/schemas/Root" },
                    },
                    type: "object",
                  }),
                }
              : {}),
            responses: {
              "200": {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Root" },
                  },
                },
              },
            },
          },
        },
      },
    };
  };

  it("keeps a response schema that stays within the definition cap", () => {
    const [{ binding }] = bind(documentReferencing(100), true);

    expect(Object.keys(binding.outputSchema?.$defs ?? {})).toHaveLength(100);
  });

  it("drops a response schema that pulls in more definitions than the cap", () => {
    // Every tool's schema travels in one `tools/list`, so a runaway schema is
    // dropped rather than truncated: dangling `$ref`s would break the others.
    const [{ binding }] = bind(documentReferencing(101), true);

    expect(binding.outputSchema).toBeUndefined();
  });

  describe("a response that offers alternatives with oneOf", () => {
    const pet = (flag: string): OpenApiSchema => ({
      properties: { [flag]: { type: "boolean" }, petType: { type: "string" } },
      required: ["petType"],
      type: "object",
    });

    // Each branch requires only the discriminator, so a dog that barks is a
    // cat as well, and `oneOf` failed the answer.
    it("reads it as anyOf, without the discriminator that needs oneOf", () => {
      const [{ binding }] = bind(
        documentResponding(
          {
            "200": json({
              discriminator: { propertyName: "petType" },
              oneOf: [
                { $ref: "#/components/schemas/Cat" },
                { $ref: "#/components/schemas/Dog" },
              ],
            }),
          },
          { Cat: pet("meows"), Dog: pet("barks") },
        ),
        true,
      );

      expect(binding.outputSchema).toEqual({
        $defs: { Cat: pet("meows"), Dog: pet("barks") },
        anyOf: [{ $ref: "#/$defs/Cat" }, { $ref: "#/$defs/Dog" }],
        type: "object",
      });
    });

    it("reads one nested in a property, or in a definition, as anyOf too", () => {
      const [{ binding }] = bind(
        documentResponding(
          {
            "200": json({
              properties: {
                favourite: { $ref: "#/components/schemas/Pet" },
                first: {
                  oneOf: [
                    { $ref: "#/components/schemas/Cat" },
                    { $ref: "#/components/schemas/Dog" },
                  ],
                },
              },
              type: "object",
            }),
          },
          {
            Cat: pet("meows"),
            Dog: pet("barks"),
            Pet: {
              oneOf: [
                { $ref: "#/components/schemas/Cat" },
                { $ref: "#/components/schemas/Dog" },
              ],
            },
          },
        ),
        true,
      );

      const either = {
        anyOf: [{ $ref: "#/$defs/Cat" }, { $ref: "#/$defs/Dog" }],
      };

      expect(binding.outputSchema?.properties).toEqual({
        favourite: { $ref: "#/$defs/Pet" },
        first: either,
      });
      expect(binding.outputSchema?.$defs).toMatchObject({ Pet: either });
    });

    it("keeps an anyOf beside it, requiring both", () => {
      const [{ binding }] = bind(
        documentResponding({
          "200": json({
            anyOf: [requiring("id"), requiring("uuid")],
            oneOf: [requiring("cat"), requiring("dog")],
            type: "object",
          }),
        }),
        true,
      );

      expect(binding.outputSchema).toEqual({
        allOf: [{ anyOf: [requiring("cat"), requiring("dog")] }],
        anyOf: [requiring("id"), requiring("uuid")],
        type: "object",
      });
    });
  });

  it("leaves the input schema alone however many definitions it pulls in", () => {
    const [{ binding }] = bind(documentReferencing(101, true), true);

    // The cap is a policy about what is safe to drop, and only a response
    // schema is: dropping an input schema would leave the tool uncallable.
    expect(Object.keys(binding.inputSchema.$defs ?? {})).toHaveLength(101);
    expect(binding.outputSchema).toBeUndefined();
  });
});

describe("route extraction", () => {
  it("resolves a shared parameter and lets the operation override it", () => {
    const [{ route }] = bind({
      components: {
        parameters: {
          Limit: { in: "query", name: "limit", schema: { type: "integer" } },
        },
      },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          get: {
            parameters: [
              { in: "query", name: "limit", schema: { type: "string" } },
            ],
          },
          parameters: [{ $ref: "#/components/parameters/Limit" }],
        },
      },
    });

    expect(route.parameters).toEqual([
      { in: "query", name: "limit", schema: { type: "string" } },
    ]);
  });

  it("keeps a path-level parameter the operation does not shadow", () => {
    const [{ route }] = bind({
      openapi: "3.0.3",
      paths: {
        "/pets/{petId}": {
          get: { parameters: [{ in: "query", name: "verbose" }] },
          parameters: [{ in: "path", name: "petId" }],
        },
      },
    });

    expect(route.parameters.map((parameter) => parameter.name)).toEqual([
      "petId",
      "verbose",
    ]);
  });
});
