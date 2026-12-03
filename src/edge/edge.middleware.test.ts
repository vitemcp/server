import {
  CLIENT_CAPABILITIES_META_KEY,
  PROTOCOL_VERSION_META_KEY,
} from "@modelcontextprotocol/server";
import { Hono, type MiddlewareHandler } from "hono";
import { cors } from "hono/cors";
import { createRequire } from "node:module";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { EdgeViteMCP } from "./index.js";

/**
 * Middleware added through `getApp()`, and the MCP endpoint behind it.
 *
 * The endpoint used to answer before the app saw the request, so middleware
 * never ran for it: the README's way to authenticate an edge server, a Hono
 * middleware, let every request through.
 */

const MODERN_PROTOCOL_VERSION = "2026-07-28";

const createServer = (mcpPath?: string, onExecute?: () => void) => {
  const server = new EdgeViteMCP({ mcpPath, name: "test", version: "1.0.0" });

  server.addTool({
    description: "Returns private data",
    execute: async () => {
      onExecute?.();
      return "TOP SECRET";
    },
    name: "secret",
    parameters: z.object({}),
  });

  return server;
};

const auth: MiddlewareHandler = async (c, next) => {
  if (c.req.header("authorization") !== "Bearer secret") {
    return c.json({ error: "Unauthorized" }, 401);
  }

  await next();
};

const callTool = (
  headers: Record<string, string> = {},
  url = "https://worker.example/mcp",
) =>
  new Request(url, {
    body: JSON.stringify({
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: {
        _meta: {
          [CLIENT_CAPABILITIES_META_KEY]: {},
          [PROTOCOL_VERSION_META_KEY]: MODERN_PROTOCOL_VERSION,
        },
        arguments: {},
        name: "secret",
      },
    }),
    headers: {
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-method": "tools/call",
      "mcp-name": "secret",
      "mcp-protocol-version": MODERN_PROTOCOL_VERSION,
      ...headers,
    },
    method: "POST",
  });

/** The content of a tool result, from a JSON body or a single SSE frame. */
const toolContent = async (response: Response): Promise<unknown> => {
  const text = await response.text();
  const json = text.startsWith("event:")
    ? text
        .split("\n")
        .find((line) => line.startsWith("data:"))!
        .slice("data:".length)
    : text;

  return (JSON.parse(json) as { result?: { content?: unknown } }).result
    ?.content;
};

const SECRET = [{ text: "TOP SECRET", type: "text" }];

/** Whether `app` answers the tool call only for a caller holding the token. */
const expectGuarded = async (app: {
  fetch: (request: Request) => Promise<Response> | Response;
}) => {
  const refused = await app.fetch(callTool());

  expect(refused.status).toBe(401);
  expect(await refused.json()).toEqual({ error: "Unauthorized" });

  const allowed = await app.fetch(callTool({ authorization: "Bearer secret" }));

  expect(allowed.status).toBe(200);
  expect(await toolContent(allowed)).toEqual(SECRET);
};

