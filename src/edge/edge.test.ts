import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import * as v from "valibot";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { EdgeViteMCP } from "./index.js";

/**
 * Edge server tests for the 2026-07-28 revision.
 *
 * The `initialize` handshake and `ping` are gone from the protocol, so the
 * tests that covered them are gone too — capability discovery is now
 * `server/discover`, and every request is self-contained.
 *
 * The streamable transport answers with SSE unless the caller opts out, so
 * responses are parsed through a helper rather than `response.json()`.
 */

const MCP_HEADERS = {
  Accept: "application/json, text/event-stream",
  "Content-Type": "application/json",
};

type JsonRpcResponse = {
  error?: { code: number; message: string };
  id: number;
  jsonrpc: string;
  result: Record<string, unknown>;
};

/** Parses either a plain JSON body or a single SSE `data:` frame. */
const readRpc = async (response: Response): Promise<JsonRpcResponse> => {
  const text = await response.text();

  if (text.startsWith("event:") || text.startsWith("data:")) {
    const line = text
      .split("\n")
      .find((candidate) => candidate.startsWith("data:"));

    return JSON.parse(line!.slice("data:".length).trim());
  }

  return JSON.parse(text);
};

/**
 * Every 2026-07-28 request carries its protocol version and client
 * capabilities in `_meta`; without the envelope the server classifies the
 * request as 2025-era, where methods like `server/discover` do not exist.
 */
// Note: the SDK's `LATEST_PROTOCOL_VERSION` is the *legacy* handshake
// constant (2025-11-25). The modern era is identified by this literal.
const MODERN_PROTOCOL_VERSION = "2026-07-28";

const envelope = {
  [CLIENT_CAPABILITIES_META_KEY]: {},
  [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
};

const call = async (
  server: EdgeViteMCP,
  method: string,
  params: Record<string, unknown> = {},
  path = "/mcp",
): Promise<JsonRpcResponse> => {
  const response = await server.fetch(
    new Request(`http://localhost${path}`, {
      body: JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method,
        params: { ...params, _meta: envelope },
      }),
      // SEP-2243 requires the standard MCP request headers on streamable
      // POSTs: `Mcp-Method` always, and `Mcp-Name` whenever the body names a
      // target (`params.name` or `params.uri`). The server rejects a
      // header/body mismatch with -32020. `MCP-Protocol-Version` has to agree
      // with the version the envelope names, and later SDK releases refuse a
      // request that leaves it out.
      headers: {
        ...MCP_HEADERS,
        "Mcp-Method": method,
        "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
        ...(typeof params.name === "string"
          ? { "Mcp-Name": params.name }
          : typeof params.uri === "string"
            ? { "Mcp-Name": params.uri }
            : {}),
      },
      method: "POST",
    }),
  );

  expect(response.status).toBe(200);
  return readRpc(response);
};

const makeServer = () =>
  new EdgeViteMCP({ name: "TestServer", version: "1.0.0" });

