import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

import type { ViteMCP } from "../ViteMCP.js";
import type {
  OpenApiDocument,
  OpenApiRequestBody,
  OpenApiResponse,
  OpenApiServer,
} from "./types.js";

import { jsonSchemaAdapter } from "../jsonSchemaAdapter.js";
import { resolveBaseUrl } from "./executeRequest.js";
import { fromOpenAPI } from "./fromOpenAPI.js";

type Call = { body?: string; headers: Headers; method: string; url: URL };

type FromOpenAPIOptions = Parameters<typeof fromOpenAPI>[0];

/**
 * Builds a server from `document` whose generated tools record what they would
 * have sent instead of sending it, and connects a real MCP client to it — so
 * these assertions run through argument validation and the wire format rather
 * than around them.
 */
const withRecordedCalls = async (
  document: OpenApiDocument,
  options: Omit<FromOpenAPIOptions, "spec"> = {},
  respond: () => Response = () =>
    new Response("{}", { headers: { "content-type": "application/json" } }),
) => {
  const calls: Call[] = [];

  const server = (await fromOpenAPI({
    ...options,
    fetch: async (input, init) => {
      calls.push({
        body: typeof init?.body === "string" ? init.body : undefined,
        headers: new Headers(init?.headers),
        method: init?.method ?? "GET",
        url: new URL(String(input)),
      });

      init?.signal?.throwIfAborted();

      return respond();
    },
    spec: document as Record<string, unknown>,
  })) as ViteMCP;

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return { calls, client };
};

const petstore: OpenApiDocument = {
  info: { title: "Pets", version: "1.0.0" },
  openapi: "3.0.3",
  paths: {
    "/pets/{petId}": {
      get: {
        operationId: "getPet",
        parameters: [
          { in: "path", name: "petId", schema: { type: "integer" } },
          {
            explode: false,
            in: "query",
            name: "fields",
            schema: { items: { type: "string" }, type: "array" },
          },
          { in: "header", name: "X-Trace", schema: { type: "string" } },
          { in: "cookie", name: "session", schema: { type: "string" } },
        ],
      },
    },
  },
  servers: [{ url: "https://api.example.test/v1" }],
};

/** Shaped after the form-encoded APIs that accept nested bodies. */
const formBodySpec: OpenApiDocument = {
  info: { title: "Payments", version: "1.0.0" },
  openapi: "3.0.3",
  paths: {
    "/charges": {
      post: {
        operationId: "createCharge",
        requestBody: {
          content: {
            "application/x-www-form-urlencoded": {
              schema: {
                properties: {
                  amount: { type: "integer" },
                  expand: { items: { type: "string" }, type: "array" },
                  items: {
                    items: {
                      properties: { price: { type: "string" } },
                      type: "object",
                    },
                    type: "array",
                  },
                  metadata: { type: "object" },
                },
                type: "object",
              },
            },
          },
        },
      },
    },
  },
  servers: [{ url: "https://api.example.test" }],
};

