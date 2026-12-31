/**
 * Edge-compatible ViteMCP server for Cloudflare Workers, Deno, and Bun.
 *
 * Web-standard APIs only. `createMcpHandler` already exposes the
 * `(Request) => Response` shape edge runtimes want; this is a thin wrapper.
 */
import {
  createMcpHandler,
  McpServer,
  type ToolAnnotations,
} from "@modelcontextprotocol/server";
import { StandardSchemaV1 } from "@standard-schema/spec";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { z } from "zod";

import { formatBytes } from "../formatBytes.js";
import { ownKeysOnly } from "../ownKeysOnly.js";
import { serializableToolResult } from "../serializableToolResult.js";
import { resolveMaxToolInputElements } from "../toolInputLimit.js";
import { toProtocolError } from "../toProtocolError.js";
import {
  type JsonSchemaConverter,
  toSdkSchema,
  valibotToJsonSchema,
} from "../toSdkSchema.js";

/**
 * A content block, as a tool's result lists it: `text`, `image`, `audio`,
 * `resource` or `resource_link`, with the fields of its kind.
 */
export type EdgeContentBlock = {
  data?: string;
  description?: string;
  mimeType?: string;
  name?: string;
  resource?: { blob?: string; mimeType?: string; text?: string; uri: string };
  text?: string;
  title?: string;
  type: string;
  uri?: string;
};

export type EdgeFetchHandler = (request: Request) => Promise<Response>;

/**
 * A content of a resource, as `load` returns it: `text`, or `blob` for binary
 * data, base64-encoded. It is read under the URI that was asked for and with
 * the resource's `mimeType`, unless it gives its own.
 */
export type EdgeLoadedResource = {
  blob?: string;
  mimeType?: string;
  text?: string;
  uri?: string;
};

/**
 * Logger interface for edge environments
 */
export interface EdgeLogger {
  debug(...args: unknown[]): void;
  error(...args: unknown[]): void;
  info(...args: unknown[]): void;
  log(...args: unknown[]): void;
  warn(...args: unknown[]): void;
}

/**
 * Prompt definition for EdgeViteMCP
 */
export interface EdgePrompt {
  arguments?: Array<{ description?: string; name: string; required?: boolean }>;
  description?: string;
  load: (args: Record<string, string>) => Promise<string>;
  name: string;
}

/**
 * Resource definition for EdgeViteMCP
 */
export interface EdgeResource {
  description?: string;
  /**
   * May return a list, as a `ViteMCP` resource's `load` may, such as the files
   * of a folder: each entry is read as a content of its own.
   */
  load: () => Promise<EdgeLoadedResource | EdgeLoadedResource[] | string>;
  mimeType?: string;
  name: string;
  uri: string;
}

/**
 * Tool definition for EdgeViteMCP
 */
export interface EdgeTool<TParams = unknown> {
  /**
   * Metadata listed with the tool in `tools/list`, as `ViteMCP` lists it, such
   * as the MCP Apps link to the UI that shows the tool's results,
   * `{ ui: { resourceUri: "ui://..." } }`.
   */
  _meta?: Record<string, unknown>;
  /**
   * Hints about the tool's behaviour, such as `readOnlyHint`, listed with it
   * in `tools/list` as `ViteMCP` lists them.
   */
  annotations?: ToolAnnotations;
  description: string;
  /**
   * May return a string, a single content block or a result with a `content`
   * list, as a `ViteMCP` tool may.
   */
  execute: (
    params: TParams,
  ) => Promise<{ content: EdgeContentBlock[] } | EdgeContentBlock | string>;
  name: string;
  parameters?: StandardSchemaV1<TParams> | z.ZodType<TParams>;
}

/**
 * Options for EdgeViteMCP
 */