describe("EdgeViteMCP", () => {
  it("advertises itself through server/discover", async () => {
    const body = await call(makeServer(), "server/discover");

    expect(body.jsonrpc).toBe("2.0");
    expect(body.id).toBe(1);
    expect(body.result).toBeDefined();
  });

  it("advertises the description it was given in serverInfo", async () => {
    const serverInfo = async (server: EdgeViteMCP) =>
      (
        (await call(server, "server/discover")).result._meta as Record<
          string,
          unknown
        >
      )["io.modelcontextprotocol/serverInfo"];

    expect(
      await serverInfo(
        new EdgeViteMCP({
          description: "MCP server running on Cloudflare Workers",
          name: "TestServer",
          version: "1.0.0",
        }),
      ),
    ).toEqual({
      description: "MCP server running on Cloudflare Workers",
      name: "TestServer",
      version: "1.0.0",
    });
    expect(await serverInfo(makeServer())).toStrictEqual({
      name: "TestServer",
      version: "1.0.0",
    });
  });

  it("should list tools", async () => {
    const server = makeServer();

    server.addTool({
      description: "Greet someone",
      execute: async ({ name }) => `Hello, ${name}!`,
      name: "greet",
      parameters: z.object({ name: z.string() }),
    });

    const body = await call(server, "tools/list");
    const tools = (body.result as { tools: { name: string }[] }).tools;

    expect(tools).toHaveLength(1);
    expect(tools[0].name).toBe("greet");
  });

  // They were dropped, so a client could not tell a read-only tool on the edge
  // server from one that deletes, as it could the same tool on `ViteMCP`.
  it("lists a tool's annotations", async () => {
    const server = makeServer();
    const annotations = {
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
      readOnlyHint: true,
      title: "Find a user",
    };

    server.addTool({
      annotations,
      description: "Look a user up",
      execute: async () => "found",
      name: "find-user",
      parameters: z.object({}),
    });

    const body = await call(server, "tools/list");
    const [tool] = (body.result as { tools: Record<string, unknown>[] }).tools;

    expect(tool.annotations).toEqual(annotations);
  });

  it("lists a tool without annotations without any", async () => {
    const server = makeServer();

    server.addTool({
      description: "Greet someone",
      execute: async () => "Hello!",
      name: "greet",
      parameters: z.object({}),
    });

    const body = await call(server, "tools/list");
    const [tool] = (body.result as { tools: Record<string, unknown>[] }).tools;

    expect(tool).not.toHaveProperty("annotations");
  });

  // Dropped as well, so the link from a tool to its MCP Apps UI, which
  // `ViteMCP` lists, was lost on the edge server.
  it("lists a tool's _meta, such as the link to its MCP Apps UI", async () => {
    const server = makeServer();

    server.addResource({
      load: async () => "<html>A chart</html>",
      mimeType: "text/html;profile=mcp-app",
      name: "Chart",
      uri: "ui://chart/app.html",
    });
    server.addTool({
      _meta: { ui: { resourceUri: "ui://chart/app.html" } },
      description: "Chart a series",
      execute: async () => "charted",
      name: "chart",
      parameters: z.object({}),
    });

    const listed = await call(server, "tools/list");
    const [tool] = (listed.result as { tools: Record<string, unknown>[] })
      .tools;

    expect(tool._meta).toEqual({ ui: { resourceUri: "ui://chart/app.html" } });

    const read = await call(server, "resources/read", {
      uri: (tool._meta as { ui: { resourceUri: string } }).ui.resourceUri,
    });

    expect(read.result.contents).toEqual([
      {
        mimeType: "text/html;profile=mcp-app",
        text: "<html>A chart</html>",
        uri: "ui://chart/app.html",
      },
    ]);
  });

  it("lists a tool without _meta without any", async () => {
    const server = makeServer();

    server.addTool({
      description: "Greet someone",
      execute: async () => "Hello!",
      name: "greet",
      parameters: z.object({}),
    });

    const body = await call(server, "tools/list");
    const [tool] = (body.result as { tools: Record<string, unknown>[] }).tools;

    expect(tool).not.toHaveProperty("_meta");
  });

  it("should call a tool", async () => {
    const server = makeServer();

    server.addTool({
      description: "Greet someone",
      execute: async ({ name }) => `Hello, ${name}!`,
      name: "greet",
      parameters: z.object({ name: z.string() }),
    });

    const body = await call(server, "tools/call", {
      arguments: { name: "World" },
      name: "greet",
    });

    const content = (body.result as { content: { text: string }[] }).content;
    expect(content[0].text).toBe("Hello, World!");
  });

  // The SDK failed on it as it sent the response, after the request was
  // marked answered, so the client waited on a call that never returned
  // (fastmcp#754).
  it("answers a tool result JSON cannot hold with an error instead of no reply", async () => {
    const server = makeServer();

    server.addTool({
      description: "Reads a row",
      execute: async () =>
        ({
          content: [{ text: "row", type: "text" }],
          structuredContent: { id: 12345678901234567890n },
        }) as never,
      name: "read_row",
    });

    const body = await call(server, "tools/call", {
      arguments: {},
      name: "read_row",
    });

    expect(body.result.isError).toBe(true);
    expect(body.result.content).toEqual([
      {
        text: 'Tool "read_row" returned a result that cannot be serialized as JSON: Do not know how to serialize a BigInt',
        type: "text",
      },
    ]);
  });

  // Passed on as it was, a block was answered as a success with no content,
  // and what the tool returned never reached the client (fastmcp#799).
  it.each([
    { text: "Hello", type: "text" },
    { data: "aGk=", mimeType: "image/png", type: "image" },
    { name: "report", type: "resource_link", uri: "file:///report.pdf" },
  ])("answers a single $type block a tool returns with it", async (block) => {
    const server = makeServer();

    server.addTool({
      description: "Returns one block",
      execute: async () => block,
      name: "single",
    });

    const body = await call(server, "tools/call", {
      arguments: {},
      name: "single",
    });

    expect(body.result.isError).toBeUndefined();
    expect(body.result.content).toEqual([block]);
  });

  // A plain object was answered as a success with no content, and a number
  // failed the request.
  it.each([{ temperature: 21 }, 21, undefined, null])(
    "answers a tool result with no content, %j, with an error that says what to return",
    async (result) => {
      const server = makeServer();

      server.addTool({
        description: "Returns no content",
        execute: async () => result as never,
        name: "bare",
      });

      const body = await call(server, "tools/call", {
        arguments: {},
        name: "bare",
      });

      expect(body.result.isError).toBe(true);
      expect(body.result.content).toEqual([
        {
          text: 'Tool "bare" returned no content: return a string, a content block, or an object with a `content` list.',
          type: "text",
        },
      ]);
    },
  );

  it("should list and read resources", async () => {
    const server = makeServer();

    server.addResource({
      description: "A test resource",
      load: async () => "resource contents",
      mimeType: "text/plain",
      name: "Test Resource",
      uri: "test://resource",
    });

    const listed = await call(server, "resources/list");
    const resources = (listed.result as { resources: { uri: string }[] })
      .resources;
    expect(resources).toHaveLength(1);
    expect(resources[0].uri).toBe("test://resource");

    const read = await call(server, "resources/read", {
      uri: "test://resource",
    });
    const contents = (read.result as { contents: { text: string }[] }).contents;
    expect(contents[0].text).toBe("resource contents");
  });

  // As a `ViteMCP` resource's may, such as the files of a folder. The list was
  // spread into a single content, with neither `text` nor `blob`, which a
  // client refuses.
  it("reads each entry of a list that load returns as a content of its own", async () => {
    const server = makeServer();

    server.addResource({
      load: async () => [
        { text: "First" },
        {
          mimeType: "text/markdown",
          text: "# Second",
          uri: "file:///logs/second.md",
        },
        { blob: "AAEC", uri: undefined },
      ],
      mimeType: "text/plain",
      name: "Logs",
      uri: "file:///logs",
    });

    const read = await call(server, "resources/read", { uri: "file:///logs" });

    expect(read.result.contents).toEqual([
      { mimeType: "text/plain", text: "First", uri: "file:///logs" },
      {
        mimeType: "text/markdown",
        text: "# Second",
        uri: "file:///logs/second.md",
      },
      { blob: "AAEC", mimeType: "text/plain", uri: "file:///logs" },
    ]);
  });

  it("reads an empty list that load returns as no contents", async () => {
    const server = makeServer();

    server.addResource({
      load: async () => [],
      name: "Empty folder",
      uri: "file:///empty",
    });

    const read = await call(server, "resources/read", { uri: "file:///empty" });

    expect(read.result.contents).toEqual([]);
  });

  it("should list and get prompts", async () => {
    const server = makeServer();

    server.addPrompt({
      arguments: [{ name: "topic", required: true }],
      description: "A test prompt",
      load: async (args) => `Tell me about ${args.topic}`,
      name: "explain",
    });

    const listed = await call(server, "prompts/list");
    const prompts = (listed.result as { prompts: { name: string }[] }).prompts;
    expect(prompts).toHaveLength(1);
    expect(prompts[0].name).toBe("explain");

    const got = await call(server, "prompts/get", {
      arguments: { topic: "otters" },
      name: "explain",
    });
    const messages = (
      got.result as { messages: { content: { text: string } }[] }
    ).messages;
    expect(messages[0].content.text).toBe("Tell me about otters");
  });

  // The SDK answers `prompts/get` with exactly what the prompt's handler
  // returns, and that was `messages` alone.
  it("returns the prompt's description from prompts/get", async () => {
    const server = makeServer();

    server.addPrompt({
      description: "A test prompt",
      load: async () => "Hello",
      name: "greet",
    });

    const got = await call(server, "prompts/get", { name: "greet" });

    expect(got.result).toMatchObject({
      description: "A test prompt",
      messages: [{ content: { text: "Hello", type: "text" }, role: "user" }],
    });
  });

  // The SDK answers with an error's own numeric `code` when it has one, and
  // ordinary errors carry one: gRPC clients use 14, so that reached the client
  // as the JSON-RPC error code, with the error's `data`.
  it.each([
    ["resources/read", { uri: "test://failing" }],
    ["prompts/get", { name: "failing" }],
  ])(
    "answers -32603 when the handler behind %s throws an error with a code of its own",
    async (method, params) => {
      const server = makeServer();
      const fail = async (): Promise<never> => {
        throw Object.assign(new Error("Upstream is unavailable"), {
          code: 14,
          data: { host: "10.0.0.7" },
        });
      };

      server.addResource({
        load: fail,
        name: "failing",
        uri: "test://failing",
      });
      server.addPrompt({ load: fail, name: "failing" });

      const { error } = await call(server, method, params);

      expect(error).toStrictEqual({
        code: -32603,
        message: "Upstream is unavailable",
      });
    },
  );

  // The SDK refuses to register a name or URI twice, and the server is built
  // for every request, so adding one again failed every request with a 500.
  it("replaces a tool added again under the same name", async () => {
    const server = makeServer();

    for (const version of ["v1", "v2"]) {
      server.addTool({
        description: version,
        execute: async () => version,
        name: "greet",
      });
    }

    const listed = await call(server, "tools/list");
    const tools = (listed.result as { tools: { description: string }[] }).tools;
    expect(tools.map((tool) => tool.description)).toEqual(["v2"]);

    const called = await call(server, "tools/call", {
      arguments: {},
      name: "greet",
    });
    const content = (called.result as { content: { text: string }[] }).content;
    expect(content.map((block) => block.text)).toEqual(["v2"]);
  });

  it("replaces a prompt added again under the same name", async () => {
    const server = makeServer();

    for (const version of ["v1", "v2"]) {
      server.addPrompt({
        description: version,
        load: async () => version,
        name: "brief",
      });
    }

    const listed = await call(server, "prompts/list");
    const prompts = (listed.result as { prompts: { description: string }[] })
      .prompts;
    expect(prompts.map((prompt) => prompt.description)).toEqual(["v2"]);

    const got = await call(server, "prompts/get", { name: "brief" });
    const messages = (
      got.result as { messages: { content: { text: string } }[] }
    ).messages;
    expect(messages.map((message) => message.content.text)).toEqual(["v2"]);
  });

  it("replaces a resource added again under the same URI", async () => {
    const server = makeServer();

    for (const version of ["v1", "v2"]) {
      server.addResource({
        load: async () => version,
        name: version,
        uri: "test://greeting",
      });
    }

    const listed = await call(server, "resources/list");
    const resources = (listed.result as { resources: { name: string }[] })
      .resources;
    expect(resources.map((resource) => resource.name)).toEqual(["v2"]);

    const read = await call(server, "resources/read", {
      uri: "test://greeting",
    });
    const contents = (read.result as { contents: { text: string }[] }).contents;
    expect(contents.map((body) => body.text)).toEqual(["v2"]);
  });

  // The SDK calls a handler that declares no schema with its request context
  // alone, which used to reach `execute` and `load` as their arguments.
  it("hands a tool without parameters no arguments", async () => {
    const server = makeServer();
    const received: unknown[] = [];

    server.addTool({
      description: "Report status",
      execute: async (params) => {
        received.push(params);
        return "ok";
      },
      name: "status",
    });

    await call(server, "tools/call", { arguments: {}, name: "status" });

    expect(received).toEqual([undefined]);
  });

  it("hands a prompt without arguments an empty object", async () => {
    const server = makeServer();
    const received: unknown[] = [];

    server.addPrompt({
      load: async (args) => {
        received.push(args);
        return "Summarise the last deploy.";
      },
      name: "summary",
    });

    await call(server, "prompts/get", { name: "summary" });

    expect(received).toEqual([{}]);
  });

  // Zod reads an argument through the prototype chain, so one named like a
  // member of `Object.prototype` arrived as a function when it was left out,
  // and the request failed.
  it("lets an optional prompt argument named like an Object.prototype member be left out", async () => {
    const server = makeServer();
    const received: unknown[] = [];

    server.addPrompt({
      arguments: [{ name: "toString" }],
      load: async (args) => {
        received.push(args);
        return "Summarise the last deploy.";
      },
      name: "summary",
    });

    const got = await call(server, "prompts/get", {
      arguments: {},
      name: "summary",
    });

    expect(got.error).toBeUndefined();
    expect(received).toEqual([{}]);
  });

  // `prompts/get` may leave `arguments` out, and the SDK validates the map as
  // it was sent: a prompt whose arguments were all optional refused the call.
  it("hands a prompt called without an argument map an empty one", async () => {
    const server = makeServer();
    const received: unknown[] = [];

    server.addPrompt({
      arguments: [{ name: "topic" }],
      load: async (args) => {
        received.push(args);
        return "Summarise the last deploy.";
      },
      name: "summary",
    });

    const got = await call(server, "prompts/get", { name: "summary" });

    expect(got.error).toBeUndefined();
    expect(received).toEqual([{}]);
  });

  // The same, for a tool's parameters: the call failed as an input validation
  // error.
  it("lets an optional tool parameter named like an Object.prototype member be left out", async () => {
    const server = makeServer();
    const received: unknown[] = [];

    server.addTool({
      description: "Deploy",
      execute: async (args) => {
        received.push(args);
        return "ok";
      },
      name: "deploy",
      parameters: z.object({ constructor: z.string().optional() }),
    });

    const got = await call(server, "tools/call", {
      arguments: {},
      name: "deploy",
    });

    expect(got.result).not.toHaveProperty("isError");
    expect(received).toEqual([{}]);
  });

  // Valibot carries no JSON Schema of its own, and the SDK refuses to list a
  // tool without one — which failed `tools/list` for every tool on the server,
  // not only the Valibot one.
  it("serves a tool written with Valibot", async () => {
    const server = makeServer();

    server.addTool({
      description: "Greet someone",
      execute: async ({ name }) => `Hello, ${name}!`,
      name: "greet",
      parameters: v.object({ name: v.pipe(v.string(), v.trim()) }),
    });

    const listed = await call(server, "tools/list");
    const [tool] = (
      listed.result as { tools: { inputSchema: unknown; name: string }[] }
    ).tools;

    expect(tool).toMatchObject({
      inputSchema: {
        additionalProperties: false,
        properties: { name: { type: "string" } },
        required: ["name"],
        type: "object",
      },
      name: "greet",
    });

    // Validated by Valibot itself, so the transform reaches `execute`.
    const called = await call(server, "tools/call", {
      arguments: { name: "  World " },
      name: "greet",
    });

    expect(
      (called.result as { content: { text: string }[] }).content[0].text,
    ).toBe("Hello, World!");
  });

  it("leaves out a tool whose schema cannot be advertised, and serves the rest", async () => {
    const error = vi.fn();
    const noop = () => {};
    const server = new EdgeViteMCP({
      logger: { debug: noop, error, info: noop, log: noop, warn: noop },
      name: "TestServer",
      version: "1.0.0",
    });

    server.addTool({
      description: "Greet someone",
      execute: async ({ name }) => `Hello, ${name}!`,
      name: "greet",
      parameters: z.object({ name: z.string() }),
    });
    server.addTool({
      description: "Written with a library that carries no JSON Schema",
      execute: async () => "unreachable",
      name: "opaque",
      parameters: {
        "~standard": {
          validate: (value: unknown) => ({ value }),
          vendor: "hand-rolled",
          version: 1 as const,
        },
      },
    });

    for (let request = 0; request < 2; request++) {
      const listed = await call(server, "tools/list");

      expect(
        (listed.result as { tools: { name: string }[] }).tools.map(
          (tool) => tool.name,
        ),
      ).toEqual(["greet"]);
    }

    // Reported once, not on every request.
    expect(error).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledWith(
      '[EdgeViteMCP] Tool "opaque" is not served:',
      expect.objectContaining({
        message: expect.stringContaining('"hand-rolled"'),
      }),
    );
  });

  // Zod refuses to convert a schema holding a `Date`, and the SDK asks while
  // it answers `tools/list`, so the one tool failed the list for both.
  it("lists every tool when one's schema holds what JSON Schema cannot say", async () => {
    const server = new EdgeViteMCP({ name: "TestServer", version: "1.0.0" });

    server.addTool({
      description: "Greet someone",
      execute: async ({ name }) => `Hello, ${name}!`,
      name: "greet",
      parameters: z.object({ name: z.string() }),
    });
    server.addTool({
      description: "Schedule something",
      execute: async () => "scheduled",
      name: "schedule",
      parameters: z.object({ at: z.date() }),
    });

    const listed = await call(server, "tools/list");

    expect(listed.error).toBeUndefined();

    const { tools } = listed.result as {
      tools: { inputSchema: { properties: unknown }; name: string }[];
    };

    expect(tools.map((tool) => tool.name)).toEqual(["greet", "schedule"]);
    // Only the part that cannot be said is left open.
    expect(tools[1].inputSchema.properties).toEqual({ at: {} });
  });

  it("serves custom routes alongside the MCP endpoint", async () => {
    const server = makeServer();
    server.getApp().get("/health", (c) => c.text("ok"));

    const response = await server.fetch(new Request("http://localhost/health"));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe("ok");
  });

  it("should return an error for invalid JSON", async () => {
    const response = await makeServer().fetch(
      new Request("http://localhost/mcp", {
        body: "not json",
        headers: MCP_HEADERS,
        method: "POST",
      }),
    );

    expect(response.status).toBeGreaterThanOrEqual(400);
  });

  it("should reject a request that does not accept event-stream", async () => {
    const response = await makeServer().fetch(
      new Request("http://localhost/mcp", {
        body: JSON.stringify({
          id: 1,
          jsonrpc: "2.0",
          method: "tools/list",
          params: {},
        }),
        headers: { Accept: "text/plain", "Content-Type": "application/json" },
        method: "POST",
      }),
    );

    expect(response.status).toBe(406);
  });

  it("should allow a custom MCP path", async () => {
    const server = new EdgeViteMCP({
      mcpPath: "/api/mcp",
      name: "TestServer",
      version: "1.0.0",
    });

    // A tool has to exist for `tools/list` to be registered at all — the SDK
    // only wires up a capability's handlers once something uses it.
    server.addTool({
      description: "Greet someone",
      execute: async ({ name }) => `Hello, ${name}!`,
      name: "greet",
      parameters: z.object({ name: z.string() }),
    });

    const body = await call(server, "tools/list", {}, "/api/mcp");
    const tools = (body.result as { tools: { name: string }[] }).tools;
    expect(tools).toHaveLength(1);

    // The default path must not respond on this server.
    const wrongPath = await server.fetch(
      new Request("http://localhost/mcp", { method: "POST" }),
    );
    expect(wrongPath.status).toBe(404);
  });
});