describe("building the request", () => {
  it.each(["3.0.3", "3.1.0"])(
    "sends a body without the read-only properties its schema lists as required (OpenAPI %s)",
    async (openapi) => {
      const pet = {
        properties: {
          id: { readOnly: true, type: "integer" },
          name: { type: "string" },
        },
        required: ["id", "name"],
        type: "object",
      };
      const { calls, client } = await withRecordedCalls({
        components: { schemas: { Pet: pet } },
        info: { title: "Pets", version: "1.0.0" },
        openapi,
        paths: {
          "/pets": {
            post: {
              operationId: "createPet",
              requestBody: {
                content: {
                  "application/json": {
                    schema: { $ref: "#/components/schemas/Pet" },
                  },
                },
                required: true,
              },
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });

      const created = await client.callTool({
        arguments: { name: "Rex" },
        name: "createPet",
      });
      const unnamed = await client.callTool({
        arguments: {},
        name: "createPet",
      });

      // The server assigns `id`; refused without one, the call never left.
      expect(created.isError).toBeFalsy();
      expect(calls.map((call) => call.body)).toEqual(['{"name":"Rex"}']);
      // `name` is still the caller's to give.
      expect(unnamed.isError).toBe(true);
    },
  );

  it("sends a body without a required property whose definition is read-only", async () => {
    const { calls, client } = await withRecordedCalls({
      components: {
        schemas: { CreatedAt: { readOnly: true, type: "string" } },
      },
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            operationId: "createPet",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      createdAt: { $ref: "#/components/schemas/CreatedAt" },
                      name: { type: "string" },
                    },
                    required: ["createdAt", "name"],
                    type: "object",
                  },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const created = await client.callTool({
      arguments: { name: "Rex" },
      name: "createPet",
    });

    expect(created.isError).toBeFalsy();
    expect(calls.map((call) => call.body)).toEqual(['{"name":"Rex"}']);
  });

  // Written inline, the object required `subtotal`, which the server computes,
  // and a call could not be made without inventing one; through a `$ref` it
  // already could (fastmcp#804).
  it.each([
    {
      expected: "?line%5Bquantity%5D=2",
      label: "a deepObject",
      parameter: { explode: true, style: "deepObject" },
    },
    {
      expected: "?line=%7B%22quantity%22%3A2%7D",
      label: "JSON content",
      parameter: {},
    },
  ])(
    "sends $label query parameter without a required property its inline schema marks read-only",
    async ({ expected, label, parameter }) => {
      const line = {
        properties: {
          quantity: { type: "integer" },
          subtotal: { readOnly: true, type: "number" },
        },
        required: ["quantity", "subtotal"],
        type: "object",
      };
      const { calls, client } = await withRecordedCalls({
        info: { title: "Quotes", version: "1.0.0" },
        openapi: "3.0.3",
        paths: {
          "/quote": {
            get: {
              operationId: "quote",
              parameters: [
                {
                  ...parameter,
                  ...(label === "JSON content"
                    ? { content: { "application/json": { schema: line } } }
                    : { schema: line }),
                  in: "query",
                  name: "line",
                  required: true,
                },
              ],
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });

      const sent = await client.callTool({
        arguments: { line: { quantity: 2 } },
        name: "quote",
      });
      const refused = await client.callTool({
        arguments: { line: {} },
        name: "quote",
      });

      expect(sent.isError).toBeFalsy();
      expect(refused.isError).toBe(true);
      expect(calls.map((call) => call.url.search)).toEqual([expected]);
    },
  );

  it("routes each argument to the location its parameter names", async () => {
    const { calls, client } = await withRecordedCalls(petstore);

    await client.callTool({
      arguments: {
        fields: ["name", "tag"],
        petId: 7,
        session: "s1",
        "X-Trace": "abc",
      },
      name: "getPet",
    });

    expect(calls[0].url.toString()).toBe(
      "https://api.example.test/v1/pets/7?fields=name,tag",
    );
    expect(calls[0].headers.get("x-trace")).toBe("abc");
    expect(calls[0].headers.get("cookie")).toBe("session=s1");
    expect(calls[0].method).toBe("GET");
  });

  // Taken as a string, as every parameter without a `schema` was, a JSON
  // parameter refused the object it carries, and took JSON only as text the
  // model had to write itself (fastmcp#559, fastmcp#690).
  it("sends a parameter given as JSON content as one JSON text, wherever it goes", async () => {
    const json = (mediaType: string) => ({
      [mediaType]: { schema: { $ref: "#/components/schemas/Filter" } },
    });
    const { calls, client } = await withRecordedCalls({
      components: {
        schemas: {
          Filter: {
            properties: { status: { type: "string" } },
            type: "object",
          },
        },
      },
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/pets/{selector}": {
          get: {
            operationId: "listPets",
            parameters: [
              {
                content: json("application/json"),
                in: "query",
                name: "filter",
              },
              {
                content: json("application/vnd.api+json"),
                in: "header",
                name: "X-Filter",
              },
              {
                content: json("application/json"),
                in: "cookie",
                name: "prefs",
              },
              {
                content: json("application/json"),
                in: "path",
                name: "selector",
                required: true,
              },
            ],
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });
    const value = { status: "sold out" };

    const result = await client.callTool({
      arguments: {
        filter: value,
        prefs: value,
        selector: value,
        "X-Filter": value,
      },
      name: "listPets",
    });
    const text = await client.callTool({
      arguments: { filter: JSON.stringify(value), selector: value },
      name: "listPets",
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0].url.pathname).toBe(
      "/pets/%7B%22status%22%3A%22sold%20out%22%7D",
    );
    expect(calls[0].url.search).toBe(
      "?filter=%7B%22status%22%3A%22sold%20out%22%7D",
    );
    expect(calls[0].headers.get("x-filter")).toBe('{"status":"sold out"}');
    expect(calls[0].headers.get("cookie")).toBe(
      "prefs={%22status%22:%22sold%20out%22}",
    );
    // The argument takes the media type's schema, so JSON written out as text
    // is refused rather than sent as a string inside the JSON.
    expect(text.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  // `Headers` refused a character past U+00FF, and sent one past U+007F as a
  // byte no JSON reader takes for it (fastmcp#793).
  it.each([
    {
      given: (filter: object) => filter,
      label: "given as JSON content",
      parameter: {
        content: {
          "application/json": {
            schema: { $ref: "#/components/schemas/Filter" },
          },
        },
      },
    },
    {
      given: (filter: object) => [filter],
      label: "of objects",
      parameter: {
        schema: {
          items: { $ref: "#/components/schemas/Filter" },
          type: "array",
        },
      },
    },
  ])(
    "sends JSON text in a header $label as ASCII that reads back as it was",
    async ({ given, parameter }) => {
      const { calls, client } = await withRecordedCalls({
        components: {
          schemas: {
            Filter: {
              properties: {
                city: { type: "string" },
                label: { type: "string" },
              },
              type: "object",
            },
          },
        },
        info: { title: "Items", version: "1.0.0" },
        openapi: "3.1.0",
        paths: {
          "/items": {
            get: {
              operationId: "listItems",
              parameters: [{ ...parameter, in: "header", name: "X-Filter" }],
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });
      const filter = { city: "東京", label: "café 📈" };

      const result = await client.callTool({
        arguments: { "X-Filter": given(filter) },
        name: "listItems",
      });
      const sent = calls[0]?.headers.get("x-filter") ?? "";

      expect(result.isError).toBeFalsy();
      expect(sent).toMatch(/^[\x20-\x7E]+$/);
      expect(JSON.parse(sent)).toEqual(filter);
    },
  );

  // Encoded with the commas inside the items, the commas between them could
  // not be told apart: `fields=x%2Cy%2Cz` (fastmcp#691).
  it("leaves the commas between unexploded query items as they are", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/pets": {
          get: {
            operationId: "listPets",
            parameters: [
              {
                explode: false,
                in: "query",
                name: "fields",
                schema: { items: { type: "string" }, type: "array" },
              },
              {
                explode: false,
                in: "query",
                name: "color",
                schema: {
                  additionalProperties: { type: "string" },
                  type: "object",
                },
              },
            ],
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const result = await client.callTool({
      arguments: { color: { "a,b": "c" }, fields: ["x,y", "z"] },
      name: "listPets",
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0].url.search).toBe("?color=a%2Cb,c&fields=x%2Cy,z");
  });

  it("keeps the server's own path prefix", async () => {
    const { calls, client } = await withRecordedCalls(petstore);

    await client.callTool({ arguments: { petId: 1 }, name: "getPet" });

    expect(calls[0].url.pathname).toBe("/v1/pets/1");
  });

  // Resolved against the server URL with a `/` added to its end, a query or
  // fragment there took the `/`: the path replaced the last segment of the
  // server's, and the query was dropped (fastmcp#673).
  describe("a server URL with a query or fragment", () => {
    const resourceGroups = (server: OpenApiServer): OpenApiDocument => ({
      info: { title: "Resources", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/resourceGroups/{name}": {
          get: {
            operationId: "getResourceGroup",
            parameters: [
              {
                in: "path",
                name: "name",
                required: true,
                schema: { type: "string" },
              },
              { in: "query", name: "top", schema: { type: "integer" } },
            ],
          },
        },
      },
      servers: [server],
    });

    it.each<[string, OpenApiServer, string]>([
      [
        "a query",
        {
          url: "https://management.azure.com/subscriptions/abc?api-version=2021-04-01",
        },
        "https://management.azure.com/subscriptions/abc/resourceGroups/prod?api-version=2021-04-01&top=5",
      ],
      [
        "a query after a trailing slash",
        { url: "https://api.example.test/v1/?x=1" },
        "https://api.example.test/v1/resourceGroups/prod?x=1&top=5",
      ],
      [
        "a query and no path",
        { url: "https://api.example.test?x=1" },
        "https://api.example.test/resourceGroups/prod?x=1&top=5",
      ],
      [
        "a query that ends in a slash",
        { url: "https://api.example.test/v1?next=/" },
        "https://api.example.test/v1/resourceGroups/prod?next=/&top=5",
      ],
      [
        "a query naming a parameter the operation takes too",
        { url: "https://api.example.test/v1?top=1" },
        "https://api.example.test/v1/resourceGroups/prod?top=1&top=5",
      ],
      [
        "a query a server variable supplies",
        {
          url: "https://api.example.test/{root}",
          variables: { root: { default: "v1?x=1" } },
        },
        "https://api.example.test/v1/resourceGroups/prod?x=1&top=5",
      ],
      [
        "a fragment",
        { url: "https://api.example.test/v1#frag" },
        "https://api.example.test/v1/resourceGroups/prod?top=5",
      ],
    ])("appends the path to it when it has %s", async (_, server, expected) => {
      const { calls, client } = await withRecordedCalls(resourceGroups(server));

      const result = await client.callTool({
        arguments: { name: "prod", top: 5 },
        name: "getResourceGroup",
      });

      expect(result.isError).toBeFalsy();
      expect(calls[0].url.toString()).toBe(expected);
    });

    it("appends the path to a baseUrl with a query", async () => {
      const { calls, client } = await withRecordedCalls(
        resourceGroups({ url: "https://api.example.test" }),
        { baseUrl: "https://staging.example.test/v2?api-version=1" },
      );

      await client.callTool({
        arguments: { name: "prod" },
        name: "getResourceGroup",
      });

      expect(calls[0].url.toString()).toBe(
        "https://staging.example.test/v2/resourceGroups/prod?api-version=1",
      );
    });

    it("lets the configured query replace a parameter it names", async () => {
      const { calls, client } = await withRecordedCalls(
        resourceGroups({
          url: "https://api.example.test/v1?key=placeholder&x=1",
        }),
        { query: { key: "configured" } },
      );

      await client.callTool({
        arguments: { name: "prod", top: 5 },
        name: "getResourceGroup",
      });

      expect(calls[0].url.toString()).toBe(
        "https://api.example.test/v1/resourceGroups/prod?x=1&top=5&key=configured",
      );
    });
  });

  // An API with one endpoint for every action names it in the path's query,
  // which the call's replaced (fastmcp#781).
  describe("a path with a query of its own", () => {
    const actions = (path: string, server: string): OpenApiDocument => ({
      info: { title: "Users", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        [path]: {
          get: {
            operationId: "describeUsers",
            parameters: [
              ...(path.includes("{kind}")
                ? [
                    {
                      in: "path" as const,
                      name: "kind",
                      required: true,
                      schema: { type: "string" },
                    },
                  ]
                : []),
              { in: "query", name: "limit", schema: { type: "integer" } },
            ],
          },
        },
      },
      servers: [{ url: server }],
    });

    it.each([
      {
        args: {},
        expected: "https://api.example.test/v1/?Action=DescribeUsers",
        label: "alone",
        path: "/?Action=DescribeUsers",
        server: "https://api.example.test/v1",
      },
      {
        args: { limit: 5 },
        expected: "https://api.example.test/v1/?Action=DescribeUsers&limit=5",
        label: "before a query parameter",
        path: "/?Action=DescribeUsers",
        server: "https://api.example.test/v1",
      },
      {
        args: { limit: 5 },
        expected:
          "https://api.example.test/v1/?key=1&Action=DescribeUsers&limit=5",
        label: "after a server query",
        path: "/?Action=DescribeUsers",
        server: "https://api.example.test/v1?key=1",
      },
      {
        args: { kind: "a&b" },
        expected: "https://api.example.test/v1/pets?kind=a%26b",
        label: "with a path parameter in it",
        path: "/pets?kind={kind}#list",
        server: "https://api.example.test/v1",
      },
    ])("keeps it, $label", async ({ args, expected, path, server }) => {
      const { calls, client } = await withRecordedCalls(actions(path, server));

      const result = await client.callTool({
        arguments: args,
        name: "describeUsers",
      });

      expect(result.isError).toBeFalsy();
      expect(calls[0].url.toString()).toBe(expected);
    });

    it("lets the configured query replace a parameter it names", async () => {
      const { calls, client } = await withRecordedCalls(
        actions(
          "/?Action=DescribeUsers&key=placeholder",
          "https://api.example.test/v1",
        ),
        { query: { key: "configured" } },
      );

      await client.callTool({ arguments: {}, name: "describeUsers" });

      expect(calls[0].url.toString()).toBe(
        "https://api.example.test/v1/?Action=DescribeUsers&key=configured",
      );
    });
  });

  // Resolved as a relative reference, `documents:analyzeEntities` read as a
  // scheme, and the call went to that instead of the API.
  it("appends a path whose first segment holds a colon", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Language", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/documents:analyzeEntities": {
          post: { operationId: "analyzeEntities" },
        },
      },
      servers: [{ url: "https://language.example.test/v1" }],
    });

    await client.callTool({ arguments: {}, name: "analyzeEntities" });

    expect(calls[0].url.toString()).toBe(
      "https://language.example.test/v1/documents:analyzeEntities",
    );
  });

  // Box's document writes one to tell apart operations that share a path.
  it.each([
    [
      "https://api.box.test/2.0",
      "https://api.box.test/2.0/files/12?fields=shared_link",
    ],
    [
      "https://api.box.test/2.0?x=1",
      "https://api.box.test/2.0/files/12?x=1&fields=shared_link",
    ],
  ])(
    "leaves a fragment the path declares off the request, on %s",
    async (url, expected) => {
      const { calls, client } = await withRecordedCalls({
        info: { title: "Box", version: "1.0.0" },
        openapi: "3.0.3",
        paths: {
          "/files/{file_id}#get_shared_link": {
            get: {
              operationId: "getSharedLink",
              parameters: [
                {
                  in: "path",
                  name: "file_id",
                  required: true,
                  schema: { type: "string" },
                },
                { in: "query", name: "fields", schema: { type: "string" } },
              ],
            },
          },
        },
        servers: [{ url }],
      });

      await client.callTool({
        arguments: { fields: "shared_link", file_id: "12" },
        name: "getSharedLink",
      });

      expect(calls[0].url.toString()).toBe(expected);
    },
  );

  it("takes one argument for a header the operation and its path item both declare", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          get: {
            operationId: "listPets",
            parameters: [
              {
                in: "header",
                name: "x-api-version",
                required: true,
                schema: { type: "string" },
              },
            ],
          },
          parameters: [
            {
              in: "header",
              name: "X-Api-Version",
              required: true,
              schema: { type: "string" },
            },
          ],
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });
    const { tools } = await client.listTools();

    const result = await client.callTool({
      arguments: { "x-api-version": "2" },
      name: "listPets",
    });

    expect(Object.keys(tools[0].inputSchema.properties ?? {})).toEqual([
      "x-api-version",
    ]);
    expect(result.isError).toBeFalsy();
    expect(calls[0].headers.get("x-api-version")).toBe("2");
  });

  it("lets configured headers win over a same-named header parameter", async () => {
    // A model that can be talked into supplying its own `X-Trace` must not be
    // able to displace a credential the server was configured with.
    const { calls, client } = await withRecordedCalls(petstore, {
      headers: { "X-Trace": "server-owned" },
    });

    await client.callTool({
      arguments: { petId: 1, "X-Trace": "model-supplied" },
      name: "getPet",
    });

    expect(calls[0].headers.get("x-trace")).toBe("server-owned");
  });

  it("resolves headers per request, from the caller's own auth", async () => {
    const { calls, client } = await withRecordedCalls(petstore, {
      headers: (context) => ({
        authorization: `Bearer ${String(context.auth?.token ?? "anonymous")}`,
      }),
    });

    await client.callTool({ arguments: { petId: 1 }, name: "getPet" });

    expect(calls[0].headers.get("authorization")).toBe("Bearer anonymous");
  });

  it("appends configured query parameters, replacing a colliding one", async () => {
    const { calls, client } = await withRecordedCalls(petstore, {
      query: { fields: "server-owned" },
    });

    await client.callTool({
      arguments: { fields: ["name"], petId: 1 },
      name: "getPet",
    });

    expect(calls[0].url.searchParams.getAll("fields")).toEqual([
      "server-owned",
    ]);
  });

  it("cannot be walked out of the path by an argument", async () => {
    const { calls, client } = await withRecordedCalls({
      ...petstore,
      paths: {
        "/pets/{petId}": {
          get: {
            operationId: "getPet",
            parameters: [
              { in: "path", name: "petId", schema: { type: "string" } },
            ],
          },
        },
      },
    });

    await client.callTool({
      arguments: { petId: "../../admin" },
      name: "getPet",
    });

    expect(calls[0].url.pathname).toBe("/v1/pets/..%2F..%2Fadmin");
  });

  // Encoding leaves dots alone, and a URL resolves these segments as steps
  // through the path rather than sending them.
  describe("a path segment of . or ..", () => {
    // One string parameter per placeholder in `path`.
    const specFor = (path: string): OpenApiDocument => ({
      ...petstore,
      paths: {
        [path]: {
          get: {
            operationId: "getPet",
            parameters: [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
              in: "path" as const,
              name,
              schema: { type: "string" },
            })),
          },
        },
      },
    });

    it("is refused when an argument makes it, rather than sent somewhere else", async () => {
      const { calls, client } = await withRecordedCalls(
        specFor("/pets/{petId}/profile"),
      );

      // Sent, `..` would have requested `/v1/profile` and `.`
      // `/v1/pets/profile`.
      for (const petId of ["..", "."]) {
        const result = await client.callTool({
          arguments: { petId },
          name: "getPet",
        });

        expect(result.isError).toBe(true);
        expect(result.content).toEqual([
          {
            text: `GET /pets/{petId}/profile cannot be called with a path segment of "${petId}": a URL resolves it as a step through the path, so the request would reach a different endpoint.`,
            type: "text",
          },
        ]);
      }

      expect(calls).toEqual([]);
    });

    it("is refused at the front of the path, where it would leave the server's prefix", async () => {
      const { calls, client } = await withRecordedCalls(specFor("/{petId}"));

      // Sent, this would have requested `https://api.example.test/`.
      const result = await client.callTool({
        arguments: { petId: ".." },
        name: "getPet",
      });

      expect(result.isError).toBe(true);
      expect(calls).toEqual([]);
    });

    it("is refused when it takes more than one argument to make", async () => {
      const { calls, client } = await withRecordedCalls(
        specFor("/pets/{petId}.{format}"),
      );

      const result = await client.callTool({
        arguments: { format: "", petId: "" },
        name: "getPet",
      });

      expect(result.isError).toBe(true);
      expect(calls).toEqual([]);
    });

    it("is not made by a value that merely contains dots", async () => {
      const { calls, client } = await withRecordedCalls(
        specFor("/pets/{petId}/profile"),
      );

      for (const petId of ["...", ".hidden", "v1.2", "%2e%2e"]) {
        await client.callTool({ arguments: { petId }, name: "getPet" });
      }

      expect(calls.map((call) => call.url.pathname)).toEqual([
        "/v1/pets/.../profile",
        "/v1/pets/.hidden/profile",
        "/v1/pets/v1.2/profile",
        "/v1/pets/%252e%252e/profile",
      ]);
    });

    it("is left alone when the document writes it itself", async () => {
      const { calls, client } = await withRecordedCalls(
        specFor("/pets/./{petId}"),
      );

      await client.callTool({ arguments: { petId: "7" }, name: "getPet" });

      expect(calls[0].url.pathname).toBe("/v1/pets/7");
    });

    // Taken whole, `..#get_shared_link` was no dot segment, though the URL
    // resolved the `..` as one: `/files/{petId}#get_shared_link` requested
    // `/v1/`, and `/items/{petId}?Action=Describe` `/v1/?Action=Describe`
    // (fastmcp#838).
    it.each([
      "/files/{petId}#get_shared_link",
      "/items/{petId}?Action=Describe",
    ])(
      "is refused before a query or fragment the document writes, in %s",
      async (path) => {
        const { calls, client } = await withRecordedCalls(specFor(path));

        for (const petId of ["..", "."]) {
          const result = await client.callTool({
            arguments: { petId },
            name: "getPet",
          });

          expect(result.isError).toBe(true);
        }

        expect(calls).toEqual([]);
      },
    );

    // One the document writes let a value make one in any other segment too:
    // `/pets/./{petId}` with `.` requested `/v1/pets/`, and `/pets/../{petId}`
    // with `..` climbed out of `/v1` (fastmcp#838).
    it.each([
      { path: "/pets/./{petId}", petId: "." },
      { path: "/pets/../{petId}", petId: ".." },
      { path: "/pets/../{petId}", petId: "." },
    ])(
      "is refused in a segment other than the one $path writes it in, for $petId",
      async ({ path, petId }) => {
        const { calls, client } = await withRecordedCalls(specFor(path));

        const result = await client.callTool({
          arguments: { petId },
          name: "getPet",
        });

        expect(result.isError).toBe(true);
        expect(calls).toEqual([]);
      },
    );

    it("is left alone when the document writes it itself before a fragment", async () => {
      const { calls, client } = await withRecordedCalls(
        specFor("/pets/{petId}/.#profile"),
      );

      await client.callTool({ arguments: { petId: "7" }, name: "getPet" });

      expect(calls[0].url.pathname).toBe("/v1/pets/7/");
    });
  });

  it("refuses a path placeholder the document declares no parameter for", async () => {
    const { calls, client } = await withRecordedCalls({
      ...petstore,
      paths: { "/pets/{petId}": { get: { operationId: "getPet" } } },
    });

    const result = await client.callTool({ arguments: {}, name: "getPet" });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        text: "GET /pets/{petId} cannot be called: the OpenAPI document declares no path parameter for {petId}.",
        type: "text",
      },
    ]);
    // Sent, it would have gone to a literal `/v1/pets/%7BpetId%7D`.
    expect(calls).toEqual([]);
  });

  it("writes a matrix parameter's name into the path as it is spelled", async () => {
    // Matrix style puts the name in the path unencoded, and substituted as a
    // replacement string, `$$` arrived as `$`.
    const { calls, client } = await withRecordedCalls({
      ...petstore,
      paths: {
        "/items/{$$}": {
          get: {
            operationId: "getItem",
            parameters: [
              {
                in: "path",
                name: "$$",
                schema: { type: "string" },
                style: "matrix",
              },
            ],
          },
        },
      },
    });

    await client.callTool({ arguments: { $$: "x" }, name: "getItem" });

    expect(calls[0].url.pathname).toBe("/v1/items/;$$=x");
  });

  it("cannot be made to set a second cookie by an argument", async () => {
    const { calls, client } = await withRecordedCalls(petstore);

    await client.callTool({
      arguments: { petId: 1, session: "abc; admin=true" },
      name: "getPet",
    });

    // One cookie with an odd value, not two cookies. `=` stays as it is, since
    // base64 cookie values end in it.
    expect(calls[0].headers.get("cookie")).toBe("session=abc%3B%20admin=true");
  });

  // `Headers` refused a character past U+00FF, failing the call, and sent one
  // past U+007F as a byte that is not UTF-8.
  it.each([
    ["東京", "%E6%9D%B1%E4%BA%AC"],
    ["café 📈", "caf%C3%A9%20%F0%9F%93%88"],
    ["a\uD83Db", "a%EF%BF%BDb"],
  ])(
    "percent-encodes a cookie's characters past ASCII as UTF-8 (%s)",
    async (session, expected) => {
      const { calls, client } = await withRecordedCalls(petstore);

      const result = await client.callTool({
        arguments: { petId: 1, session },
        name: "getPet",
      });

      expect(result.isError).toBeFalsy();
      expect(calls[0].headers.get("cookie")).toBe(`session=${expected}`);
    },
  );

  // `nullable: true` and `type: [..., "null"]` both let the argument be
  // `null`. The query already left it out; the header and the cookie were sent
  // as `x-trace: null` and `session=null`.
  it.each([
    ["3.0.3", { nullable: true, type: "string" }],
    ["3.1.0", { type: ["string", "null"] }],
  ])(
    "leaves out a null query, header or cookie parameter (OpenAPI %s)",
    async (openapi, nullable) => {
      const { calls, client } = await withRecordedCalls({
        info: { title: "Pets", version: "1.0.0" },
        openapi,
        paths: {
          "/pets": {
            get: {
              operationId: "listPets",
              parameters: [
                { in: "query", name: "limit", schema: { type: "integer" } },
                { in: "query", name: "status", schema: nullable },
                { in: "header", name: "X-Trace", schema: nullable },
                { in: "cookie", name: "session", schema: nullable },
                { in: "cookie", name: "theme", schema: { type: "string" } },
              ],
            },
          },
        },
        servers: [{ url: "https://api.example.test/v1" }],
      });

      const result = await client.callTool({
        arguments: {
          limit: 10,
          session: null,
          status: null,
          theme: "dark",
          "X-Trace": null,
        },
        name: "listPets",
      });

      expect(result.isError).toBeFalsy();
      expect(calls[0].url.toString()).toBe(
        "https://api.example.test/v1/pets?limit=10",
      );
      expect(calls[0].headers.has("x-trace")).toBe(false);
      // The cookie beside it is still sent.
      expect(calls[0].headers.get("cookie")).toBe("theme=dark");
    },
  );

  it("leaves out the null members of a query, header or cookie array or object", async () => {
    const list = { items: { type: ["string", "null"] }, type: "array" };
    const { calls, client } = await withRecordedCalls({
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/pets": {
          get: {
            operationId: "listPets",
            parameters: [
              {
                in: "query",
                name: "age",
                schema: {
                  additionalProperties: { type: ["integer", "null"] },
                  type: "object",
                },
                style: "deepObject",
              },
              { in: "query", name: "ids", schema: list },
              { in: "cookie", name: "prefs", schema: list },
              { in: "header", name: "X-Tags", schema: list },
            ],
          },
        },
      },
      servers: [{ url: "https://api.example.test/v1" }],
    });

    const result = await client.callTool({
      arguments: {
        age: { gte: 1, lte: null },
        ids: ["a", null, "b"],
        prefs: [null, "dark"],
        "X-Tags": ["x", null],
      },
      name: "listPets",
    });

    expect(result.isError).toBeFalsy();
    expect(decodeURIComponent(calls[0].url.search)).toBe(
      "?age[gte]=1&ids=a&ids=b",
    );
    expect(calls[0].headers.get("x-tags")).toBe("x");
    expect(calls[0].headers.get("cookie")).toBe("prefs=dark");
  });

  // A cookie is in `form` style unless the document says otherwise, whose
  // `explode` defaults to true. Serialized as a header was, every array and
  // object went as one cookie, the commas between its items escaped with any
  // inside them, and an empty one went as `color=` (fastmcp#681).
  it.each<[string, Record<string, unknown>, unknown, null | string]>([
    ["an array", {}, ["blue", "x,y"], "color=blue; color=x%2Cy"],
    [
      "an array with explode: false",
      { explode: false },
      ["blue", "x,y"],
      "color=blue,x%2Cy",
    ],
    ["an object", {}, { G: 200, R: 100 }, "G=200; R=100"],
    [
      "an object with explode: false",
      { explode: false },
      { G: 200, R: 100 },
      "color=G,200,R,100",
    ],
    ["an object whose key holds =", {}, { "a=b": 1 }, "a%3Db=1"],
    [
      "an array in OpenAPI 3.2's cookie style",
      { style: "cookie" },
      ["blue", "black"],
      "color=blue; color=black",
    ],
    ["an empty array", {}, [], null],
    ["an empty object", {}, {}, null],
  ])(
    "sends %s as the cookies its style says",
    async (_, serialization, color, expected) => {
      const { calls, client } = await withRecordedCalls({
        info: { title: "Paint", version: "1.0.0" },
        openapi: "3.1.0",
        paths: {
          "/paint": {
            get: {
              operationId: "paint",
              parameters: [
                {
                  in: "cookie",
                  name: "color",
                  schema: Array.isArray(color)
                    ? { items: { type: "string" }, type: "array" }
                    : {
                        additionalProperties: { type: "integer" },
                        type: "object",
                      },
                  ...serialization,
                },
              ],
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });

      const result = await client.callTool({
        arguments: { color },
        name: "paint",
      });

      expect(result.isError).toBeFalsy();
      expect(calls[0].headers.get("cookie")).toBe(expected);
    },
  );

  it("delivers every argument when a suffixed name was already taken", async () => {
    // `id__query` is the document's own query parameter and `id__path` its own
    // body property, so the suffixes for the colliding `id`s move aside. Had
    // they landed on those names, the path parameter would have no argument of
    // its own and `{id}` would go out unsubstituted.
    const { calls, client } = await withRecordedCalls({
      info: { title: "Items", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/items/{id}": {
          post: {
            operationId: "updateItem",
            parameters: [
              { in: "path", name: "id", schema: { type: "string" } },
              { in: "query", name: "id", schema: { type: "string" } },
              { in: "header", name: "id", schema: { type: "string" } },
              { in: "cookie", name: "id", schema: { type: "string" } },
              { in: "query", name: "id__query", schema: { type: "integer" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    properties: { id__path: { type: "integer" } },
                    type: "object",
                  },
                },
              },
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const result = await client.callTool({
      arguments: {
        id__cookie: "cookie-value",
        id__header: "header-value",
        id__path: 31,
        id__path_2: "path-value",
        id__query: 17,
        id__query_2: "query-value",
      },
      name: "updateItem",
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0].url.pathname).toBe("/items/path-value");
    expect(Object.fromEntries(calls[0].url.searchParams)).toEqual({
      id: "query-value",
      id__query: "17",
    });
    expect(calls[0].headers.get("id")).toBe("header-value");
    expect(calls[0].headers.get("cookie")).toBe("id=cookie-value");
    expect(calls[0].body).toBe('{"id__path":31}');
  });

  it("sends a parameter and a body property called __proto__ by that name", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Items", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/items": {
          post: {
            operationId: "addItem",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    properties: { ["__proto__"]: { type: "string" } },
                    type: "object",
                  },
                },
              },
            },
          },
        },
        "/items/{__proto__}": {
          get: {
            operationId: "getItem",
            parameters: [
              { in: "path", name: "__proto__", schema: { type: "string" } },
            ],
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    await client.callTool({
      arguments: { __proto____path: "path-value" },
      name: "getItem",
    });
    await client.callTool({
      arguments: { __proto____body: "body-value" },
      name: "addItem",
    });

    expect(calls[0].url.pathname).toBe("/items/path-value");
    // Assigned on an ordinary object, `__proto__` set no property, and the
    // request went out with no body at all.
    expect(calls[1].body).toBe('{"__proto__":"body-value"}');
  });

  it("sends a JSON body assembled from the flattened arguments", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            operationId: "addPet",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      name: { type: "string" },
                      tag: { type: "string" },
                    },
                    required: ["name"],
                    type: "object",
                  },
                },
              },
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    await client.callTool({
      arguments: { name: "Rex", tag: "dog" },
      name: "addPet",
    });

    expect(calls[0].method).toBe("POST");
    expect(calls[0].headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0].body ?? "")).toEqual({
      name: "Rex",
      tag: "dog",
    });
  });

  // An update body is typically all optional properties, so a call can fill
  // none of them — and a server that requires the body refuses a request that
  // arrives without one.
  describe("a required body no argument fills", () => {
    const updateUser = (
      requestBody: OpenApiRequestBody,
      openapi = "3.0.3",
    ): OpenApiDocument => ({
      components: {
        schemas: {
          UserUpdate: {
            properties: { email: { type: "string" }, name: { type: "string" } },
            type: "object",
          },
        },
      },
      info: { title: "Users", version: "1.0.0" },
      openapi,
      paths: {
        "/users/{id}": {
          patch: {
            operationId: "updateUser",
            parameters: [
              { in: "path", name: "id", schema: { type: "string" } },
            ],
            requestBody,
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const userUpdate = {
      "application/json": {
        schema: { $ref: "#/components/schemas/UserUpdate" },
      },
    };

    it.each(["3.0.3", "3.1.0"])(
      "is sent as {} (OpenAPI %s)",
      async (openapi) => {
        const { calls, client } = await withRecordedCalls(
          updateUser({ content: userUpdate, required: true }, openapi),
        );

        const sent = await client.callTool({
          arguments: { id: "42" },
          name: "updateUser",
        });

        expect(sent.isError).toBeFalsy();
        expect(calls[0].method).toBe("PATCH");
        expect(calls[0].url.pathname).toBe("/users/42");
        expect(calls[0].headers.get("content-type")).toBe("application/json");
        expect(calls[0].body).toBe("{}");
      },
    );

    it("is sent as {} when the document gives it no schema", async () => {
      const { calls, client } = await withRecordedCalls(
        updateUser({ content: { "application/json": {} }, required: true }),
      );

      await client.callTool({ arguments: { id: "42" }, name: "updateUser" });

      expect(calls[0].headers.get("content-type")).toBe("application/json");
      expect(calls[0].body).toBe("{}");
    });

    // A form goes out empty the same way. Left out, it took its media type
    // with it, so a server that reads the form it requires had none to read.
    it.each([
      ["3.0.3", { schema: { $ref: "#/components/schemas/UserUpdate" } }],
      ["3.1.0", { schema: { $ref: "#/components/schemas/UserUpdate" } }],
      ["3.0.3 with no schema", {}],
    ])("is sent as an empty form (OpenAPI %s)", async (version, media) => {
      const { calls, client } = await withRecordedCalls(
        updateUser(
          {
            content: { "application/x-www-form-urlencoded": media },
            required: true,
          },
          version.split(" ")[0],
        ),
      );

      const sent = await client.callTool({
        arguments: { id: "42" },
        name: "updateUser",
      });

      expect(sent.isError).toBeFalsy();
      expect(calls[0].headers.get("content-type")).toBe(
        "application/x-www-form-urlencoded",
      );
      expect(calls[0].body).toBe("");
    });

    it("is left out when the operation does not require it", async () => {
      const { calls, client } = await withRecordedCalls(
        updateUser({ content: userUpdate }),
      );

      await client.callTool({ arguments: { id: "42" }, name: "updateUser" });

      expect(calls[0].headers.has("content-type")).toBe(false);
      expect(calls[0].body).toBeUndefined();
    });
  });

  // JSON Schema lets an object require a key it gives no schema, which then
  // takes any value. Flattened, such a key was no argument of the tool, whose
  // schema takes no other, so a body the API requires it in could not be sent
  // at all (fastmcp#828).
  describe("a body that requires a key it does not describe", () => {
    const event = {
      properties: { topic: { type: "string" } },
      required: ["topic", "payload"],
      type: "object",
    };

    const sendEvent = (schema: Record<string, unknown>): OpenApiDocument => ({
      components: { schemas: { Event: event } },
      info: { title: "Events", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/events": {
          post: {
            operationId: "sendEvent",
            requestBody: {
              content: { "application/json": { schema } },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    it.each([
      { label: "in place", schema: event },
      { label: "by reference", schema: { $ref: "#/components/schemas/Event" } },
    ])("takes it as an argument of any value, $label", async ({ schema }) => {
      const { calls, client } = await withRecordedCalls(sendEvent(schema));

      const sent = await client.callTool({
        arguments: { payload: { count: 2 }, topic: "orders" },
        name: "sendEvent",
      });

      expect(sent.isError).toBeFalsy();
      expect(JSON.parse(calls[0].body!)).toEqual({
        payload: { count: 2 },
        topic: "orders",
      });
    });

    it("still requires it", async () => {
      const { calls, client } = await withRecordedCalls(sendEvent(event));

      const refused = await client.callTool({
        arguments: { topic: "orders" },
        name: "sendEvent",
      });

      expect(refused.isError).toBe(true);
      expect(calls).toEqual([]);
    });
  });

  // An empty `properties` beside `additionalProperties` is how generators
  // write a dictionary. Flattened, it left the tool no argument to carry the
  // body in — only the query parameter that happens to share its name.
  it("sends a dictionary body whose schema declares an empty properties map", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Labels", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/labels": {
          post: {
            operationId: "setLabels",
            parameters: [
              { in: "query", name: "body", schema: { type: "string" } },
            ],
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    additionalProperties: { type: "string" },
                    properties: {},
                    type: "object",
                  },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const sent = await client.callTool({
      arguments: {
        body: { environment: "staging", team: "infra" },
        body__query: "preview",
      },
      name: "setLabels",
    });

    expect(sent.isError).toBeFalsy();
    expect(calls[0].url.search).toBe("?body=preview");
    expect(calls[0].headers.get("content-type")).toBe("application/json");
    expect(JSON.parse(calls[0].body ?? "")).toEqual({
      environment: "staging",
      team: "infra",
    });

    // Still validated as the dictionary it is, before any request is made.
    const wrongValue = await client.callTool({
      arguments: { body: { team: 42 } },
      name: "setLabels",
    });

    expect(wrongValue.isError).toBe(true);
    expect(calls).toHaveLength(1);
  });

  // A body that names some keys and takes others besides. Its named keys were
  // flattened into arguments of a tool that refuses any other, so the others
  // were refused before anything was sent.
  describe("a body that takes keys besides those it names", () => {
    const label = {
      additionalProperties: { type: "string" },
      properties: { name: { type: "string" } },
      required: ["name"],
      type: "object",
    };

    it.each([
      ["3.0.3", "inline", label],
      ["3.1.0", "inline", label],
      ["3.0.3", "referenced", { $ref: "#/components/schemas/Label" }],
      ["3.1.0", "referenced", { $ref: "#/components/schemas/Label" }],
    ])(
      "is sent whole, its other keys too (OpenAPI %s, %s)",
      async (openapi, _label, schema) => {
        const { calls, client } = await withRecordedCalls({
          components: { schemas: { Label: label } },
          info: { title: "Labels", version: "1.0.0" },
          openapi,
          paths: {
            "/labels": {
              post: {
                operationId: "createLabel",
                requestBody: {
                  content: { "application/json": { schema } },
                  required: true,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });

        const sent = await client.callTool({
          arguments: { body: { color: "red", name: "bug" } },
          name: "createLabel",
        });

        expect(sent.isError).toBeFalsy();
        expect(JSON.parse(calls[0].body ?? "")).toEqual({
          color: "red",
          name: "bug",
        });

        // The named keys and the others are each held to their own schema.
        for (const body of [{ color: 1, name: "bug" }, { color: "red" }]) {
          const refused = await client.callTool({
            arguments: { body },
            name: "createLabel",
          });

          expect(refused.isError).toBe(true);
        }

        expect(calls).toHaveLength(1);
      },
    );

    const gadget = {
      properties: { name: { type: "string" } },
      required: ["name"],
      type: "object",
      unevaluatedProperties: { type: "string" },
    };

    it.each([
      ["inline", gadget],
      ["referenced", { $ref: "#/components/schemas/Gadget" }],
    ])(
      "is sent whole, its other keys too, with unevaluatedProperties (%s)",
      async (_label, schema) => {
        const { calls, client } = await withRecordedCalls({
          components: { schemas: { Gadget: gadget } },
          info: { title: "Gadgets", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/gadgets": {
              post: {
                operationId: "createGadget",
                requestBody: {
                  content: { "application/json": { schema } },
                  required: true,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });
        const { tools } = await client.listTools();
        // What `tools/list` advertises takes them too, so a client that checks
        // a call against it sends them.
        const advertised = jsonSchemaAdapter(tools[0].inputSchema)["~standard"];

        for (const [body, valid] of [
          [{ name: "lamp", sku: "a1" }, true],
          [{ name: "lamp" }, true],
          [{ name: "lamp", sku: 1 }, false],
        ] as const) {
          const result = await client.callTool({
            arguments: { body },
            name: "createGadget",
          });

          expect(result.isError ?? false).toBe(!valid);
          expect(
            (await advertised.validate({ body })).issues === undefined,
          ).toBe(valid);
        }

        expect(calls.map((call) => JSON.parse(call.body ?? ""))).toEqual([
          { name: "lamp", sku: "a1" },
          { name: "lamp" },
        ]);
      },
    );

    // Flattened, a name the rule admits beyond the named properties could not
    // be sent, and with false a property was sent that the API refuses
    // (fastmcp#773).
    it.each([
      {
        cases: [
          [{ name: "lamp", "x-color": "blue" }, true],
          [{ color: "blue", name: "lamp" }, false],
        ] as const,
        propertyNames: { pattern: "^(name|x-[a-z]+)$" },
      },
      {
        cases: [
          [{}, true],
          [{ name: "lamp" }, false],
        ] as const,
        propertyNames: false,
      },
    ])(
      "is sent whole, held to propertyNames $propertyNames",
      async ({ cases, propertyNames }) => {
        const { calls, client } = await withRecordedCalls({
          info: { title: "Lamps", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/lamps": {
              post: {
                operationId: "createLamp",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        properties: { name: { type: "string" } },
                        propertyNames,
                        type: "object",
                      },
                    },
                  },
                  required: true,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });

        for (const [body, valid] of cases) {
          const result = await client.callTool({
            arguments: { body },
            name: "createLamp",
          });

          expect(result.isError ?? false).toBe(!valid);
        }

        expect(calls.map((call) => JSON.parse(call.body ?? ""))).toEqual(
          cases.filter(([, valid]) => valid).map(([body]) => body),
        );
      },
    );

    it("is sent whole when it takes any other key", async () => {
      const { calls, client } = await withRecordedCalls({
        info: { title: "Notes", version: "1.0.0" },
        openapi: "3.1.0",
        paths: {
          "/notes": {
            post: {
              operationId: "createNote",
              requestBody: {
                content: {
                  "application/json": {
                    schema: {
                      additionalProperties: true,
                      properties: { title: { type: "string" } },
                      type: "object",
                    },
                  },
                },
              },
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });

      const sent = await client.callTool({
        arguments: { body: { pinned: true, title: "Groceries" } },
        name: "createNote",
      });

      expect(sent.isError).toBeFalsy();
      expect(JSON.parse(calls[0].body ?? "")).toEqual({
        pinned: true,
        title: "Groceries",
      });
    });

    // Flattened, no argument sent no body at all, and null could not be sent
    // (fastmcp#790).
    const lamp = {
      properties: { name: { type: "string" } },
      required: ["name"],
      type: "object",
    };

    it.each([
      {
        label: "nullable",
        openapi: "3.0.3",
        required: false,
        schema: { ...lamp, nullable: true },
      },
      {
        label: "nullable",
        openapi: "3.0.3",
        required: true,
        schema: { ...lamp, nullable: true },
      },
      {
        label: "null in its type",
        openapi: "3.1.0",
        required: false,
        schema: { ...lamp, type: ["object", "null"] },
      },
      {
        label: "null in its type",
        openapi: "3.1.0",
        required: true,
        schema: { ...lamp, type: ["object", "null"] },
      },
      {
        label: "a reference to a nullable one",
        openapi: "3.0.3",
        required: true,
        schema: { $ref: "#/components/schemas/Lamp" },
      },
    ])(
      "tells null from no body for one that is $label (OpenAPI $openapi, required: $required)",
      async ({ openapi, required, schema }) => {
        const { calls, client } = await withRecordedCalls({
          components: {
            schemas: { Lamp: { ...lamp, nullable: true } },
          },
          info: { title: "Lamps", version: "1.0.0" },
          openapi,
          paths: {
            "/lamps": {
              post: {
                operationId: "createLamp",
                requestBody: {
                  content: { "application/json": { schema } },
                  required,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });
        const { tools } = await client.listTools();
        const advertised = jsonSchemaAdapter(tools[0].inputSchema)["~standard"];

        for (const { args, sent, valid } of [
          { args: { body: null }, sent: "null", valid: true },
          {
            args: { body: { name: "lamp" } },
            sent: '{"name":"lamp"}',
            valid: true,
          },
          { args: { body: {} }, valid: false },
          { args: {}, sent: undefined, valid: !required },
        ]) {
          calls.length = 0;

          const result = await client.callTool({
            arguments: args,
            name: "createLamp",
          });

          expect(result.isError ?? false, JSON.stringify(args)).toBe(!valid);
          expect((await advertised.validate(args)).issues === undefined).toBe(
            valid,
          );
          expect(calls.map((call) => call.body)).toEqual(valid ? [sent] : []);
        }
      },
    );

    it("is form-encoded whole when the document declares a form", async () => {
      const { calls, client } = await withRecordedCalls({
        info: { title: "Labels", version: "1.0.0" },
        openapi: "3.0.3",
        paths: {
          "/labels": {
            post: {
              operationId: "createLabel",
              requestBody: {
                content: {
                  "application/x-www-form-urlencoded": { schema: label },
                },
                required: true,
              },
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });

      const sent = await client.callTool({
        arguments: { body: { color: "red", name: "bug" } },
        name: "createLabel",
      });

      expect(sent.isError).toBeFalsy();
      expect(calls[0].headers.get("content-type")).toBe(
        "application/x-www-form-urlencoded",
      );
      expect(new URLSearchParams(calls[0].body)).toEqual(
        new URLSearchParams({ color: "red", name: "bug" }),
      );
    });

    // What was not an object was sent as text of its own: a string as
    // written, past the encoding its fields have, and null as `null`
    // (fastmcp#786).
    it.each([
      { base: {}, label: "no type", openapi: "3.1.0", sibling: {} },
      {
        base: { type: ["object", "null"] },
        label: "null allowed",
        openapi: "3.1.0",
        sibling: {},
      },
      {
        base: {},
        label: "a nullable reference",
        openapi: "3.0.3",
        sibling: { nullable: true },
      },
    ])(
      "takes only an object for a form body kept whole, with $label",
      async ({ base, openapi, sibling }) => {
        const { calls, client } = await withRecordedCalls({
          components: {
            schemas: {
              Base: {
                properties: { id: { type: "string" } },
                required: ["id"],
                ...base,
              },
            },
          },
          info: { title: "Widgets", version: "1.0.0" },
          openapi,
          paths: {
            "/widgets": {
              post: {
                operationId: "createWidget",
                requestBody: {
                  content: {
                    "application/x-www-form-urlencoded": {
                      schema: {
                        $ref: "#/components/schemas/Base",
                        minProperties: 1,
                        ...sibling,
                      },
                    },
                  },
                  required: true,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });

        for (const body of ["id=W1&label=lamp", ["W1"], 1, null]) {
          const refused = await client.callTool({
            arguments: { body },
            name: "createWidget",
          });

          expect(refused.isError, JSON.stringify(body)).toBe(true);
        }

        expect(calls).toEqual([]);

        const sent = await client.callTool({
          arguments: { body: { id: "W1", label: "lamp" } },
          name: "createWidget",
        });

        expect(sent.isError).toBeFalsy();
        expect(calls[0].body).toBe("id=W1&label=lamp");
      },
    );

    const widget = {
      patternProperties: { "^x-": { type: "integer" } },
      properties: { name: { type: "string" } },
      required: ["name"],
    };

    it.each([
      ["inline", { ...widget, type: "object" }, true],
      ["referenced", { $ref: "#/components/schemas/Widget" }, true],
      ["nullable", { ...widget, type: ["object", "null"] }, true],
      ["untyped", widget, true],
      [
        "closed to any other key",
        { ...widget, additionalProperties: false, type: "object" },
        false,
      ],
    ])(
      "is sent whole when patternProperties takes them (%s)",
      async (_label, schema, takesUnmatched) => {
        const { calls, client } = await withRecordedCalls({
          components: { schemas: { Widget: { ...widget, type: "object" } } },
          info: { title: "Widgets", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/widgets": {
              post: {
                operationId: "createWidget",
                requestBody: {
                  content: { "application/json": { schema } },
                  required: true,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });

        const sent = await client.callTool({
          arguments: { body: { name: "lamp", "x-stock": 5 } },
          name: "createWidget",
        });

        expect(sent.isError).toBeFalsy();
        expect(JSON.parse(calls[0].body ?? "")).toEqual({
          name: "lamp",
          "x-stock": 5,
        });

        // A key a pattern takes is held to the pattern's schema, and a named
        // one to its own.
        for (const body of [
          { name: "lamp", "x-stock": "five" },
          { "x-stock": 5 },
        ]) {
          const refused = await client.callTool({
            arguments: { body },
            name: "createWidget",
          });

          expect(refused.isError).toBe(true);
        }

        // A key neither takes is the document's to allow or refuse.
        const unmatched = await client.callTool({
          arguments: { body: { name: "lamp", other: 5 } },
          name: "createWidget",
        });

        expect(Boolean(unmatched.isError)).toBe(!takesUnmatched);
        expect(calls).toHaveLength(takesUnmatched ? 2 : 1);
      },
    );
  });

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
        { ...payment, dependencies: { card: ["cvc"] } },
      ],
      [
        "dependentRequired",
        { ...payment, dependentRequired: { card: ["cvc"] } },
      ],
      [
        "dependentRequired naming a key it lists",
        {
          ...payment,
          dependentRequired: { card: ["cvc"] },
          properties: { ...payment.properties, cvc: { type: "string" } },
        },
      ],
      ["a $ref to dependentSchemas", { $ref: "#/components/schemas/Payment" }],
    ])("is sent whole and held to it, with %s", async (_label, schema) => {
      const { calls, client } = await withRecordedCalls({
        components: {
          schemas: { Payment: { ...payment, dependentSchemas: { card: cvc } } },
        },
        info: { title: "Payments", version: "1.0.0" },
        openapi: "3.1.0",
        paths: {
          "/payments": {
            post: {
              operationId: "createPayment",
              requestBody: {
                content: { "application/json": { schema } },
                required: true,
              },
            },
          },
        },
        servers: [{ url: "https://api.example.test" }],
      });

      const bodies = [
        { card: "4242", cvc: "123", name: "lamp" },
        { name: "lamp" },
      ];

      for (const [index, body] of bodies.entries()) {
        const sent = await client.callTool({
          arguments: { body },
          name: "createPayment",
        });

        expect(sent.isError).toBeFalsy();
        expect(JSON.parse(calls[index]?.body ?? "")).toEqual(body);
      }

      // The rule asks for a cvc once there is a card.
      const refused = await client.callTool({
        arguments: { body: { card: "4242", name: "lamp" } },
        name: "createPayment",
      });

      expect(refused.isError).toBe(true);
      expect(calls).toHaveLength(bodies.length);
    });

    // Read as schemas, the maps lost a rule on a property named `nullable`,
    // or on one named `required` that holds a schema, so the body was
    // flattened and sent without the key the rule asks for (fastmcp#693).
    it.each<[string, string, Record<string, unknown>]>([
      ["3.1.0", "nullable", { dependentRequired: { nullable: ["foo"] } }],
      ["3.0.3", "nullable", { dependencies: { nullable: ["foo"] } }],
      [
        "3.0.3",
        "nullable",
        { dependencies: { nullable: { required: ["foo"] } } },
      ],
      [
        "3.0.3",
        "required",
        { dependencies: { required: { required: ["foo"] } } },
      ],
    ])(
      "keeps an OpenAPI %s rule on a property named %s: %j",
      async (openapi, key, rule) => {
        const { calls, client } = await withRecordedCalls({
          info: { title: "Flags", version: "1.0.0" },
          openapi,
          paths: {
            "/flags": {
              post: {
                operationId: "setFlag",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        ...rule,
                        properties: {
                          foo: { type: "string" },
                          [key]: { type: "string" },
                        },
                        type: "object",
                      },
                    },
                  },
                  required: true,
                },
              },
            },
          },
          servers: [{ url: "https://api.example.test" }],
        });

        const sent = await client.callTool({
          arguments: { body: { foo: "x", [key]: "set" } },
          name: "setFlag",
        });
        const refused = await client.callTool({
          arguments: { body: { [key]: "set" } },
          name: "setFlag",
        });

        expect(sent.isError).toBeFalsy();
        expect(refused.isError).toBe(true);
        expect(calls.map((call) => JSON.parse(call.body ?? ""))).toEqual([
          { foo: "x", [key]: "set" },
        ]);
      },
    );
  });

  // Flattened, the `not` was dropped, and a body it forbids was sent
  // (fastmcp#682).
  it("sends a body with a not whole, and holds it to the not", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Accounts", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/accounts": {
          post: {
            operationId: "findAccount",
            requestBody: {
              content: {
                "application/json": {
                  schema: {
                    not: { required: ["email", "username"] },
                    properties: {
                      email: { type: "string" },
                      username: { type: "string" },
                    },
                    type: "object",
                  },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    for (const body of [{ username: "ann" }, { email: "ann@example.test" }]) {
      const sent = await client.callTool({
        arguments: { body },
        name: "findAccount",
      });

      expect(sent.isError).toBeFalsy();
    }

    const refused = await client.callTool({
      arguments: { body: { email: "ann@example.test", username: "ann" } },
      name: "findAccount",
    });

    expect(refused.isError).toBe(true);
    expect(calls.map((call) => JSON.parse(call.body ?? ""))).toEqual([
      { username: "ann" },
      { email: "ann@example.test" },
    ]);
  });

  it.each([
    ["Application/JSON", { text: "hi" }, '{"text":"hi"}', "Application/JSON"],
    [
      "application/x-www-form-urlencoded; charset=utf-8",
      { text: "hi" },
      "text=hi",
      "application/x-www-form-urlencoded; charset=utf-8",
    ],
    ["text/*", { body: "hi" }, "hi", "text/plain"],
  ])("sends a %s body", async (mediaType, args, sentBody, contentType) => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Notes", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/notes": {
          post: {
            operationId: "createNote",
            requestBody: {
              content: {
                [mediaType]: {
                  schema: mediaType.startsWith("text/")
                    ? { type: "string" }
                    : {
                        properties: { text: { type: "string" } },
                        type: "object",
                      },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const result = await client.callTool({
      arguments: args,
      name: "createNote",
    });

    expect(result.isError).toBeFalsy();
    expect(calls[0].body).toBe(sentBody);
    expect(calls[0].headers.get("content-type")).toBe(contentType);
  });

  // Without its `encoding`, a field's array was repeated and its object
  // bracketed whatever the document said, so `id` went as `id=a%2Cb&id=c`
  // (fastmcp#692).
  it("joins the items of a form field its encoding delimits", async () => {
    const list = { items: { type: "string" }, type: "array" };
    const { calls, client } = await withRecordedCalls({
      info: { title: "Charges", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/charges": {
          post: {
            operationId: "createCharge",
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    color: { style: "pipeDelimited" },
                    created: { explode: true, style: "deepObject" },
                    id: { explode: false, style: "form" },
                    words: { style: "spaceDelimited" },
                  },
                  schema: {
                    properties: {
                      color: list,
                      created: {
                        properties: { gte: { type: "integer" } },
                        type: "object",
                      },
                      id: list,
                      metadata: {
                        additionalProperties: { type: "string" },
                        type: "object",
                      },
                      tags: list,
                      toString: list,
                      words: list,
                    },
                    type: "object",
                  },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const result = await client.callTool({
      arguments: {
        color: ["red", "blue"],
        created: { gte: 1 },
        id: ["a,b", "c"],
        metadata: { orderId: "o_1" },
        tags: ["x", "y"],
        toString: ["p", "q"],
        words: ["a b", "c"],
      },
      name: "createCharge",
    });

    expect(result.isError).toBeFalsy();
    // A field with no `encoding` keeps the default, repeated or bracketed, and
    // a `deepObject` one's object is bracketed too.
    expect(calls[0].body).toBe(
      [
        "color=red%7Cblue",
        "created%5Bgte%5D=1",
        "id=a%2Cb,c",
        "metadata%5BorderId%5D=o_1",
        "tags=x&tags=y",
        "toString=p&toString=q",
        "words=a+b+c",
      ].join("&"),
    );
  });

  // Repeated as a field without an `encoding` is, `expand` went as
  // `expand=customer&expand=invoice`, which a server that tells a list by its
  // brackets read as its last item alone (fastmcp#752).
  it("sends each item of a form field's deepObject array under name[]", async () => {
    const list = { items: { type: "string" }, type: "array" };
    const { calls, client } = await withRecordedCalls({
      info: { title: "Charges", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/charges/{charge}": {
          post: {
            operationId: "updateCharge",
            parameters: [
              {
                in: "path",
                name: "charge",
                required: true,
                schema: { type: "string" },
              },
            ],
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    expand: { explode: true, style: "deepObject" },
                    items: { explode: true, style: "deepObject" },
                    metadata: { explode: true, style: "deepObject" },
                  },
                  schema: {
                    properties: {
                      expand: list,
                      items: {
                        items: {
                          properties: { price: { type: "string" } },
                          type: "object",
                        },
                        type: "array",
                      },
                      metadata: {
                        additionalProperties: list,
                        type: "object",
                      },
                      tags: list,
                    },
                    type: "object",
                  },
                },
              },
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const result = await client.callTool({
      arguments: {
        charge: "ch_1",
        expand: ["customer", "invoice"],
        items: [{ price: "p1" }],
        metadata: { codes: ["a", "b"] },
        tags: ["x", "y"],
      },
      name: "updateCharge",
    });

    expect(result.isError).toBeFalsy();
    // An array of objects keeps its indices, and an array nested in an object
    // and a field with no `encoding` are repeated, as before.
    expect(decodeURIComponent(String(calls[0].body))).toBe(
      [
        "expand[]=customer",
        "expand[]=invoice",
        "items[0][price]=p1",
        "metadata[codes]=a",
        "metadata[codes]=b",
        "tags=x",
        "tags=y",
      ].join("&"),
    );
  });

  // Bracketed, as a field without an `encoding` is, `filter` went as
  // `filter[active]=false&filter[name]=A%26B`, which an API reading `active`
  // and `name` never sees (fastmcp#694).
  it("sends each property of a form field its encoding explodes as a field", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Charges", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/charges": {
          post: {
            operationId: "createCharge",
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    filter: { explode: true, style: "form" },
                    ids: { explode: true },
                    range: { style: "form" },
                    typed: { contentType: "text/plain" },
                  },
                  schema: {
                    properties: {
                      filter: { type: "object" },
                      ids: { items: { type: "string" }, type: "array" },
                      range: { type: "object" },
                      toString: { type: "object" },
                      typed: { type: "object" },
                    },
                    type: "object",
                  },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    } as unknown as OpenApiDocument);

    const result = await client.callTool({
      arguments: {
        filter: { active: false, name: "A&B" },
        ids: ["p", "q"],
        range: { gte: 1, lte: null, tags: ["x", "y"], window: { from: 2 } },
        toString: { label: "t" },
        typed: { kept: "z" },
      },
      name: "createCharge",
    });

    expect(result.isError).toBeFalsy();
    // Each property's value is serialized as a field's is, and an array is
    // repeated as before. A field with no `encoding` keeps the default, and so
    // does one setting none of `style`, `explode` and `allowReserved` and a
    // `contentType` that is not JSON.
    expect(calls[0].body).toBe(
      [
        "active=false",
        "name=A%26B",
        "ids=p&ids=q",
        "gte=1",
        "tags=x&tags=y",
        "window%5Bfrom%5D=2",
        "toString%5Blabel%5D=t",
        "typed%5Bkept%5D=z",
      ].join("&"),
    );
  });

  // Bracketed, as a field without a JSON `contentType` is, `address` went as
  // `address[city]=Oslo`, which an API reading `address` as JSON cannot read
  // (fastmcp#735).
  it("sends a form field its encoding gives a JSON content type as JSON text", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Customers", version: "1.0.0" },
      openapi: "3.1.0",
      paths: {
        "/customers": {
          post: {
            operationId: "createCustomer",
            requestBody: {
              content: {
                "application/x-www-form-urlencoded": {
                  encoding: {
                    address: { contentType: "application/json" },
                    cleared: { contentType: "application/json" },
                    lines: { contentType: "application/json" },
                    profile: { contentType: "application/vnd.api+json" },
                    raw: { contentType: "application/json" },
                    // `style` set, so OpenAPI ignores `contentType`.
                    styled: {
                      contentType: "application/json",
                      style: "deepObject",
                    },
                  },
                  schema: {
                    properties: {
                      address: { type: "object" },
                      cleared: { type: ["object", "null"] },
                      lines: { items: {}, type: "array" },
                      plain: { type: "object" },
                      profile: { type: "object" },
                      raw: { type: "string" },
                      styled: { type: "object" },
                    },
                    type: "object",
                  },
                },
              },
              required: true,
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    } as unknown as OpenApiDocument);

    const result = await client.callTool({
      arguments: {
        address: { city: "Oslo & Bergen", zip: null },
        cleared: null,
        lines: [{ sku: "a" }, null, "b", 3],
        plain: { note: "n" },
        profile: { tier: "gold" },
        raw: '{"already":"json"}',
        styled: { deep: 1 },
      },
      name: "createCustomer",
    });

    expect(result.isError).toBeFalsy();

    const form = new URLSearchParams(calls[0].body);

    // A `null` inside an object is part of its JSON; one in place of the
    // field or an item is left out, as everywhere in a form.
    expect(form.getAll("address")).toEqual([
      '{"city":"Oslo & Bergen","zip":null}',
    ]);
    expect(form.has("cleared")).toBe(false);
    // One value per item, and a string as given, so it is not encoded twice.
    expect(form.getAll("lines")).toEqual(['{"sku":"a"}', "b", "3"]);
    expect(form.getAll("profile")).toEqual(['{"tier":"gold"}']);
    expect(form.getAll("raw")).toEqual(['{"already":"json"}']);
    // Bracketed, as a field without a JSON `contentType` is.
    expect(form.get("plain[note]")).toBe("n");
    expect(form.get("styled[deep]")).toBe("1");
  });

  it("form-encodes a body the document declares as form-encoded", async () => {
    const { calls, client } = await withRecordedCalls({
      info: { title: "Auth", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/token": {
          post: {
            operationId: "token",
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
      servers: [{ url: "https://api.example.test" }],
    });

    await client.callTool({
      arguments: { grant_type: "client_credentials" },
      name: "token",
    });

    expect(calls[0].headers.get("content-type")).toBe(
      "application/x-www-form-urlencoded",
    );
    expect(calls[0].body).toBe("grant_type=client_credentials");
  });

  it("repeats an array-valued form property once per entry", async () => {
    const { calls, client } = await withRecordedCalls(formBodySpec);

    await client.callTool({
      arguments: {
        amount: 500,
        expand: ["customer", "invoice"],
        metadata: { order: "42" },
      },
      name: "createCharge",
    });

    const body = new URLSearchParams(calls[0].body);

    // The OpenAPI default for a form body is `style: form, explode: true`:
    // one `expand=` per entry, not one JSON-encoded array.
    expect(body.getAll("expand")).toEqual(["customer", "invoice"]);
    expect(body.get("amount")).toBe("500");
    // A nested object is bracketed, which is the encoding an API accepting
    // nested form bodies reads. One JSON value would arrive as a single string.
    expect(body.get("metadata[order]")).toBe("42");
  });

  it("brackets a nested form object rather than JSON-encoding it", async () => {
    const { calls, client } = await withRecordedCalls(formBodySpec);

    await client.callTool({
      arguments: { metadata: { nested: { deep: "yes" }, order: "42" } },
      name: "createCharge",
    });

    const body = new URLSearchParams(calls[0].body);

    expect(body.get("metadata[order]")).toBe("42");
    expect(body.get("metadata[nested][deep]")).toBe("yes");
    expect(calls[0].body).not.toContain("%7B");
  });

  it("indexes an array of objects so the entries stay apart", async () => {
    const { calls, client } = await withRecordedCalls(formBodySpec);

    await client.callTool({
      arguments: { items: [{ price: "p1" }, { price: "p2" }] },
      name: "createCharge",
    });

    const body = new URLSearchParams(calls[0].body);

    // Repeating the key here would leave the server unable to tell which
    // `price` belonged to which entry.
    expect(body.get("items[0][price]")).toBe("p1");
    expect(body.get("items[1][price]")).toBe("p2");
  });

  describe("a null in the body", () => {
    const nullableBodySpec = (contentType: string): OpenApiDocument => ({
      info: { title: "Pets", version: "1.0.0" },
      openapi: "3.0.3",
      paths: {
        "/pets": {
          post: {
            operationId: "createPet",
            requestBody: {
              content: {
                [contentType]: {
                  schema: {
                    properties: {
                      description: { nullable: true, type: "string" },
                      items: {
                        items: {
                          nullable: true,
                          properties: { price: { type: "string" } },
                          type: "object",
                        },
                        type: "array",
                      },
                      metadata: { type: "object" },
                      name: { type: "string" },
                      tag: {
                        items: { nullable: true, type: "string" },
                        type: "array",
                      },
                    },
                    type: "object",
                  },
                },
              },
            },
          },
        },
      },
      servers: [{ url: "https://api.example.test" }],
    });

    const nullableArguments = {
      description: null,
      items: [{ price: "a" }, null, { price: "b" }],
      metadata: { order: "7", ref: null },
      name: "Rex",
      tag: ["a", null, "b"],
    };

    // RFC 6570, which a form body follows as a query does, treats `null` as
    // undefined. Each one here was sent as the text `null`.
    it("is left out of a form body, as a field, an array entry or an object member", async () => {
      const { calls, client } = await withRecordedCalls(
        nullableBodySpec("application/x-www-form-urlencoded"),
      );

      const result = await client.callTool({
        arguments: nullableArguments,
        name: "createPet",
      });

      expect(result.isError).toBeFalsy();
      // The entry after the null one is `items[1]`, not `items[2]`.
      expect([...new URLSearchParams(calls[0].body)]).toEqual([
        ["items[0][price]", "a"],
        ["items[1][price]", "b"],
        ["metadata[order]", "7"],
        ["name", "Rex"],
        ["tag", "a"],
        ["tag", "b"],
      ]);
    });

    it("is kept in a JSON body, where it is a value", async () => {
      const { calls, client } = await withRecordedCalls(
        nullableBodySpec("application/json"),
      );

      await client.callTool({
        arguments: nullableArguments,
        name: "createPet",
      });

      expect(JSON.parse(calls[0].body!)).toEqual(nullableArguments);
    });
  });
});

describe("reading the response", () => {
  it("returns a JSON object as structured content", async () => {
    const { client } = await withRecordedCalls(
      petstore,
      {},
      () =>
        new Response(JSON.stringify({ id: 7, name: "Rex" }), {
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPet",
    });

    expect(result.structuredContent).toEqual({ id: 7, name: "Rex" });
    // Mirrored as text as well, for clients that do not read the structured form.
    expect(result.content).toEqual([
      { text: JSON.stringify({ id: 7, name: "Rex" }), type: "text" },
    ]);
  });

  describe("with output schemas, from an operation declaring several successes", () => {
    const requiring = (key: string): OpenApiResponse => ({
      content: {
        "application/json": {
          schema: {
            properties: { [key]: { type: "string" } },
            required: [key],
            type: "object",
          },
        },
      },
    });

    const jobs = (responses: Record<string, OpenApiResponse>) => ({
      ...petstore,
      paths: { "/jobs": { post: { operationId: "createJob", responses } } },
    });

    it.each([
      { other: "202", payload: { id: "job-1" }, status: 200 },
      { other: "202", payload: { jobId: "job-1" }, status: 202 },
      { other: "2XX", payload: { id: "job-1" }, status: 200 },
      { other: "2XX", payload: { jobId: "job-1" }, status: 202 },
    ])(
      "returns a $status matching its own schema as structured content, beside a 200 and a $other",
      async ({ other, payload, status }) => {
        const { client } = await withRecordedCalls(
          jobs({ "200": requiring("id"), [other]: requiring("jobId") }),
          { outputSchema: true },
          () =>
            new Response(JSON.stringify(payload), {
              headers: { "content-type": "application/json" },
              status,
            }),
        );

        const result = await client.callTool({
          arguments: {},
          name: "createJob",
        });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual(payload);
      },
    );

    it("returns an empty 204 as text when it is one of them", async () => {
      const { client } = await withRecordedCalls(
        jobs({ "200": requiring("id"), "204": {} }),
        { outputSchema: true },
        () => new Response(null, { status: 204, statusText: "No Content" }),
      );

      const { tools } = await client.listTools();
      const result = await client.callTool({
        arguments: {},
        name: "createJob",
      });

      expect(tools[0].outputSchema).toBeUndefined();
      expect(result.isError).toBeFalsy();
      expect(result.content).toEqual([
        { text: "204 No Content", type: "text" },
      ]);
    });

    // Held to the schema, the empty answer to a write that had succeeded came
    // back as the tool's error (fastmcp#805).
    it.each([
      [204, "No Content"],
      [205, "Reset Content"],
    ])(
      "returns an empty %s as text even where the document gives it the 200's JSON schema",
      async (status, statusText) => {
        const { client } = await withRecordedCalls(
          jobs({ "200": requiring("id"), [status]: requiring("id") }),
          { outputSchema: true },
          () => new Response(null, { status, statusText }),
        );

        const { tools } = await client.listTools();
        const result = await client.callTool({
          arguments: {},
          name: "createJob",
        });

        expect(tools[0].outputSchema).toBeUndefined();
        expect(result.isError).toBeFalsy();
        expect(result.content).toEqual([
          { text: `${status} ${statusText}`, type: "text" },
        ]);
      },
    );
  });

  it("returns a response without the write-only properties its schema lists as required", async () => {
    const { client } = await withRecordedCalls(
      {
        ...petstore,
        paths: {
          "/me": {
            get: {
              operationId: "getMe",
              responses: {
                "200": {
                  content: {
                    "application/json": {
                      schema: {
                        properties: {
                          id: { type: "string" },
                          password: { type: "string", writeOnly: true },
                        },
                        required: ["id", "password"],
                        type: "object",
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      { outputSchema: true },
      () =>
        new Response(JSON.stringify({ id: "u1" }), {
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await client.callTool({ arguments: {}, name: "getMe" });

    // The API rightly leaves `password` out. Validated against the schema as
    // written, the call was reported as an error.
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ id: "u1" });
  });

  describe("telling JSON by its media type", () => {
    const respondWith = (contentType: string) => () =>
      new Response(JSON.stringify({ id: 7 }), {
        headers: { "content-type": contentType },
      });

    it("recognises JSON whatever the case of the media type", async () => {
      for (const contentType of [
        "Application/JSON",
        "APPLICATION/JSON; charset=utf-8",
        "application/problem+JSON",
      ]) {
        const { client } = await withRecordedCalls(
          petstore,
          {},
          respondWith(contentType),
        );

        const result = await client.callTool({
          arguments: { petId: 7 },
          name: "getPet",
        });

        expect(result.structuredContent).toEqual({ id: 7 });
      }
    });

    it("does not fail a declared output schema over the case of the media type", async () => {
      // With an output schema declared, a body not read as JSON is a tool error
      // rather than text, so this cost the whole call, not only the structure.
      const { client } = await withRecordedCalls(
        {
          ...petstore,
          paths: {
            "/pets/{petId}": {
              get: {
                operationId: "getPet",
                parameters: [
                  { in: "path", name: "petId", schema: { type: "integer" } },
                ],
                responses: {
                  "200": {
                    content: {
                      "application/json": {
                        schema: {
                          properties: { id: { type: "integer" } },
                          type: "object",
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
        { outputSchema: true },
        respondWith("Application/JSON"),
      );

      const result = await client.callTool({
        arguments: { petId: 7 },
        name: "getPet",
      });

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({ id: 7 });
    });

    it("does not take a parameter that mentions json for a JSON media type", async () => {
      const { client } = await withRecordedCalls(
        petstore,
        {},
        respondWith("text/plain; profile=json"),
      );

      const result = await client.callTool({
        arguments: { petId: 7 },
        name: "getPet",
      });

      expect(result.structuredContent).toBeUndefined();
      expect(result.content).toEqual([{ text: '{"id":7}', type: "text" }]);
    });
  });

  it("pretty-prints a JSON array, which structured content cannot carry", async () => {
    const { client } = await withRecordedCalls(
      petstore,
      {},
      () =>
        new Response(JSON.stringify([1, 2]), {
          headers: { "content-type": "application/json" },
        }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPet",
    });

    expect(result.structuredContent).toBeUndefined();
    expect(result.content).toEqual([{ text: "[\n  1,\n  2\n]", type: "text" }]);
  });

  it("returns an image response as an image block", async () => {
    const { client } = await withRecordedCalls(
      petstore,
      {},
      () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "image/png" },
        }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPet",
    });

    expect(result.content).toEqual([
      { data: "AQID", mimeType: "image/png", type: "image" },
    ]);
  });

  it("returns an image whatever the case of its media type", async () => {
    const { client } = await withRecordedCalls(
      petstore,
      {},
      () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-type": "Image/PNG" },
        }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPet",
    });

    expect(result.content).toEqual([
      { data: "AQID", mimeType: "image/png", type: "image" },
    ]);
  });

  it("turns a failure into a tool error carrying the response body", async () => {
    const { client } = await withRecordedCalls(
      petstore,
      {},
      () =>
        new Response("no such pet", { status: 404, statusText: "Not Found" }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPet",
    });

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([
      {
        text: "GET /pets/{petId} failed with 404 Not Found: no such pet",
        type: "text",
      },
    ]);
  });

  describe("reading a body in the charset it declares", () => {
    // "café" in ISO-8859-1, which `Response.text()` read as UTF-8: `caf�`.
    const latin1Cafe = new Uint8Array([0x63, 0x61, 0x66, 0xe9]);

    const callWith = async (respond: () => Response) => {
      const { client } = await withRecordedCalls(petstore, {}, respond);

      return client.callTool({ arguments: { petId: 7 }, name: "getPet" });
    };

    it.each([
      "text/plain; charset=iso-8859-1",
      "text/csv;charset=windows-1252",
      'text/plain; Charset="ISO-8859-1"',
    ])("decodes %s", async (contentType) => {
      const result = await callWith(
        () =>
          new Response(latin1Cafe, {
            headers: { "content-type": contentType },
          }),
      );

      expect(result.content).toEqual([{ text: "café", type: "text" }]);
    });

    it("decodes a failure's body in its charset", async () => {
      const result = await callWith(
        () =>
          new Response(latin1Cafe, {
            headers: { "content-type": "text/plain; charset=iso-8859-1" },
            status: 500,
            statusText: "Internal Server Error",
          }),
      );

      expect(result.isError).toBe(true);
      expect(result.content).toEqual([
        {
          text: "GET /pets/{petId} failed with 500 Internal Server Error: café",
          type: "text",
        },
      ]);
    });

    // RFC 8259 requires UTF-8 and defines no charset for JSON, and a server
    // that sends one anyway often has it wrong.
    it("reads JSON as UTF-8 whatever charset it declares", async () => {
      const result = await callWith(
        () =>
          new Response(JSON.stringify({ name: "café" }), {
            headers: { "content-type": "application/json; charset=iso-8859-1" },
          }),
      );

      expect(result.structuredContent).toEqual({ name: "café" });
    });

    it("reads a charset it does not know as UTF-8", async () => {
      const result = await callWith(
        () =>
          new Response("café", {
            headers: { "content-type": "text/plain; charset=x-unknown" },
          }),
      );

      expect(result.content).toEqual([{ text: "café", type: "text" }]);
    });
  });

  it("truncates a response too large to hand to a model", async () => {
    const { client } = await withRecordedCalls(
      petstore,
      { maxResponseCharacters: 20 },
      () =>
        new Response("x".repeat(100), {
          headers: { "content-type": "text/plain" },
        }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPet",
    });

    expect(result.content).toEqual([
      {
        text: `${"x".repeat(20)}\n\n[truncated after 20 characters]`,
        type: "text",
      },
    ]);
  });

  it("rejects an argument the schema does not allow", async () => {
    const { client } = await withRecordedCalls(petstore);

    const result = await client.callTool({
      arguments: { petId: "seven" },
      name: "getPet",
    });

    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toMatch(
      /Input validation error.*petId: must be integer/,
    );
  });
});

describe("cancellation", () => {
  it("aborts the upstream request when the tool call is abandoned", async () => {
    let aborted = false;

    const server = (await fromOpenAPI({
      fetch: async (_input, init) =>
        await new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => {
            aborted = true;
            reject(new Error("aborted"));
          });
        }),
      spec: petstore as Record<string, unknown>,
      timeoutMs: 50,
    })) as ViteMCP;

    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "test-client", version: "0.0.0" },
      { versionNegotiation: { mode: "auto" } },
    );

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport),
    ]);

    const result = await client.callTool({
      arguments: { petId: 1 },
      name: "getPet",
    });

    expect(result.isError).toBe(true);
    expect(aborted).toBe(true);
  });
});

describe("resolveBaseUrl", () => {
  it("prefers an explicit override", () => {
    expect(
      resolveBaseUrl(
        [{ url: "https://spec.example" }],
        undefined,
        "https://override.example/",
      ),
    ).toBe("https://override.example");
  });

  it("substitutes server variables", () => {
    expect(
      resolveBaseUrl(
        [
          {
            url: "https://{region}.example.test/{version}",
            variables: {
              region: { default: "eu" },
              version: { default: "v2" },
            },
          },
        ],
        undefined,
        undefined,
      ),
    ).toBe("https://eu.example.test/v2");
  });

  it.each([
    ["$&", "https://api.example.test/$&/v1"],
    ["$$", "https://api.example.test/$$/v1"],
    ["$`", "https://api.example.test/$%60/v1"],
    ["$'", "https://api.example.test/$'/v1"],
  ])("substitutes a server variable default of %s as written", (value, url) => {
    // Read as a replacement pattern, `$$` arrived as `$`, `$&` put the
    // placeholder back, and `` $` `` and `$'` spliced in the URL around it.
    expect(
      resolveBaseUrl(
        [
          {
            url: "https://api.example.test/{base}/v1",
            variables: { base: { default: value } },
          },
        ],
        undefined,
        undefined,
      ),
    ).toBe(url);
  });

  it.each([
    [
      "before",
      [
        ["id", "0"],
        ["path", "files/{id}"],
      ],
    ],
    [
      "after",
      [
        ["path", "files/{id}"],
        ["id", "0"],
      ],
    ],
  ])(
    "keeps a placeholder in a default as written, with the variable it names declared %s it",
    (_, declared) => {
      // Replaced a variable at a time, the `{id}` that `path`'s default holds
      // was filled in by `id` when `path` came first, and kept otherwise. Built
      // from entries, since the order they are declared in is the point.
      const variables = Object.fromEntries(
        declared.map(([name, value]) => [name, { default: value }]),
      );

      expect(
        resolveBaseUrl(
          [{ url: "https://api.example.test/{path}/items/{id}", variables }],
          undefined,
          undefined,
        ),
      ).toBe("https://api.example.test/files/%7Bid%7D/items/0");
    },
  );

  it("leaves a placeholder that no variable declares as it is", () => {
    expect(
      resolveBaseUrl(
        [
          {
            url: "https://api.example.test/{toString}/{version}",
            variables: { version: { default: "v1" } },
          },
        ],
        undefined,
        undefined,
      ),
    ).toBe("https://api.example.test/%7BtoString%7D/v1");
  });

  it("resolves a relative server URL against where the document came from", () => {
    // Swagger's own Petstore ships `servers: [{ url: "/api/v3" }]`, which a
    // validator accepts and an HTTP client cannot use.
    expect(
      resolveBaseUrl(
        [{ url: "/api/v3" }],
        "https://petstore3.swagger.io/api/v3/openapi.json",
        undefined,
      ),
    ).toBe("https://petstore3.swagger.io/api/v3");
  });

  it.each<[string, OpenApiServer[], string | undefined, string]>([
    [
      "the server URL's",
      [{ url: "https://api.example.test/v1?next=/" }],
      undefined,
      "https://api.example.test/v1?next=/",
    ],
    [
      "an override's",
      [],
      "https://override.example/?next=/",
      "https://override.example?next=/",
    ],
  ])(
    "trims the slash that ends the path, not one that ends %s query",
    (_, servers, override, expected) => {
      // Trimmed from the end of the whole URL, `?next=/` became `?next=`.
      expect(resolveBaseUrl(servers, undefined, override)).toBe(expected);
    },
  );

  it("explains itself when a relative URL has no origin to resolve against", () => {
    expect(() =>
      resolveBaseUrl([{ url: "/api/v3" }], undefined, undefined),
    ).toThrow(
      /is relative, and the document was not loaded from an http\(s\) URL/,
    );
  });

  it.each([
    ["omits", undefined],
    ["empties", []],
  ])(
    "calls the root of where the document came from when it %s servers",
    (_, servers) => {
      // OpenAPI's default for an omitted or empty `servers` is `/`, resolved
      // like any relative entry.
      expect(
        resolveBaseUrl(
          servers,
          "https://api.example.test/spec/openapi.json",
          undefined,
        ),
      ).toBe("https://api.example.test");
    },
  );

  it("prefers an explicit override to the default server", () => {
    expect(
      resolveBaseUrl(
        undefined,
        "https://api.example.test/spec/openapi.json",
        "https://staging.example.test/v1/",
      ),
    ).toBe("https://staging.example.test/v1");
  });

  it("explains itself when the document names no server at all", () => {
    expect(() => resolveBaseUrl(undefined, undefined, undefined)).toThrow(
      /declares no `servers`, and was not loaded from an http\(s\) URL/,
    );
  });
});