export interface EdgeViteMCPOptions {
  /**
   * What this server is, for a human reading a client's server list.
   * Advertised in `serverInfo`, as `ViteMCP` advertises its own.
   */
  description?: string;
  logger?: EdgeLogger;
  /**
   * Largest request body the MCP endpoint accepts, in bytes (default: 1 MiB,
   * as on the Node transport). A larger one is refused without being held in
   * memory. Routes added through `getApp()` are not covered.
   */
  maxBodySize?: number;
  /**
   * Most array elements and object members, counted together, that one
   * `tools/call` may carry in its arguments (default: 10,000, as on
   * `ViteMCP`). A call over it gets an error result before any schema sees
   * it. Pass `Infinity` to lift the limit.
   */
  maxToolInputElements?: number;
  /**
   * Base path for MCP endpoints (default: "/mcp")
   */
  mcpPath?: string;
  name: string;
  version: string;
}

/**
 * JSON Schema for a schema that carries none, from the one converter this
 * entry point can afford. `ViteMCP` hands every other library to xsschema,
 * which reaches each converter through an `import()` a bundler has to resolve:
 * an edge bundle would then fail to build for want of Effect or Sury, whichever
 * library the server was actually written in.
 */
const convertToJsonSchema: JsonSchemaConverter = async (schema, io) => {
  const { vendor } = schema["~standard"];

  if (vendor !== "valibot") {
    throw new Error(
      `Schema library "${vendor}" carries no JSON Schema (\`~standard.jsonSchema\`), and EdgeViteMCP converts only Valibot's. Use Zod 4, ArkType or Valibot.`,
    );
  }

  return valibotToJsonSchema(schema, io);
};

/**
 * The request with its body read under a hard cap, or `null` when the body is
 * larger than that.
 *
 * The SDK reads whatever it is handed in full, so the cap has to be applied
 * before it sees the request — and while reading, not after: a declared
 * `Content-Length` over the cap is refused before a byte is read, and a body
 * that declares none is abandoned at the first chunk past it.
 */
const readCappedRequest = async (
  request: Request,
  maxBytes: number,
): Promise<null | Request> => {
  if (!request.body) {
    return request;
  }

  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) {
    return null;
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  for (;;) {
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    size += value.byteLength;

    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }

    chunks.push(value);
  }

  const body = new Uint8Array(size);
  let offset = 0;

  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }

  // Rebuilt rather than cloned: the original's body is spent.
  return new Request(request.url, {
    body,
    headers: request.headers,
    method: request.method,
    signal: request.signal,
  });
};

/** The Node transport's default for `httpStream.maxBodySize`. */
const DEFAULT_MAX_BODY_SIZE = 1024 * 1024;

/** A refusal in the shape the Node transport gives a body it will not take. */
const invalidRequest = (description: string): Response =>
  Response.json(
    { error: "invalid_request", error_description: description },
    { status: 400 },
  );

/**
 * The handler a route was registered with. Mounting an app that has its own
 * error handler into another one (`route()`) wraps each of its handlers, once
 * per mount, and keeps the one it wrapped under this key.
 */
const registeredHandler = (handler: MiddlewareHandler): MiddlewareHandler => {
  const wrapped = (handler as { __COMPOSED_HANDLER?: MiddlewareHandler })
    .__COMPOSED_HANDLER;

  return typeof wrapped === "function" ? registeredHandler(wrapped) : handler;
};

/**
 * The middleware Hono matched for this request that was registered after the
 * route now running, however it was registered: with `use()`, on a route
 * group, or under a method.
 *
 * Middleware is what takes `next`. A handler that takes only the context
 * cannot let a request through, so it is a route of its own — a fallback, a
 * custom 404 — and is left out: it does not replace the MCP endpoint.
 */
const laterMiddleware = (
  c: Context,
): { handler: MiddlewareHandler; index: number }[] => {
  let routes: { handler: unknown }[];

  try {
    // Read from the request first. An app mounted in one that was built from
    // another copy of hono is handed that copy's request, which this copy's
    // helper cannot read.
    routes = c.req.matchedRoutes ?? matchedRoutes(c);
  } catch {
    return [];
  }

  return routes
    .map((route, index) => ({
      handler: route.handler as MiddlewareHandler,
      index,
    }))
    .filter(
      ({ handler, index }) =>
        index > c.req.routeIndex && registeredHandler(handler).length !== 1,
    );
};