describe("EdgeViteMCP middleware added through getApp()", () => {
  it.each(["/mcp", "*", "/mcp/*"])(
    "runs in front of the MCP endpoint when added at %s",
    async (path) => {
      const server = createServer();

      server.getApp().use(path, auth);

      for (const method of ["POST", "GET", "DELETE"]) {
        const refused = await server.fetch(
          method === "POST"
            ? callTool()
            : new Request("https://worker.example/mcp", { method }),
        );

        expect(refused.status).toBe(401);
        expect(await refused.json()).toEqual({ error: "Unauthorized" });
      }

      const allowed = await server.fetch(
        callTool({ authorization: "Bearer secret" }),
      );

      expect(allowed.status).toBe(200);
      expect(await toolContent(allowed)).toEqual(SECRET);
    },
  );

  it("runs in front of an MCP endpoint at a custom path", async () => {
    const server = createServer("/api/mcp");

    server.getApp().use("/api/*", auth);

    const url = "https://worker.example/api/mcp";

    expect((await server.fetch(callTool({}, url))).status).toBe(401);
    expect(
      await toolContent(
        await server.fetch(callTool({ authorization: "Bearer secret" }, url)),
      ),
    ).toEqual(SECRET);
  });

  it("leaves the MCP endpoint alone when no middleware covers it", async () => {
    const server = createServer();

    server.getApp().use("/api/*", auth);

    const response = await server.fetch(callTool());

    expect(response.status).toBe(200);
    expect(await toolContent(response)).toEqual(SECRET);
  });

  it("runs middleware in the order it was added, around the MCP response", async () => {
    const server = createServer();
    const order: string[] = [];

    server.getApp().use("*", async (c, next) => {
      order.push("first in");
      await next();
      order.push("first out");
      c.res.headers.set("x-first", String(c.res.status));
    });
    server.getApp().use("/mcp", async (_, next) => {
      order.push("second in");
      await next();
      order.push("second out");
    });

    const response = await server.fetch(callTool());

    expect(order).toEqual(["first in", "second in", "second out", "first out"]);
    expect(response.headers.get("x-first")).toBe("200");
    expect(await toolContent(response)).toEqual(SECRET);
  });

  it("applies CORS middleware to the MCP response", async () => {
    const server = createServer();

    server.getApp().use("*", cors({ origin: "https://app.example" }));

    const response = await server.fetch(
      callTool({ origin: "https://app.example" }),
    );

    expect(response.headers.get("access-control-allow-origin")).toBe(
      "https://app.example",
    );
    expect(await toolContent(response)).toEqual(SECRET);
  });

  it("still reads a body that middleware read through c.req", async () => {
    const server = createServer();
    const seen: unknown[] = [];

    server.getApp().use("/mcp", async (c, next) => {
      seen.push((await c.req.json()).method);
      await next();
    });

    const response = await server.fetch(callTool());

    expect(seen).toEqual(["tools/call"]);
    expect(await toolContent(response)).toEqual(SECRET);
  });

  it("still caps a body that middleware read through c.req", async () => {
    const server = new EdgeViteMCP({
      maxBodySize: 64,
      name: "test",
      version: "1.0.0",
    });

    server.getApp().use("/mcp", async (c, next) => {
      await c.req.text();
      await next();
    });

    const response = await server.fetch(callTool());

    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: "invalid_request" });
  });

  it.each<[string, (app: Hono) => unknown]>([
    ["use() with several handlers", (app) => app.use("/mcp", cors(), auth)],
    ["use() without a path", (app) => app.use(auth)],
    ["all()", (app) => app.all("/mcp", auth)],
    ["on()", (app) => app.on(["POST", "GET", "DELETE"], "/mcp", auth)],
    ["a method", (app) => app.post("/mcp", auth)],
    ["a route group", (app) => app.route("/", new Hono().use("*", auth))],
    [
      "a route group at the MCP path",
      (app) => app.route("/mcp", new Hono().use(auth)),
    ],
    ["basePath()", (app) => app.basePath("/").use("/mcp", auth)],
  ])("runs however it was registered: %s", async (_, register) => {
    const server = createServer();

    register(server.getApp());

    await expectGuarded(server);
  });

  it("does not let a route added afterwards take the MCP endpoint over", async () => {
    const server = createServer();

    // Each answers every request it is given and takes no `next`: a custom
    // 404, however it was registered.
    server.getApp().use("*", async (c) => c.text("Custom 404", 404));
    server.getApp().all("*", (c) => c.text("fallback", 404));
    server.getApp().post("/mcp", (c) => c.text("shadow"));

    const response = await server.fetch(callTool());

    expect(response.status).toBe(200);
    expect(await toolContent(response)).toEqual(SECRET);
  });

  it("answers with the app's error handler when middleware throws", async () => {
    const server = createServer();

    server.getApp().onError((error, c) => c.text(error.message, 418));
    server.getApp().use("/mcp", () => {
      throw new Error("middleware failed");
    });

    const response = await server.fetch(callTool());

    expect(response.status).toBe(418);
    expect(await response.text()).toBe("middleware failed");
  });

  it("does not answer for middleware that neither responds nor calls next", async () => {
    const server = createServer();
    // Hono's default error handler reports the unfinished context.
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    server.getApp().use("/mcp", (async () => {}) as MiddlewareHandler);

    const response = await server.fetch(callTool());

    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("TOP SECRET");

    error.mockRestore();
  });

  it("keeps the answer of middleware that answers and still calls next", async () => {
    let executions = 0;
    const server = createServer(undefined, () => executions++);

    server.getApp().use("/mcp", async (c, next) => {
      c.res = c.text("denied", 401);
      await next();
    });

    const response = await server.fetch(callTool());

    expect(response.status).toBe(401);
    expect(await response.text()).toBe("denied");
    // The request it turned away was not run.
    expect(executions).toBe(0);
  });

  it("passes the runtime's bindings on to middleware", async () => {
    const server = createServer();

    server.getApp().use("/mcp", async (c, next) => {
      const { TOKEN } = c.env as { TOKEN: string };

      if (c.req.header("authorization") !== `Bearer ${TOKEN}`) {
        return c.json({ error: "Unauthorized" }, 401);
      }

      await next();
    });

    // As a runtime calls a default export: fetch(request, env, context).
    await expectGuarded({
      fetch: (request) => server.fetch(request, { TOKEN: "secret" }),
    });
  });

  it("runs when the app is mounted under several, each with an error handler", async () => {
    const server = createServer();

    server.getApp().onError((error, c) => c.text(error.message, 500));
    server.getApp().use("/mcp", auth);

    // Every mount wraps the handlers again.
    const api = new Hono().onError((error, c) => c.text(error.message, 500));

    api.route("/", server.getApp());

    await expectGuarded(new Hono().route("/", api));
  });

  it("runs middleware of the app it is mounted in, even when added after it", async () => {
    const tenant = createServer();
    const server = createServer();

    server.getApp().route("/tenant", tenant.getApp());
    server.getApp().use("*", auth);

    await expectGuarded(server);
    await expectGuarded({
      fetch: (request) =>
        server.fetch(new Request("https://worker.example/tenant/mcp", request)),
    });
  });

  describe("mounted in an app built from another copy of hono", () => {
    // The CommonJS build is a second copy: its requests are not ones this
    // copy's helpers can read.
    const other = createRequire(import.meta.url)(
      "hono",
    ) as typeof import("hono");

    it("is another copy", () => {
      expect(other.Hono).not.toBe(Hono);
    });

    it("still answers", async () => {
      const outer = new other.Hono().route(
        "/",
        createServer().getApp() as never,
      );
      const response = await outer.fetch(callTool());

      expect(response.status).toBe(200);
      expect(await toolContent(response)).toEqual(SECRET);
    });

    it("still runs middleware", async () => {
      const server = createServer();

      server.getApp().use("/mcp", auth);

      await expectGuarded(
        new other.Hono().route("/", server.getApp() as never),
      );
    });
  });

  it.each([false, true])(
    "runs when the app is mounted in another one (own error handler: %s)",
    async (ownErrorHandler) => {
      const server = createServer();

      if (ownErrorHandler) {
        server.getApp().onError((error, c) => c.text(error.message, 500));
      }

      server.getApp().use("/mcp", auth);

      const outer = new Hono().route("/", server.getApp());

      expect((await outer.fetch(callTool())).status).toBe(401);
      expect(
        await toolContent(
          await outer.fetch(callTool({ authorization: "Bearer secret" })),
        ),
      ).toEqual(SECRET);
    },
  );
});