/**
 * The MCP endpoint's request body cap. The Node transport has always had one;
 * this entry point handed the request straight to the SDK, which reads whatever
 * it is given in full.
 */
describe("EdgeViteMCP request body cap", () => {
  const MIB = 1024 * 1024;

  /** A server whose one tool reports how much it was sent. */
  const measuring = (options: { maxBodySize?: number } = {}) => {
    const received: number[] = [];
    const server = new EdgeViteMCP({
      name: "TestServer",
      version: "1.0.0",
      ...options,
    });

    server.addTool({
      description: "Reports the size of what it was sent",
      execute: async ({ blob }) => {
        received.push(blob.length);
        return `received ${blob.length}`;
      },
      name: "measure",
      parameters: z.object({ blob: z.string() }),
    });

    return { received, server };
  };

  const post = (server: EdgeViteMCP, body: ReadableStream | string) =>
    server.fetch(
      new Request("http://localhost/mcp", {
        body,
        duplex: "half",
        headers: {
          ...MCP_HEADERS,
          "Mcp-Method": "tools/call",
          "Mcp-Name": "measure",
          "MCP-Protocol-Version": MODERN_PROTOCOL_VERSION,
        },
        method: "POST",
      }),
    );

  const callWith = (characters: number) =>
    JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        _meta: envelope,
        arguments: { blob: "x".repeat(characters) },
        name: "measure",
      },
    });

  it("refuses a body over 1 MiB by default", async () => {
    const { received, server } = measuring();
    const response = await post(server, callWith(2 * MIB));

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_request",
      error_description: "Request body exceeds 1 MiB",
    });
    expect(received).toEqual([]);
  });

  it("stops reading a body of undeclared length once it passes the cap", async () => {
    const { server } = measuring();
    const chunk = new Uint8Array(64 * 1024).fill(0x20);
    let pulled = 0;
    let cancelled = false;

    // No Content-Length to refuse up front, as with a chunked upload: the cap
    // has to be enforced on the bytes actually read.
    const response = await post(
      server,
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
        pull(controller) {
          pulled += 1;

          if (pulled > 64) {
            controller.close();
            return;
          }

          controller.enqueue(chunk);
        },
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      error_description: "Request body exceeds 1 MiB",
    });

    // 4 MiB were on offer; reading stopped just past the first.
    expect(cancelled).toBe(true);
    expect(pulled).toBeLessThan(24);
  });

  it("answers a body that fails mid-stream instead of throwing", async () => {
    const noop = () => {};
    const server = new EdgeViteMCP({
      logger: { debug: noop, error: noop, info: noop, log: noop, warn: noop },
      name: "TestServer",
      version: "1.0.0",
    });
    let pulled = 0;

    const response = await post(
      server,
      new ReadableStream<Uint8Array>({
        pull(controller) {
          pulled += 1;

          if (pulled === 1) {
            controller.enqueue(new Uint8Array(16));
            return;
          }

          controller.error(new Error("client went away"));
        },
      }),
    );

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: "invalid_request",
      error_description: "Request body could not be read",
    });
  });

  it("accepts a larger body when maxBodySize is raised", async () => {
    const { received, server } = measuring({ maxBodySize: 4 * MIB });
    const response = await post(server, callWith(2 * MIB));

    expect(response.status).toBe(200);
    expect(received).toEqual([2 * MIB]);
  });

  // The SDK reads the body again, under a cap of its own: 4 MiB by default.
  it("accepts a body under a maxBodySize raised past the SDK's 4 MiB", async () => {
    const { received, server } = measuring({ maxBodySize: 8 * MIB });
    const response = await post(server, callWith(5 * MIB));

    expect(response.status).toBe(200);
    expect(received).toEqual([5 * MIB]);
  });
});

