import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ViteMCP } from "../ViteMCP.js";

import { fromOpenAPI } from "./fromOpenAPI.js";

/**
 * The document the test API serves about itself. Its `servers` entry is
 * relative — the shape Swagger's own Petstore publishes — so nothing here
 * works unless it is resolved against the origin the document was fetched
 * from.
 */
const DOCUMENT = {
  components: {
    schemas: {
      Pet: {
        properties: {
          id: { type: "integer" },
          name: { type: "string" },
          tag: { $ref: "#/components/schemas/Tag" },
        },
        required: ["name"],
        type: "object",
      },
      Tag: { nullable: true, type: "string" },
    },
  },
  info: { description: "A tiny pet API.", title: "Pets", version: "1.0.0" },
  openapi: "3.0.3",
  paths: {
    "/pets": {
      post: {
        operationId: "addPet",
        requestBody: {
          content: {
            "application/json": {
              schema: { $ref: "#/components/schemas/Pet" },
            },
          },
          required: true,
        },
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Pet" },
              },
            },
            description: "The pet that was stored.",
          },
        },
        summary: "Add a pet",
        tags: ["pet"],
      },
    },
    "/pets/{petId}": {
      delete: {
        deprecated: true,
        operationId: "removePet",
        parameters: [
          { in: "path", name: "petId", schema: { type: "integer" } },
        ],
        responses: { "204": { description: "Gone." } },
        tags: ["pet"],
      },
      get: {
        description: "Returns a single pet, or 404 when there is none.",
        operationId: "getPetById",
        parameters: [
          { in: "path", name: "petId", schema: { type: "integer" } },
          {
            description: "Include the tag in the response.",
            in: "query",
            name: "withTag",
            schema: { type: "boolean" },
          },
        ],
        responses: {
          "200": {
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/Pet" },
              },
            },
            description: "The pet.",
          },
        },
        summary: "Find pet by ID",
        tags: ["pet"],
      },
    },
    "/status": {
      get: {
        operationId: "status",
        responses: { "200": { description: "OK" } },
        tags: ["ops"],
      },
    },
  },
  servers: [{ url: "/api/v3" }],
};

/**
 * Part of the same API, described with no `servers` at all. OpenAPI's default
 * is then `/`, the root of wherever the document was served from, so its path
 * carries the prefix itself.
 */
const SERVERLESS_DOCUMENT = {
  components: DOCUMENT.components,
  info: DOCUMENT.info,
  openapi: DOCUMENT.openapi,
  paths: { "/api/v3/pets/{petId}": DOCUMENT.paths["/pets/{petId}"] },
};

const PETS = new Map<number, { id: number; name: string; tag?: string }>([
  [7, { id: 7, name: "Rex", tag: "dog" }],
]);

let specUrl: string;
let server: http.Server;

const json = (response: http.ServerResponse, status: number, body: unknown) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

beforeAll(async () => {
  server = http.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if (url.pathname === "/openapi.json") {
      return json(response, 200, DOCUMENT);
    }

    if (url.pathname === "/docs/serverless.json") {
      return json(response, 200, SERVERLESS_DOCUMENT);
    }

    const pet = /^\/api\/v3\/pets\/(\d+)$/.exec(url.pathname);

    if (pet && request.method === "GET") {
      const found = PETS.get(Number(pet[1]));

      if (!found) {
        return json(response, 404, { message: "No such pet." });
      }

      return json(
        response,
        200,
        url.searchParams.get("withTag") === "true"
          ? found
          : { id: found.id, name: found.name },
      );
    }

    if (url.pathname === "/api/v3/pets" && request.method === "POST") {
      const chunks: Buffer[] = [];

      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString()) as {
          name: string;
        };
        const created = { id: PETS.size + 1, ...body };

        PETS.set(created.id, created);
        json(response, 200, created);
      });

      return;
    }

    return json(response, 404, { message: "Not found." });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Test API did not bind a port.");
  }

  specUrl = `http://127.0.0.1:${address.port}/openapi.json`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(() => resolve(null)));
});