/** The `type` of each kind of content block. */
const CONTENT_TYPES = new Set([
  "audio",
  "image",
  "resource",
  "resource_link",
  "text",
]);

/**
 * What a tool returned, as the result MCP sends.
 *
 * A string or a single content block is wrapped in a `content` list, as
 * `ViteMCP` wraps it. Passed on as it was, a block was answered as a success
 * with no content, the SDK filling in an empty `content` list, and so was any
 * other object, while a number failed the request: what the tool returned
 * never reached the client (fastmcp#799). Anything else with no `content`
 * list is the tool's error, saying what to return.
 */
const toolResult = (toolName: string, result: unknown): object => {
  if (typeof result === "string") {
    return { content: [{ text: result, type: "text" }] };
  }

  if (typeof result === "object" && result !== null) {
    if (Array.isArray((result as { content?: unknown }).content)) {
      return result;
    }

    if (CONTENT_TYPES.has((result as { type?: unknown }).type as string)) {
      return { content: [result] };
    }
  }

  throw new Error(
    `Tool "${toolName}" returned no content: return a string, a content block, or an object with a \`content\` list.`,
  );
};

/**
 * The request with a body that can still be read. Middleware that read it
 * through `c.req` used the original up, and left Hono's copy of it behind.
 */
const readableRequest = async (c: Context): Promise<Request> => {
  const request = c.req.raw;

  if (!request.bodyUsed) {
    return request;
  }

  return new Request(request.url, {
    body: await c.req.arrayBuffer(),
    headers: request.headers,
    method: request.method,
    signal: request.signal,
  });
};

export class EdgeViteMCP {
  #description: string | undefined;
  #handler: null | ReturnType<typeof createMcpHandler> = null;
  #honoApp = new Hono();
  #logger: EdgeLogger;
  #maxBodySize: number;
  #maxToolInputElements: number;
  #mcpPath: string;
  #name: string;
  #prompts: EdgePrompt[] = [];
  #resources: EdgeResource[] = [];
  #tools: EdgeTool[] = [];
  /** Each tool's input schema, as `#sdkSchemaFor` converted it. */
  #toolSchemas = new WeakMap<
    EdgeTool,
    Promise<{ inputSchema: unknown } | undefined>
  >();
  #version: string;

  constructor(options: EdgeViteMCPOptions) {
    this.#description = options.description;
    this.#name = options.name;
    this.#version = options.version;
    this.#logger = options.logger ?? console;
    this.#maxBodySize = options.maxBodySize ?? DEFAULT_MAX_BODY_SIZE;
    this.#maxToolInputElements = resolveMaxToolInputElements(
      options.maxToolInputElements,
    );
    this.#mcpPath = options.mcpPath ?? "/mcp";