/**
 * The elements one tool call's arguments may hold, as on `ViteMCP`: the body
 * cap does not bound what validating a call can cost.
 */
describe("EdgeViteMCP tool input limit", () => {
  const counting = (options: { maxToolInputElements?: number } = {}) => {
    const server = new EdgeViteMCP({
      name: "TestServer",
      version: "1.0.0",
      ...options,
    });

    server.addTool({
      description: "Reports how many items it was sent",
      execute: async ({ items }) => `received ${items.length}`,
      name: "count",
      parameters: z.object({ items: z.array(z.number()) }),
    });

    return server;
  };

  /** The call's result; `{ items }` counts its one member and each item. */
  const count = async (server: EdgeViteMCP, items: number) =>
    (
      await call(server, "tools/call", {
        arguments: { items: Array.from({ length: items }, () => 0) },
        name: "count",
      })
    ).result as { content: [{ text: string }]; isError?: boolean };

  it("refuses a call over 10,000 by default", async () => {
    const server = counting();

    expect((await count(server, 9_999)).isError).toBeFalsy();

    const refused = await count(server, 10_000);

    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toContain(
      "more than the maximum of 10000 elements",
    );
  });

  it("admits more once maxToolInputElements is raised", async () => {
    expect(
      (await count(counting({ maxToolInputElements: 50_000 }), 20_000)).isError,
    ).toBeFalsy();
  });

  it.each([0, -1, Number.NaN])(
    "refuses a maxToolInputElements of %s when the server is created",
    (maxToolInputElements) => {
      expect(() => counting({ maxToolInputElements })).toThrow(RangeError);
    },
  );
});