const connect = async (mcp: ViteMCP) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );

  await Promise.all([
    mcp.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return client;
};

describe("fromOpenAPI, end to end against a real API", () => {
  it("lists a tool per operation, read-first and without the deprecated one", async () => {
    const client = await connect(await fromOpenAPI({ spec: specUrl }));
    const { tools } = await client.listTools();

    // Reads first, then by path — so the order is stable as the document grows.
    expect(tools.map((tool) => tool.name)).toEqual([
      "getPetById",
      "status",
      "addPet",
    ]);

    await client.close();
  });

  it("describes each tool with what the document says and how to reach it", async () => {
    const client = await connect(await fromOpenAPI({ spec: specUrl }));
    const { tools } = await client.listTools();
    const getPet = tools.find((tool) => tool.name === "getPetById");

    expect(getPet?.description).toBe(
      "Find pet by ID\n\nReturns a single pet, or 404 when there is none.\n\nGET /pets/{petId}",
    );
    expect(getPet?.annotations).toEqual({
      idempotentHint: true,
      openWorldHint: true,
      readOnlyHint: true,
      title: "Find pet by ID",
    });

    const addPet = tools.find((tool) => tool.name === "addPet");

    expect(addPet?.annotations).toMatchObject({
      destructiveHint: false,
      idempotentHint: false,
      readOnlyHint: false,
    });

    await client.close();
  });

  it("flattens parameters and body into one schema, with only the definitions it needs", async () => {
    const client = await connect(await fromOpenAPI({ spec: specUrl }));
    const { tools } = await client.listTools();

    expect(
      tools.find((tool) => tool.name === "getPetById")?.inputSchema,
    ).toEqual({
      additionalProperties: false,
      properties: {
        petId: { type: "integer" },
        withTag: {
          description: "Include the tag in the response.",
          type: "boolean",
        },
      },
      required: ["petId"],
      type: "object",
    });

    // The body is a `$ref` to a component, which is how nearly every document
    // writes one — following it is what lets the body flatten into arguments
    // rather than sit behind one opaque `body` object.
    expect(tools.find((tool) => tool.name === "addPet")?.inputSchema).toEqual({
      $defs: {
        // `nullable: true` folded into the type, which AJV would otherwise
        // refuse to compile.
        Tag: { type: ["string", "null"] },
      },
      additionalProperties: false,
      properties: {
        id: { type: "integer" },
        name: { type: "string" },
        tag: { $ref: "#/$defs/Tag" },
      },
      required: ["name"],
      type: "object",
    });

    await client.close();
  });

  it("performs a real request and returns the response as structured content", async () => {
    const client = await connect(await fromOpenAPI({ spec: specUrl }));

    const result = await client.callTool({
      arguments: { petId: 7, withTag: true },
      name: "getPetById",
    });

    expect(result.structuredContent).toEqual({
      id: 7,
      name: "Rex",
      tag: "dog",
    });

    await client.close();
  });

  it("calls the root of the document's own origin when it names no server", async () => {
    const client = await connect(
      await fromOpenAPI({
        spec: new URL("/docs/serverless.json", specUrl).toString(),
      }),
    );

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPetById",
    });

    expect(result.structuredContent).toEqual({ id: 7, name: "Rex" });

    await client.close();
  });

  it("sends a request body and reports a failure as a tool error", async () => {
    const client = await connect(await fromOpenAPI({ spec: specUrl }));

    const created = await client.callTool({
      arguments: { name: "Fido" },
      name: "addPet",
    });

    expect(created.structuredContent).toMatchObject({ name: "Fido" });

    const missing = await client.callTool({
      arguments: { petId: 999 },
      name: "getPetById",
    });

    expect(missing.isError).toBe(true);
    expect(JSON.stringify(missing.content)).toMatch(/failed with 404/);

    await client.close();
  });

  it("narrows the tool list with include", async () => {
    const client = await connect(
      await fromOpenAPI({
        include: (operation) => operation.tags.includes("ops"),
        spec: specUrl,
      }),
    );

    expect((await client.listTools()).tools.map((tool) => tool.name)).toEqual([
      "status",
    ]);

    await client.close();
  });

  it("declares an output schema when asked, and validates against it", async () => {
    const client = await connect(
      await fromOpenAPI({ outputSchema: true, spec: specUrl }),
    );

    const { tools } = await client.listTools();

    expect(
      tools.find((tool) => tool.name === "getPetById")?.outputSchema,
    ).toEqual({
      $defs: {
        Pet: {
          properties: {
            id: { type: "integer" },
            name: { type: "string" },
            tag: { $ref: "#/$defs/Tag" },
          },
          required: ["name"],
          type: "object",
        },
        Tag: { type: ["string", "null"] },
      },
      $ref: "#/$defs/Pet",
      type: "object",
    });

    const result = await client.callTool({
      arguments: { petId: 7 },
      name: "getPetById",
    });

    expect(result.structuredContent).toEqual({ id: 7, name: "Rex" });

    await client.close();
  });

  it("registers onto a server that already exists", async () => {
    const { ViteMCP: ViteMCPClass } = await import("../ViteMCP.js");
    const existing = new ViteMCPClass({ name: "Host", version: "1.0.0" });

    existing.addTool({
      execute: async () => "pong",
      name: "ping",
    });

    await fromOpenAPI({
      include: (operation) => operation.operationId === "status",
      server: existing,
      spec: specUrl,
    });

    const client = await connect(existing);

    expect(
      (await client.listTools()).tools.map((tool) => tool.name).sort(),
    ).toEqual(["ping", "status"]);

    await client.close();
  });

  it("leaves a tool the server already has in place, and suffixes the operation named like it", async () => {
    const { ViteMCP: ViteMCPClass } = await import("../ViteMCP.js");
    const existing = new ViteMCPClass({ name: "Host", version: "1.0.0" });

    existing.addTool({
      execute: async () => "pong",
      name: "ping",
    });

    await fromOpenAPI({
      include: (operation) => operation.operationId === "getPetById",
      server: existing,
      spec: specUrl,
      toolNames: { getPetById: "ping" },
    });

    const client = await connect(existing);

    expect(
      (await client.listTools()).tools.map((tool) => tool.name).sort(),
    ).toEqual(["ping", "ping_2"]);
    // Replaced, `ping` called the API instead.
    expect(
      (await client.callTool({ arguments: {}, name: "ping" })).content,
    ).toEqual([{ text: "pong", type: "text" }]);
    expect(
      (await client.callTool({ arguments: { petId: 7 }, name: "ping_2" }))
        .structuredContent,
    ).toEqual({ id: 7, name: "Rex" });

    await client.close();
  });

  it("takes its name, description and version from the document", async () => {
    const client = await connect(await fromOpenAPI({ spec: specUrl }));

    expect(client.getServerVersion()).toMatchObject({
      name: "Pets",
      version: "1.0.0",
    });

    await client.close();
  });
});