    // A route on the app, so that middleware added through `getApp()` runs in
    // front of it. Answered before the app saw the request, the endpoint went
    // past every middleware: an auth check on it let each request through.
    this.#honoApp.post(
      this.#mcpPath,
      this.#behindMiddleware((request) => this.#handleMcpRequest(request)),
    );

    // Any other method on the MCP path is the SDK's to answer, with a 405.
    // From the not-found handler rather than a route, so that a route the app
    // adds for one, such as a CORS preflight, still answers.
    this.#honoApp.notFound(async (c) =>
      c.req.path === this.#mcpPath
        ? this.#handleMcpRequest(await readableRequest(c))
        : c.text("404 Not Found", 404),
    );
  }

  // As on `ViteMCP`, an entry added under a key already in use replaces the
  // one there, since the SDK refuses to register a key twice and a duplicate
  // failed every request. A resource's key is its URI, a prompt's or tool's
  // its name.
  addPrompt(prompt: EdgePrompt): this {
    this.#prompts = this.#prompts.filter((p) => p.name !== prompt.name);
    this.#prompts.push(prompt);
    this.#handler = null;
    return this;
  }

  addResource(resource: EdgeResource): this {
    this.#resources = this.#resources.filter((r) => r.uri !== resource.uri);
    this.#resources.push(resource);
    this.#handler = null;
    return this;
  }

  addTool<TParams>(tool: EdgeTool<TParams>): this {
    this.#tools = this.#tools.filter((t) => t.name !== tool.name);
    this.#tools.push(tool as EdgeTool);
    this.#handler = null;
    return this;
  }

  /**
   * Main entry point for edge runtimes.
   *
   * The runtime's bindings and execution context are passed on to the app, so
   * middleware can read them: on Cloudflare Workers, `c.env` is where a secret
   * to check a request against comes from.
   */
  async fetch(
    request: Request,
    env?: unknown,
    executionContext?: unknown,
  ): Promise<Response> {
    return this.#honoApp.fetch(
      request,
      env as Parameters<Hono["fetch"]>[1],
      executionContext as Parameters<Hono["fetch"]>[2],
    );
  }

  /**
   * The Hono app, for adding custom routes and middleware alongside the MCP
   * endpoint. Middleware runs in front of the MCP endpoint as well.
   */
  getApp(): Hono {
    return this.#honoApp;
  }

  /**
   * Wraps the MCP route so that middleware registered on the app runs in front
   * of it.
   *
   * Hono runs what matches a request in the order it was registered, and the
   * MCP route is registered in the constructor, before `getApp()` can be
   * called. It answers without calling `next()`, so middleware registered
   * afterwards would never run for it. The route runs that middleware itself
   * instead, with the MCP response where the rest of the chain would be.
   */
  #behindMiddleware(
    respond: (request: Request) => Promise<Response>,
  ): (c: Context) => Promise<Response> {
    return async (c) => {
      const middleware = laterMiddleware(c);

      if (middleware.length === 0) {
        return respond(c.req.raw);
      }

      const routeIndex = c.req.routeIndex;
      let reached = -1;

      // As Hono's own compose runs a chain, ending in the MCP response.
      const dispatch = async (position: number): Promise<void> => {
        if (position <= reached) {
          throw new Error("next() called multiple times");
        }

        reached = position;

        if (position === middleware.length) {
          // Middleware that answered and called next() all the same keeps its
          // answer, as it would in front of any route. The request it turned
          // away is not run.
          if (!c.finalized) {
            c.res = await respond(await readableRequest(c));
          }

          return;
        }

        const { handler, index } = middleware[position];

        c.req.routeIndex = index;

        const response = await handler(c, () => dispatch(position + 1));

        if (response && !c.finalized) {
          c.res = response;
        }
      };

      try {
        await dispatch(0);
      } finally {
        c.req.routeIndex = routeIndex;
      }

      if (!c.finalized) {
        throw new Error(
          "Context is not finalized. Did you forget to return a Response object or `await next()`?",
        );
      }

      return c.res;
    };
  }

  async #buildServer(): Promise<McpServer> {
    // `description` was accepted and then left out here, so a server that set
    // it — as the README's Workers example does — advertised none.
    const server = new McpServer(
      {
        description: this.#description,
        name: this.#name,
        version: this.#version,
      },
      { maxToolInputElements: this.#maxToolInputElements },
    );

    // A tool whose schema cannot be advertised is left out rather than allowed
    // to fail the request: `tools/list` describes every tool at once, so one
    // such tool took the list down for all of them.
    const tools = (
      await Promise.all(
        this.#tools.map(async (tool) => {
          const schema = await this.#sdkSchemaFor(tool);

          return schema && { schema, tool };
        }),
      )
    ).filter((entry) => entry !== undefined);

    for (const { schema, tool } of tools) {
      const call = async (args: unknown) =>
        serializableToolResult(
          toolResult(tool.name, await tool.execute(args as never)),
          tool.name,
        );

      server.registerTool(
        tool.name,
        {
          _meta: tool._meta,
          annotations: tool.annotations,
          description: tool.description,
          inputSchema: schema.inputSchema as never,
        },
        // The SDK passes arguments only to a tool that declares an input
        // schema; one that does not is called with the request context alone,
        // which must not reach `execute` as its parameters.
        (schema.inputSchema ? call : () => call(undefined)) as never,
      );
    }

    for (const resource of this.#resources) {
      server.registerResource(
        resource.name,
        resource.uri,
        { description: resource.description, mimeType: resource.mimeType },
        (async (uri: URL) => {
          try {
            const loaded = await resource.load();
            const bodies: EdgeLoadedResource[] =
              typeof loaded === "string"
                ? [{ text: loaded }]
                : Array.isArray(loaded)
                  ? loaded
                  : [loaded];
            return {
              contents: bodies.map((body) => ({
                ...body,
                mimeType: body.mimeType ?? resource.mimeType,
                uri: body.uri ?? uri.toString(),
              })),
            };
          } catch (error) {
            throw toProtocolError(error);
          }
        }) as never,
      );
    }

    for (const prompt of this.#prompts) {
      const shape: Record<string, z.ZodType> = {};
      for (const arg of prompt.arguments ?? []) {
        shape[arg.name] = arg.required ? z.string() : z.string().optional();
      }

      const argsSchema = prompt.arguments?.length
        ? ownKeysOnly(z.object(shape))
        : undefined;

      // The SDK answers `prompts/get` with exactly what `load` returns, so the
      // description `prompts/list` shows is added here.
      const descriptionField =
        prompt.description === undefined
          ? {}
          : { description: prompt.description };

      const load = async (args?: Record<string, string>) => {
        try {
          const text = await prompt.load(args ?? {});
          return {
            ...descriptionField,
            messages: [
              { content: { text, type: "text" }, role: "user" as const },
            ],
          };
        } catch (error) {
          throw toProtocolError(error);
        }
      };

      server.registerPrompt(
        prompt.name,
        { argsSchema, description: prompt.description } as never,
        // As for tools: without `argsSchema` the SDK passes the request
        // context alone.
        (argsSchema ? load : () => load()) as never,
      );
    }

    this.#logger.debug(`[EdgeViteMCP] built server ${this.#name}`);

    return server;
  }

  /** The MCP endpoint: `request`'s body read under the cap, then the SDK's. */
  async #handleMcpRequest(request: Request): Promise<Response> {
    let capped: null | Request;

    try {
      capped = await readCappedRequest(request, this.#maxBodySize);
    } catch (error) {
      // A body that aborts mid-stream rejects here. Answer it, as the Node
      // transport does, rather than let the rejection escape the handler.
      this.#logger.debug(`[EdgeViteMCP] request body failed:`, error);

      return invalidRequest("Request body could not be read");
    }

    if (!capped) {
      return invalidRequest(
        `Request body exceeds ${formatBytes(this.#maxBodySize)}`,
      );
    }

    // The SDK reads the body again, under a cap of its own: 4 MiB unless told
    // otherwise, which refused bodies a larger `maxBodySize` admits.
    this.#handler ??= createMcpHandler(() => this.#buildServer(), {
      maxRequestBodySize: this.#maxBodySize,
    });
    return this.#handler.fetch(capped);
  }

  /**
   * A tool's input schema in the form the SDK registers it, or `undefined` for
   * a tool whose schema cannot be converted — reported when that is found.
   *
   * Converted once per tool: `#buildServer` runs on every request, so a tool
   * that cannot be served would otherwise be reported on each of them.
   */
  #sdkSchemaFor(tool: EdgeTool): Promise<{ inputSchema: unknown } | undefined> {
    let schema = this.#toolSchemas.get(tool);

    if (!schema) {
      schema = toSdkSchema(tool.parameters, "input", convertToJsonSchema).then(
        (inputSchema) => ({ inputSchema }),
        (error: unknown) => {
          this.#logger.error(
            `[EdgeViteMCP] Tool "${tool.name}" is not served:`,
            error,
          );

          return undefined;
        },
      );
      this.#toolSchemas.set(tool, schema);
    }

    return schema;
  }
}