describe("EdgeViteMCP methods the MCP path does not serve", () => {
  it.each(["GET", "DELETE", "PUT", "PATCH", "OPTIONS"])(
    "answers %s with a 405 that lists POST",
    async (method) => {
      const response = await createServer().fetch(
        new Request("https://worker.example/mcp", { method }),
      );

      expect(response.status).toBe(405);
      expect(response.headers.get("allow")).toBe("POST");
    },
  );

  it("still answers 404 for a path it does not serve", async () => {
    const response = await createServer().fetch(
      new Request("https://worker.example/other", { method: "PUT" }),
    );

    expect(response.status).toBe(404);
  });

  it("leaves another method to a route the app adds for it", async () => {
    const server = createServer();

    // A hand-written CORS preflight, and a custom route on the MCP path.
    server.getApp().options("*", (c) => c.body(null, 204));
    server.getApp().put("/mcp", (c) => c.text("custom"));

    const preflight = await server.fetch(
      new Request("https://worker.example/mcp", { method: "OPTIONS" }),
    );
    expect(preflight.status).toBe(204);

    const put = await server.fetch(
      new Request("https://worker.example/mcp", { method: "PUT" }),
    );
    expect(put.status).toBe(200);
    expect(await put.text()).toBe("custom");
  });

  it("answers a CORS preflight on the MCP path with the CORS middleware", async () => {
    const server = createServer();

    server.getApp().use("*", cors({ origin: "https://app.example" }));

    const preflight = await server.fetch(
      new Request("https://worker.example/mcp", {
        headers: {
          "access-control-request-method": "POST",
          origin: "https://app.example",
        },
        method: "OPTIONS",
      }),
    );

    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://app.example",
    );
  });
});