describe("fromOpenAPI, a path item shared between paths", () => {
  const fixture = (name: string) =>
    fileURLToPath(
      new URL(`./fixtures/shared-path-items/${name}`, import.meta.url),
    );

  // The bundler inlines the shared file at the first path and leaves the
  // second as a pointer at it, which used to produce no tool at all.
  it("makes a tool for every path that references the same external file", async () => {
    const requested: string[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (input) => {
          requested.push(String(input));

          return new Response("{}", {
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
        spec: fixture("root.yaml"),
      }),
    );

    const names = (await client.listTools()).tools
      .map((tool) => tool.name)
      .sort();

    expect(names).toEqual(["get_archived-pets_petId", "get_pets_petId"]);

    for (const name of names) {
      const result = await client.callTool({ arguments: { petId: 42 }, name });

      expect(result.isError).toBeFalsy();
    }

    expect(requested.sort()).toEqual([
      "https://api.example.com/archived-pets/42",
      "https://api.example.com/pets/42",
    ]);

    await client.close();
  });

  it("gives each path only the parameters written beside its own reference", async () => {
    const client = await connect(
      await fromOpenAPI({ spec: fixture("sibling-parameters.yaml") }),
    );
    const { tools } = await client.listTools();

    expect(
      Object.fromEntries(
        tools.map((tool) => [
          tool.name,
          Object.keys(tool.inputSchema.properties ?? {}),
        ]),
      ),
    ).toEqual({
      "get_archived-pets_archivedId": ["archivedId"],
      get_pets_petId: ["petId"],
    });

    await client.close();
  });
});

describe("fromOpenAPI, an optional request body", () => {
  it.each([
    ["application/json", '{"mode":"fast","name":"n"}'],
    ["application/x-www-form-urlencoded", "mode=fast&name=n"],
  ])(
    "sends an optional %s body whole or not at all",
    async (contentType, sent) => {
      const requests: Array<{
        body: unknown;
        contentType: null | string;
        url: string;
      }> = [];
      const client = await connect(
        await fromOpenAPI({
          fetch: (async (input, init) => {
            requests.push({
              body: init?.body,
              contentType: new Headers(init?.headers).get("content-type"),
              url: String(input),
            });

            return new Response("{}", {
              headers: { "content-type": "application/json" },
            });
          }) as typeof fetch,
          spec: {
            info: { title: "Jobs", version: "1.0.0" },
            openapi: "3.0.3",
            paths: {
              "/jobs/{id}": {
                post: {
                  operationId: "runJob",
                  parameters: [
                    { in: "path", name: "id", schema: { type: "string" } },
                  ],
                  // No `required`, so false: the body may be left out.
                  requestBody: {
                    content: {
                      [contentType]: {
                        schema: {
                          properties: {
                            enabled: { type: "boolean" },
                            mode: { type: "string" },
                            name: { type: "string" },
                          },
                          required: ["mode", "name"],
                          type: "object",
                        },
                      },
                    },
                  },
                  responses: { "200": { description: "OK" } },
                },
              },
            },
            servers: [{ url: "https://api.example.com" }],
          },
        }),
      );

      const call = async (args: Record<string, unknown>) =>
        (await client.callTool({ arguments: args, name: "runJob" })).isError;

      // Left out, sent whole, or refused for want of a property it requires.
      expect(await call({ id: "1" })).toBeFalsy();
      expect(await call({ enabled: false, id: "1" })).toBe(true);
      expect(await call({ id: "1", name: "n" })).toBe(true);
      expect(await call({ id: "1", mode: "fast", name: "n" })).toBeFalsy();

      expect(requests).toEqual([
        {
          body: undefined,
          contentType: null,
          url: "https://api.example.com/jobs/1",
        },
        { body: sent, contentType, url: "https://api.example.com/jobs/1" },
      ]);

      await client.close();
    },
  );
});

/**
 * A request body sent whole, as one argument. Its `description` lives beside
 * its schema, and left there it never reached `tools/list`: a model had only
 * the argument's name to tell it what to send.
 */
describe("fromOpenAPI, a described request body sent whole", () => {
  it("advertises the description on its argument", async () => {
    const sent: unknown[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (_input, init) => {
          sent.push(init?.body);

          return new Response("OK");
        }) as typeof fetch,
        spec: {
          info: { title: "Widgets", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/widgets/import": {
              post: {
                operationId: "importWidgets",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: { items: { type: "string" }, type: "array" },
                    },
                  },
                  description: "Names to import.",
                  required: true,
                },
                responses: { "200": { description: "OK" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const [tool] = (await client.listTools()).tools;
    const result = await client.callTool({
      arguments: { body: ["lamp"] },
      name: "importWidgets",
    });

    await client.close();

    expect(tool.inputSchema.properties).toEqual({
      body: {
        description: "Names to import.",
        items: { type: "string" },
        type: "array",
      },
    });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual(['["lamp"]']);
  });
});

/**
 * A JSON body composing its schema with `allOf`, `anyOf` or `oneOf` beside the
 * properties it declares itself. Flattened from those alone, the tool sent a
 * body missing what the composition requires, and refused every call that
 * supplied it.
 */
describe("fromOpenAPI, a request body that composes its schema", () => {
  const JOB = (composition: string) => ({
    [composition]: [
      { $ref: "#/components/schemas/Tenant" },
      {
        properties: { queue: { type: "string" } },
        required: ["queue"],
        type: "object",
      },
    ],
    properties: { name: { type: "string" } },
    required: ["name"],
    type: "object",
  });

  const serve = async (composition: string, referenced: boolean) => {
    const sent: unknown[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (_input, init) => {
          sent.push(JSON.parse(String(init?.body)));

          return new Response("{}", {
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
        spec: {
          components: {
            schemas: {
              Job: JOB(composition),
              Tenant: {
                properties: { tenant_id: { type: "string" } },
                required: ["tenant_id"],
                type: "object",
              },
            },
          },
          info: { title: "Jobs", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/jobs": {
              post: {
                operationId: "runJob",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: referenced
                        ? { $ref: "#/components/schemas/Job" }
                        : JOB(composition),
                    },
                  },
                  required: true,
                },
                responses: { "200": { description: "OK" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const call = async (args: Record<string, unknown>) =>
      !(await client.callTool({ arguments: args, name: "runJob" })).isError;

    return { call, client, sent };
  };

  const FULL = { name: "nightly", queue: "batch", tenant_id: "t1" };

  it.each([false, true])(
    "flattens an allOf body with everything it declares (referenced: %s)",
    async (referenced) => {
      const { call, client, sent } = await serve("allOf", referenced);

      const { tools } = await client.listTools();
      expect(Object.keys(tools[0].inputSchema.properties ?? {}).sort()).toEqual(
        ["name", "queue", "tenant_id"],
      );

      expect(await call(FULL)).toBe(true);
      expect(await call({ name: "nightly", queue: "batch" })).toBe(false);
      expect(await call({ queue: "batch", tenant_id: "t1" })).toBe(false);
      expect(sent).toEqual([FULL]);

      await client.close();
    },
  );

  it.each([
    ["anyOf", false],
    ["anyOf", true],
    ["oneOf", false],
    ["oneOf", true],
  ])(
    "sends a body offering alternatives with %s whole, as its schema allows (referenced: %s)",
    async (composition, referenced) => {
      const { call, client, sent } = await serve(composition, referenced);

      const { tools } = await client.listTools();
      expect(Object.keys(tools[0].inputSchema.properties ?? {})).toEqual([
        "body",
      ]);

      const one = { name: "nightly", tenant_id: "t1" };

      expect(await call({ body: one })).toBe(true);
      // Meets both branches, which oneOf forbids and anyOf allows.
      expect(await call({ body: FULL })).toBe(composition === "anyOf");
      expect(await call({ body: { name: "nightly" } })).toBe(false);
      expect(await call({ body: { tenant_id: "t1" } })).toBe(false);
      expect(sent).toEqual(composition === "anyOf" ? [one, FULL] : [one]);

      await client.close();
    },
  );
});

/**
 * A response that offers alternatives with `oneOf`, as a discriminated union
 * does. Each branch requires only the discriminator, so an answer meant for
 * one met both, failed `oneOf`, and a valid response came back as an error.
 */
describe("fromOpenAPI, a response that offers alternatives with oneOf", () => {
  const pet = (flag: string) => ({
    properties: { [flag]: { type: "boolean" }, petType: { type: "string" } },
    required: ["petType"],
    type: "object",
  });

  const callReturning = async (response: unknown, schema: unknown) => {
    const client = await connect(
      await fromOpenAPI({
        fetch: (async () => Response.json(response)) as unknown as typeof fetch,
        outputSchema: true,
        spec: {
          components: { schemas: { Cat: pet("meows"), Dog: pet("barks") } },
          info: { title: "Pets", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/pet": {
              get: {
                operationId: "getPet",
                responses: {
                  "200": {
                    content: { "application/json": { schema } },
                    description: "The pet",
                  },
                },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    await client.listTools();
    const result = await client.callTool({ arguments: {}, name: "getPet" });
    await client.close();

    return result;
  };

  const either = {
    discriminator: { propertyName: "petType" },
    oneOf: [
      { $ref: "#/components/schemas/Cat" },
      { $ref: "#/components/schemas/Dog" },
    ],
  };

  it("returns an answer that meets more than one branch", async () => {
    const dog = { barks: true, petType: "dog" };
    const result = await callReturning(dog, either);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(dog);
  });

  it("returns one nested in a property, too", async () => {
    const owner = { pet: { barks: true, petType: "dog" } };
    const result = await callReturning(owner, {
      properties: { pet: either },
      type: "object",
    });

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(owner);
  });

  it("still fails an answer that meets no branch", async () => {
    const result = await callReturning({ barks: true }, either);

    expect(result.isError).toBe(true);
  });
});

/**
 * A success offered in two JSON media types. The request asks for neither, so
 * the server may answer in either; declared from the first alone, an answer in
 * the other failed validation, and the call was reported as an error.
 */
describe("fromOpenAPI, a success offered in two JSON media types", () => {
  const summary = "application/vnd.widget.summary+json";

  const callReturning = async (body: unknown, contentType: string) => {
    const client = await connect(
      await fromOpenAPI({
        fetch: (async () =>
          Response.json(body, {
            headers: { "content-type": contentType },
          })) as unknown as typeof fetch,
        outputSchema: true,
        spec: {
          info: { title: "Widgets", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/widget": {
              get: {
                operationId: "getWidget",
                responses: {
                  "200": {
                    content: {
                      "application/json": {
                        schema: {
                          properties: { name: { type: "string" } },
                          required: ["name"],
                          type: "object",
                        },
                      },
                      [summary]: {
                        schema: {
                          properties: { count: { type: "integer" } },
                          required: ["count"],
                          type: "object",
                        },
                      },
                    },
                    description: "The widget, in full or summed up",
                  },
                },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    await client.listTools();
    const result = await client.callTool({ arguments: {}, name: "getWidget" });
    await client.close();

    return result;
  };

  it.each([
    [{ name: "sprocket" }, "application/json"],
    [{ count: 3 }, summary],
  ])("returns an answer in either: %j as %s", async (body, contentType) => {
    const result = await callReturning(body, contentType);

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual(body);
  });

  it("still fails an answer that matches neither", async () => {
    const result = await callReturning({ count: "three" }, summary);

    expect(result.isError).toBe(true);
  });
});

/**
 * A type list that names a type twice, as PostHog's document does with
 * `["boolean", "null", "null"]`. Every dialect's meta-schema refuses one, so
 * the tool's input schema failed to compile and every call to the tool failed.
 */
describe("fromOpenAPI, a type list that repeats a member", () => {
  it("advertises each member once and takes calls", async () => {
    const sent: unknown[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (_input, init) => {
          sent.push(JSON.parse(String(init?.body)));

          return new Response("{}", {
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
        spec: {
          components: {
            schemas: {
              Alert: {
                properties: { enabled: { type: ["boolean", "null", "null"] } },
                type: "object",
              },
            },
          },
          info: { title: "Alerts", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/alerts": {
              patch: {
                operationId: "updateAlert",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Alert" },
                    },
                  },
                },
                responses: { "200": { description: "OK" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const { tools } = await client.listTools();
    expect(tools[0].inputSchema.properties?.enabled).toEqual({
      type: ["boolean", "null"],
    });

    const result = await client.callTool({
      arguments: { enabled: null },
      name: "updateAlert",
    });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ enabled: null }]);

    await client.close();
  });
});

/**
 * Patterns with an escape the `u` flag refuses, as OpenAPI 3.0 documents write
 * them, and one in Python's syntax. AJV compiles patterns with that flag, so
 * in the input schema they failed every call before it was sent, and in the
 * output schema the call failed after the API had answered.
 */
// Generators write a nullable reference as `nullable: true` beside the `$ref`
// or a composition, which refuses null whatever `type` says (fastmcp#774).
describe("fromOpenAPI, nullable beside a reference or composition", () => {
  it.each([
    { allOf: [{ $ref: "#/components/schemas/Owner" }] },
    { oneOf: [{ $ref: "#/components/schemas/Owner" }] },
    { $ref: "#/components/schemas/Owner" },
  ])("takes and returns null for %j", async (reference) => {
    const sent: unknown[] = [];
    const answers = [{ owner: null }, { owner: { name: 1 } }];
    const properties = { owner: { ...reference, nullable: true } };
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (_input, init) => {
          sent.push(JSON.parse(String(init?.body)));

          return Response.json(answers.shift());
        }) as typeof fetch,
        outputSchema: true,
        spec: {
          components: {
            schemas: {
              Owner: {
                properties: { name: { type: "string" } },
                type: "object",
              },
              Pet: { properties, required: ["owner"], type: "object" },
            },
          },
          info: { title: "Pets", version: "1.0.0" },
          openapi: "3.0.3",
          paths: {
            "/pet": {
              put: {
                operationId: "updatePet",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: { properties, type: "object" },
                    },
                  },
                  required: true,
                },
                responses: {
                  "200": {
                    content: {
                      "application/json": {
                        schema: { $ref: "#/components/schemas/Pet" },
                      },
                    },
                    description: "The pet",
                  },
                },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const result = await client.callTool({
      arguments: { owner: null },
      name: "updatePet",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({ owner: null });
    expect(sent).toEqual([{ owner: null }]);

    // Still held to the reference when it is not null.
    const mismatch = await client.callTool({
      arguments: { owner: { name: "Ada" } },
      name: "updatePet",
    });
    expect(mismatch.isError).toBe(true);

    await client.close();
  });

  it("keeps the readOnly of the component a nullable reference names", async () => {
    const client = await connect(
      await fromOpenAPI({
        fetch: (async () => Response.json({})) as typeof fetch,
        spec: {
          components: {
            schemas: {
              DeletedAt: { readOnly: true, type: "string" },
              Pet: {
                properties: {
                  deletedAt: {
                    allOf: [{ $ref: "#/components/schemas/DeletedAt" }],
                    nullable: true,
                  },
                  name: { type: "string" },
                },
                required: ["deletedAt", "name"],
                type: "object",
              },
            },
          },
          info: { title: "Pets", version: "1.0.0" },
          openapi: "3.0.3",
          paths: {
            "/pet": {
              post: {
                operationId: "addPet",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: { $ref: "#/components/schemas/Pet" },
                    },
                  },
                  required: true,
                },
                responses: { "200": { description: "The pet" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const { tools } = await client.listTools();
    const result = await client.callTool({
      arguments: { name: "Rex" },
      name: "addPet",
    });

    expect(tools[0].inputSchema.required).toEqual(["name"]);
    expect(result.isError).toBeFalsy();

    await client.close();
  });
});

describe("fromOpenAPI, a pattern AJV cannot compile as written", () => {
  it("checks input against it and returns structured output", async () => {
    const sent: unknown[] = [];
    const code = { pattern: String.raw`^[A-Z0-9\_]+$`, type: "string" };
    const opensAt = { pattern: String.raw`^\d{2}\:\d{2}$`, type: "string" };
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (_input, init) => {
          const body = JSON.parse(String(init?.body));
          sent.push(body);

          return Response.json({ code: body.code, opensAt: body.opensAt });
        }) as typeof fetch,
        outputSchema: true,
        spec: {
          info: { title: "Shops", version: "1.0.0" },
          openapi: "3.0.3",
          paths: {
            "/shops": {
              post: {
                operationId: "addShop",
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        properties: {
                          code,
                          name: { pattern: "(?i)^[a-z]+$", type: "string" },
                          opensAt,
                        },
                        type: "object",
                      },
                    },
                  },
                },
                responses: {
                  "200": {
                    content: {
                      "application/json": {
                        schema: {
                          properties: { code, opensAt },
                          type: "object",
                        },
                      },
                    },
                    description: "The shop",
                  },
                },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const refused = await client.callTool({
      arguments: { code: "shop-1", opensAt: "09:30" },
      name: "addShop",
    });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toMatch(/code: must match pattern/);
    expect(sent).toEqual([]);

    const result = await client.callTool({
      arguments: { code: "SHOP_1", name: "Corner", opensAt: "09:30" },
      name: "addShop",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      code: "SHOP_1",
      opensAt: "09:30",
    });
    expect(sent).toEqual([
      { code: "SHOP_1", name: "Corner", opensAt: "09:30" },
    ]);

    await client.close();
  });

  // The key of `patternProperties` is compiled as a `pattern` is, and was
  // left as written: every call threw (fastmcp#767).
  it("returns structured output under a patternProperties key with one", async () => {
    const client = await connect(
      await fromOpenAPI({
        fetch: (async () =>
          Response.json({ "x-color": "blue", "y-size": 3 })) as typeof fetch,
        outputSchema: true,
        spec: {
          info: { title: "Lamps", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/lamps/{id}": {
              get: {
                operationId: "getLamp",
                parameters: [
                  { in: "path", name: "id", schema: { type: "string" } },
                ],
                responses: {
                  "200": {
                    content: {
                      "application/json": {
                        schema: {
                          additionalProperties: false,
                          patternProperties: {
                            [String.raw`(?i)^y-`]: { type: "integer" },
                            [String.raw`^x\-`]: { type: "string" },
                          },
                          type: "object",
                        },
                      },
                    },
                    description: "The lamp",
                  },
                },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const result = await client.callTool({
      arguments: { id: "W1" },
      name: "getLamp",
    });
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      "x-color": "blue",
      "y-size": 3,
    });

    await client.close();
  });
});

/**
 * A `PATCH` body that must change at least one field. Flattened, its fields
 * were arguments beside the path parameter, the limit was lost, and a call
 * with the path parameter alone sent `{}`.
 */
describe("fromOpenAPI, a body that limits how many keys it holds", () => {
  it("takes the body whole and holds it to the limit", async () => {
    const sent: unknown[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (_input, init) => {
          sent.push(JSON.parse(String(init?.body)));

          return Response.json({});
        }) as typeof fetch,
        spec: {
          info: { title: "Users", version: "1.0.0" },
          openapi: "3.1.0",
          paths: {
            "/users/{id}": {
              patch: {
                operationId: "updateUser",
                parameters: [
                  { in: "path", name: "id", schema: { type: "string" } },
                ],
                requestBody: {
                  content: {
                    "application/json": {
                      schema: {
                        minProperties: 1,
                        properties: {
                          email: { type: "string" },
                          name: { type: "string" },
                        },
                        type: "object",
                      },
                    },
                  },
                  required: true,
                },
                responses: { "200": { description: "OK" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const { tools } = await client.listTools();
    expect(Object.keys(tools[0].inputSchema.properties ?? {})).toEqual([
      "id",
      "body",
    ]);

    const refused = await client.callTool({
      arguments: { body: {}, id: "42" },
      name: "updateUser",
    });
    expect(refused.isError).toBe(true);
    expect(sent).toEqual([]);

    const result = await client.callTool({
      arguments: { body: { name: "Ada" }, id: "42" },
      name: "updateUser",
    });
    expect(result.isError).toBeFalsy();
    expect(sent).toEqual([{ name: "Ada" }]);

    await client.close();
  });
});

describe("fromOpenAPI, an exploded query object with nested values", () => {
  // The same object in a form body was already sent this way; in the query,
  // each nested value went as JSON, `range={"gte":2,"lte":null}`.
  it("sends each nested value as a form field, not as JSON", async () => {
    const requested: string[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (input) => {
          requested.push(String(input));

          return new Response("{}", {
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
        spec: {
          info: { title: "Widgets", version: "1.0.0" },
          openapi: "3.0.3",
          paths: {
            "/widgets": {
              get: {
                operationId: "findWidgets",
                parameters: [
                  {
                    in: "query",
                    name: "filter",
                    schema: {
                      properties: {
                        empty: { items: { type: "string" }, type: "array" },
                        range: {
                          properties: {
                            gte: { type: "integer" },
                            lte: { nullable: true, type: "integer" },
                          },
                          type: "object",
                        },
                        status: { type: "string" },
                        tags: { items: { type: "string" }, type: "array" },
                      },
                      type: "object",
                    },
                  },
                ],
                responses: { 200: { description: "OK" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const result = await client.callTool({
      arguments: {
        filter: {
          empty: [],
          range: { gte: 2, lte: null },
          status: "open",
          tags: ["a", "b"],
        },
      },
      name: "findWidgets",
    });

    expect(result.isError).toBeFalsy();
    expect(requested).toHaveLength(1);
    expect([...new URL(requested[0]).searchParams]).toEqual([
      ["range[gte]", "2"],
      ["status", "open"],
      ["tags", "a"],
      ["tags", "b"],
    ]);

    await client.close();
  });
});

describe("fromOpenAPI, a deepObject query parameter", () => {
  // A nested value went as JSON, `filter[range]={"gte":2}`, and the array was
  // left out of the request altogether.
  it("brackets a nested value and sends an array", async () => {
    const requested: string[] = [];
    const client = await connect(
      await fromOpenAPI({
        fetch: (async (input) => {
          requested.push(String(input));

          return new Response("{}", {
            headers: { "content-type": "application/json" },
          });
        }) as typeof fetch,
        spec: {
          info: { title: "Charges", version: "1.0.0" },
          openapi: "3.0.3",
          paths: {
            "/charges": {
              get: {
                operationId: "listCharges",
                parameters: [
                  {
                    explode: true,
                    in: "query",
                    name: "expand",
                    schema: { items: { type: "string" }, type: "array" },
                    style: "deepObject",
                  },
                  {
                    explode: true,
                    in: "query",
                    name: "created",
                    schema: {
                      properties: {
                        range: {
                          properties: { gte: { type: "integer" } },
                          type: "object",
                        },
                      },
                      type: "object",
                    },
                    style: "deepObject",
                  },
                ],
                responses: { 200: { description: "OK" } },
              },
            },
          },
          servers: [{ url: "https://api.example.com" }],
        },
      }),
    );

    const result = await client.callTool({
      arguments: {
        created: { range: { gte: 2 } },
        expand: ["customer", "invoice"],
      },
      name: "listCharges",
    });

    expect(result.isError).toBeFalsy();
    expect(requested).toHaveLength(1);
    expect([...new URL(requested[0]).searchParams]).toEqual([
      ["created[range][gte]", "2"],
      ["expand[]", "customer"],
      ["expand[]", "invoice"],
    ]);

    await client.close();
  });
});

describe("fromOpenAPI, an integer a number cannot hold", () => {
  // Beyond 2^53, so parsing rounds the ID to 1234567890123456800.
  const BODY = '{"id":1234567890123456789,"name":"Rex"}';

  const PET = {
    properties: {
      id: { format: "int64", type: "integer" },
      name: { type: "string" },
    },
    type: "object",
  };

  const petServer = (body: string, schema?: object) =>
    fromOpenAPI({
      fetch: (async () =>
        new Response(body, {
          headers: { "content-type": "application/json" },
        })) as unknown as typeof fetch,
      spec: {
        info: { title: "Pets", version: "1.0.0" },
        openapi: "3.0.3",
        paths: {
          "/pet": {
            get: {
              operationId: "getPet",
              responses: {
                200: {
                  description: "OK",
                  ...(schema && {
                    content: { "application/json": { schema } },
                  }),
                },
              },
            },
          },
        },
        servers: [{ url: "https://api.example.com" }],
      },
    });

  // The text was written back from the parsed object, naming another pet.
  it.each([
    ["without an output schema", undefined],
    ["with an output schema", PET],
  ])("sends the body's own text %s", async (_label, schema) => {
    const client = await connect(await petServer(BODY, schema));

    await client.listTools();

    expect(await client.callTool({ arguments: {}, name: "getPet" })).toEqual({
      content: [{ text: BODY, type: "text" }],
      // Parsed, so the ID here is the nearest number.
      structuredContent: JSON.parse(BODY),
    });

    await client.close();
  });

  it("sends the body's own text for an array", async () => {
    const body = "[1234567890123456789]";
    const client = await connect(await petServer(body));

    expect(await client.callTool({ arguments: {}, name: "getPet" })).toEqual({
      content: [{ text: body, type: "text" }],
    });

    await client.close();
  });

  it("writes the text from the parsed value when no integer is rounded", async () => {
    const pet = { id: 42, name: "Rex" };
    const object = await connect(
      await petServer(JSON.stringify(pet, null, 4), PET),
    );
    const array = await connect(await petServer("[42]"));

    await object.listTools();

    expect(await object.callTool({ arguments: {}, name: "getPet" })).toEqual({
      content: [{ text: JSON.stringify(pet), type: "text" }],
      structuredContent: pet,
    });
    expect(await array.callTool({ arguments: {}, name: "getPet" })).toEqual({
      content: [{ text: "[\n  42\n]", type: "text" }],
    });

    await object.close();
    await array.close();
  });
});
