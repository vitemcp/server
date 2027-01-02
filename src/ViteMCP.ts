import {
  acceptedContent,
  bearerAuthChallengeResponse,
  type CacheScope,
  completable,
  createMcpHandler,
  getOAuthProtectedResourceMetadataUrl,
  type Icon,
  InMemoryServerEventBus,
  type InputRequest,
  inputRequired,
  type InputRequiredResult,
  localhostAllowedOrigins,
  LOG_LEVEL_META_KEY,
  type LoggingLevel,
  type McpHttpHandler,
  McpServer,
  OAuthError,
  OAuthErrorCode,
  originValidationResponse,
  ProtocolError,
  ProtocolErrorCode,
  ResourceTemplate as SDKResourceTemplate,
  type ToolAnnotations as SDKToolAnnotations,
  type ServerEventBus,
  UriTemplate,
} from "@modelcontextprotocol/server";
import {
  serveStdio,
  type StdioServerHandle,
} from "@modelcontextprotocol/server/stdio";
import { StandardSchemaV1 } from "@standard-schema/spec";
import { AsyncLocalStorage } from "async_hooks";
import { readFile } from "fs/promises";
import { Hono } from "hono";
import { cors } from "hono/cors";
import http from "http";
import https from "https";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { setTimeout as delay } from "timers/promises";
import { fetch } from "undici";
import { type JsonSchema, toJsonSchema } from "xsschema";
import { z } from "zod";
import { ignoreOverride, zodToJsonSchema } from "zod-to-json-schema";

import type { OAuthProxy } from "./auth/OAuthProxy.js";
import type {
  AuthProvider,
  OAuthSession,
} from "./auth/providers/AuthProvider.js";

import { createOAuthRouter, OAUTH_PROXY_MAX_BODY_SIZE } from "./auth/router.js";
import { withoutTrailingSlash } from "./auth/utils/trailingSlash.js";
import { cancelResponseBody } from "./cancelResponseBody.js";
import { formatBytes } from "./formatBytes.js";
import {
  fullyMatches,
  MatchedUriTemplate,
  matchResourceTemplate,
} from "./matchResourceTemplate.js";
import { ownKeysOnly } from "./ownKeysOnly.js";
import { serializableToolResult } from "./serializableToolResult.js";
import { timerDelay } from "./timerDelay.js";
import { resolveMaxToolInputElements } from "./toolInputLimit.js";
import { toProtocolError } from "./toProtocolError.js";
import {
  type JsonSchemaConverter,
  toSdkSchema,
  valibotToJsonSchema,
} from "./toSdkSchema.js";

export interface Logger {
  debug: (...args: unknown[]) => void;
  error: (...args: unknown[]) => void;
  info: (...args: unknown[]) => void;
  log: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

/** A tool, prompt, resource or resource template, as `canAccess` guards it. */
type Guarded<T> = {
  canAccess?: (auth: T | undefined) => boolean;
  name: string;
};

export const MEDIA_FETCH_TIMEOUT_MS = 30000;

export type MediaSource = { timeoutMs?: number } & (
  | { buffer: Buffer }
  | { path: string }
  | { url: string }
);

export abstract class ViteMCPError extends Error {
  public constructor(message?: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class UnexpectedStateError extends ViteMCPError {
  public extras?: Record<string, unknown>;

  public constructor(message: string, extras?: Record<string, unknown>) {
    super(message);
    this.name = new.target.name;
    this.extras = extras;
  }
}

/**
 * An error that is meant to be surfaced to the user, rather than logged as an
 * internal failure. Thrown from a tool handler, it becomes the tool's error
 * result rather than a protocol-level error.
 */
export class UserError extends UnexpectedStateError {}

/**
 * What may come before an SVG's root element: a processing instruction — the
 * XML declaration, or one such as `<?xml-stylesheet?>` — a comment, or a
 * doctype, internal subset included, as Illustrator writes one.
 */
const XML_PROLOG_ITEM =
  /^(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE\s[^[>]*(?:\[[\s\S]*?\])?\s*>)/;

/**
 * `data` as text, to tell what it is: UTF-16 in the byte order its byte order
 * mark names, UTF-8 otherwise. Read as UTF-8, a UTF-16 document has a byte of
 * noise beside each character, so its `<svg>` was never found and it went out
 * as `application/xml`. Only the check reads this; the bytes go out as they
 * came.
 */
const decodeText = (data: Buffer): string => {
  if (data[0] === 0xff && data[1] === 0xfe) {
    return data.toString("utf16le");
  }

  if (data[0] === 0xfe && data[1] === 0xff) {
    // Swapped in a copy, since `swap16` works in place, and on an even length.
    return Buffer.from(data.subarray(0, data.length - (data.length % 2)))
      .swap16()
      .toString("utf16le");
  }

  return data.toString("utf8");
};

/** Whether `data` is an SVG document: past any prolog, its root is `<svg>`. */
const isSvg = (data: Buffer): boolean => {
  // `trimStart` drops a byte order mark as well: U+FEFF is whitespace to it.
  let text = decodeText(data).trimStart();
  let item = XML_PROLOG_ITEM.exec(text);

  while (item) {
    text = text.slice(item[0].length).trimStart();
    item = XML_PROLOG_ITEM.exec(text);
  }

  return /^<svg[\s/>]/.test(text);
};

/**
 * The MIME type of a `kind` media block. What `file-type` sniffed in `data`
 * wins when it is of that kind, but it reads binary signatures only:
 *
 * - an SVG is text, so it sniffs as nothing, or as `application/xml` after an
 *   XML declaration;
 * - WebM and MP4 sniff as video whatever they hold, though a browser's
 *   MediaRecorder writes audio-only ones;
 * - headerless audio, such as raw PCM, sniffs as nothing.
 *
 * Past those, `declared` — the `Content-Type` a URL answered with — is used
 * when it is of the block's kind. A path or a buffer declares nothing.
 */
const mediaTypeOf = (
  data: Buffer,
  kind: "audio" | "image",
  sniffed: string | undefined,
  declared: null | string,
): string => {
  if (sniffed?.startsWith(`${kind}/`)) {
    return sniffed;
  }

  if (kind === "image" && isSvg(data)) {
    return "image/svg+xml";
  }

  // Ahead of `declared`: the container is certain, and the caller has said
  // that what it holds is audio.
  if (
    kind === "audio" &&
    (sniffed === "video/mp4" || sniffed === "video/webm")
  ) {
    return sniffed.replace("video/", "audio/");
  }

  // Without its parameters, since `audio/webm; codecs=opus` is still WebM, and
  // lowercased, since media types are case-insensitive.
  const declaredType = declared?.split(";")[0].trim().toLowerCase();

  if (declaredType?.startsWith(`${kind}/`)) {
    return declaredType;
  }

  return sniffed ?? (kind === "image" ? "image/png" : "audio/mpeg");
};

const readMedia = async (
  source: MediaSource,
  kind: "audio" | "image",
): Promise<{ data: string; mimeType: string }> => {
  let rawData: Buffer;
  let declared: null | string = null;
  // As a timer takes it, so that a timeout reports what it waited for
  const timeoutMs =
    "url" in source
      ? timerDelay(
          source.timeoutMs ?? MEDIA_FETCH_TIMEOUT_MS,
          MEDIA_FETCH_TIMEOUT_MS,
        )
      : MEDIA_FETCH_TIMEOUT_MS;

  try {
    if ("url" in source) {
      const response = await fetch(source.url, {
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        await cancelResponseBody(response);

        throw new Error(`Server responded with status: ${response.status}`);
      }

      declared = response.headers.get("content-type");
      rawData = Buffer.from(await response.arrayBuffer());
    } else if ("path" in source) {
      rawData = await readFile(source.path);
    } else if ("buffer" in source) {
      rawData = source.buffer;
    } else {
      throw new Error(
        `Invalid ${kind} source: provide one of url, path, or buffer`,
      );
    }
  } catch (error) {
    if ("url" in source) {
      const reason =
        error instanceof Error && error.name === "TimeoutError"
          ? `timed out after ${timeoutMs}ms`
          : error instanceof Error
            ? error.message
            : String(error);

      throw new Error(
        `Failed to fetch ${kind} from URL (${source.url}): ${reason}`,
      );
    }

    if (error instanceof Error) {
      throw error;
    }

    throw new Error(`Unexpected error processing ${kind}: ${String(error)}`);
  }

  const { fileTypeFromBuffer } = await import("file-type");
  const sniffed = await fileTypeFromBuffer(rawData);

  return {
    data: rawData.toString("base64"),
    mimeType: mediaTypeOf(rawData, kind, sniffed?.mime, declared),
  };
};

export const imageContent = async (
  source: MediaSource,
): Promise<ImageContent> => {
  const { data, mimeType } = await readMedia(source, "image");
  return { data, mimeType, type: "image" } as const;
};

export const audioContent = async (
  source: MediaSource,
): Promise<AudioContent> => {
  const { data, mimeType } = await readMedia(source, "audio");
  return { data, mimeType, type: "audio" } as const;
};

export enum ServerState {
  Error = "error",
  Running = "running",
  Starting = "starting",
  Stopped = "stopped",
}

export type AudioContent = {
  data: string;
  mimeType: string;
  type: "audio";
};

/**
 * Per-request authentication hook for the HTTP transport.
 *
 * Resolve with the session to attach to `context.auth`. Resolving with `null`
 * or `undefined` **refuses** the request — the transport answers 401 and no
 * handler runs — because a hook that cannot identify the caller has not
 * authenticated them. Set `allowAnonymous` to have a nullish result mean
 * "anonymous caller" instead, for servers that deliberately mix public and
 * protected primitives.
 *
 * Throw a `Response` to refuse with an exact status and body of your choosing;
 * it is returned to the client verbatim.
 */
export type Authenticate<T> = (
  request: Request,
) => Promise<null | T | undefined>;

/**
 * Freshness hint attached to cacheable results (`tools/list`, `prompts/list`,
 * `resources/list`, `resources/templates/list`, `resources/read`). Required by
 * the 2026-07-28 revision's `CacheableResult`.
 */
export type CacheHint = {
  cacheScope?: CacheScope;
  ttlMs?: number;
};

/** The spec's completion payload. */
export type Completion = {
  hasMore?: boolean;
  total?: number;
  values: string[];
};

/**
 * What a client sends with a completion request besides the value being
 * completed: the values it has already chosen for the other arguments, by name.
 */
export type CompletionContext = {
  arguments?: Record<string, string>;
};

export type Content =
  | AudioContent
  | ImageContent
  | ResourceContent
  | ResourceLink
  | TextContent;

export type ContentResult = {
  content: Content[];
  isError?: boolean;
  structuredContent?: unknown;
};

/**
 * Context handed to `execute` / `load`. Everything here is per-request: the
 * 2026-07-28 revision has no protocol session.
 */
export type Context<T extends ViteMCPAuth> = {
  /** Authentication result for this request, if an `authenticate` hook ran. */
  auth: T | undefined;

  /**
   * Builds an elicitation request for {@link Context.inputRequired}.
   *
   * A builder, not a promise — the server cannot block waiting for a reply.
   * The client re-issues the whole request with `inputResponses` populated.
   */
  elicit: (params: {
    message: string;
    requestedSchema: StandardSchemaV1;
  }) => InputRequest;

  /**
   * Reads one entry of `inputResponses` and validates it against the schema
   * used to request it. Returns `undefined` when the client declined or the
   * content does not match.
   */
  input: <S extends StandardSchemaV1>(
    key: string,
    schema: S,
  ) => StandardSchemaV1.InferOutput<S> | undefined;

  /**
   * Ask the client for more input and end this round.
   *
   * `requestState` round-trips through the client, so it is
   * attacker-controlled on return: sign it if it affects authorization.
   */
  inputRequired: (
    inputRequests: Record<string, InputRequest>,
    requestState?: string,
  ) => InputRequiredResult;

  /**
   * Present when the client is retrying a request that previously returned
   * `input_required`. Absent on the first call.
   */
  inputResponses?: Record<string, unknown>;

  /**
   * Emits `notifications/message`. The spec forbids emitting these unless the
   * request opted in via `_meta` log level, so these are dropped when the
   * client did not ask for logs, and below the level it asked for.
   */
  log: {
    debug: (message: string, data?: SerializableValue) => void;
    error: (message: string, data?: SerializableValue) => void;
    info: (message: string, data?: SerializableValue) => void;
    warn: (message: string, data?: SerializableValue) => void;
  };

  reportProgress: (progress: Progress) => Promise<void>;

  /** Request ID of the current MCP request. */
  requestId?: string;

  /** The `requestState` echoed back by the client on an MRTR retry. */
  requestState?: string;

  /**
   * Aborts when this call is cancelled: the client disconnected, a
   * `notifications/cancelled` arrived, or — for a tool with `timeoutMs` — the
   * deadline passed. Forward it to whatever the handler starts (a `fetch`, a
   * subprocess, a query) so that work stops with the request rather than
   * running on unobserved.
   *
   * Scoped to the handler: returning normally leaves it unaborted, so
   * `addEventListener("abort", …)` is safe to use for rollback.
   *
   * Two caveats. `notifications/cancelled` is a no-op on the stateless HTTP
   * transport — a server is minted per request, so a cancellation for a call
   * already in flight has nothing to reach; disconnecting is what cancels
   * there. And `signal.reason` for a `timeoutMs` breach is the `UserError` the
   * caller receives, not a `DOMException`, so code branching on
   * `reason.name === "AbortError"` will not match.
   *
   * Always present: a context built outside a request (`embedded()`) carries
   * one that never fires, so callers never have to guard.
   */
  signal: AbortSignal;
};

export type ImageContent = {
  data: string;
  mimeType: string;
  type: "image";
};

export type LoadContext<T extends ViteMCPAuth> = Omit<
  Context<T>,
  "reportProgress"
>;

/**
 * A single loaded resource body. `uri` is optional: when omitted the server
 * fills it in from the resource (or the expanded template) that produced it.
 */
export type LoadedResource = {
  blob?: string;
  mimeType?: string;
  text?: string;
  uri?: string;
};

export type Progress = {
  message?: string;
  progress: number;
  total?: number;
};

export type Prompt<T extends ViteMCPAuth> = {
  arguments?: PromptArgument[];
  canAccess?: (auth: T | undefined) => boolean;
  /** Completes any argument. Per-argument `complete` wins over this. */
  complete?: (
    name: string,
    value: string,
    context?: CompletionContext,
  ) => Promise<Completion>;
  description?: string;
  load: (
    args: Record<string, string>,
    context: LoadContext<T>,
  ) => Promise<{ messages: unknown[] } | string>;
  name: string;
};

export type PromptArgument = {
  complete?: (
    value: string,
    context?: CompletionContext,
  ) => Promise<Completion>;
  description?: string;
  /** Constrains the argument to a fixed set of values. */
  enum?: string[];
  name: string;
  required?: boolean;
};

export type Resource<T extends ViteMCPAuth> = {
  cache?: CacheHint;
  canAccess?: (auth: T | undefined) => boolean;
  description?: string;
  load: (context: LoadContext<T>) => Promise<LoadedResource | LoadedResource[]>;
  mimeType?: string;
  name: string;
  uri: string;
};

export type ResourceContent = {
  resource: {
    blob?: string;
    mimeType?: string;
    text?: string;
    uri: string;
  };
  type: "resource";
};

export type ResourceLink = {
  description?: string;
  mimeType?: string;
  name: string;
  type: "resource_link";
  uri: string;
};

export type ResourceTemplate<T extends ViteMCPAuth> = {
  arguments?: ResourceTemplateArgument[];
  cache?: CacheHint;
  canAccess?: (auth: T | undefined) => boolean;
  /** Completes any template variable. Per-argument `complete` wins over this. */
  complete?: (
    name: string,
    value: string,
    context?: CompletionContext,
  ) => Promise<Completion>;
  description?: string;
  load: (
    args: Record<string, string>,
    context: LoadContext<T>,
  ) => Promise<LoadedResource | LoadedResource[]>;
  mimeType?: string;
  name: string;
  uriTemplate: string;
};

export type ResourceTemplateArgument = {
  complete?: (
    value: string,
    context?: CompletionContext,
  ) => Promise<Completion>;
  description?: string;
  name: string;
  required?: boolean;
};

export type SerializableValue =
  | { [key: string]: SerializableValue }
  | Literal
  | SerializableValue[];

export type ServerOptions<T extends ViteMCPAuth> = {
  /**
   * Serve requests whose `authenticate` hook resolved with `null`/`undefined`
   * as anonymous — `context.auth` is `undefined` and `canAccess` is the only
   * gate — instead of refusing them with a 401.
   *
   * Off by default: a server that configures authentication and then answers
   * callers it could not identify exposes every tool, resource and prompt that
   * has no `canAccess` guard. Turn it on only for a server that is genuinely
   * public in part, and guard the rest with `canAccess`.
   */
  allowAnonymous?: boolean;
  auth?: AuthProvider<T extends OAuthSession ? T : OAuthSession>;
  authenticate?: Authenticate<T>;
  /**
   * What this server is, for a human reading a client's server list.
   *
   * Distinct from `instructions`, which is addressed to the model and tells it
   * how to use what this server exposes.
   */
  description?: string;
  health?: {
    enabled?: boolean;
    message?: string;
    path?: string;
    status?: number;
  };
  /**
   * Icons a client may show next to this server, most specific first.
   *
   * `src` is a URL the client fetches, so it must be reachable from wherever
   * the client runs — not only from the server.
   */
  icons?: Icon[];
  instructions?: string;
  logger?: Logger;
  /**
   * Most array elements and object members, counted together, that one
   * `tools/call` may carry in its arguments (default: 10,000). A call over it
   * gets an error result before any schema sees it. Pass `Infinity` to lift
   * the limit.
   *
   * `httpStream.maxBodySize` alone does not bound the cost of validating a
   * call: half a million invalid elements fit in 1 MiB, and Zod kept half a
   * gigabyte of issues reporting them.
   */
  maxToolInputElements?: number;
  name: string;
  oauth?: {
    authorizationServer?: Record<string, unknown>;
    enabled?: boolean;
    protectedResource?: Record<string, unknown>;
    proxy?: OAuthProxy;
  };
  /** Display name, for clients that prefer one over the identifier `name`. */
  title?: string;
  version: `${number}.${number}.${number}`;
  /** Homepage for this server, for clients that link to one. */
  websiteUrl?: string;
};

/**
 * The structured payload on its own, without the content fallback.
 *
 * Returning this is how a tool states outright that an object is its structured
 * result, for the cases where the shape alone cannot say so — a payload whose
 * own `content` field is an array reads as a list of content blocks otherwise,
 * unless the tool declared an output schema and the payload has neither
 * `structuredContent` nor `isError: true`.
 * ViteMCP writes the JSON text fallback, exactly as it does for a plain
 * structured return.
 */
export type StructuredResult<T = unknown> = {
  _meta?: Record<string, unknown>;
  isError?: boolean;
  structuredContent: T;
};

export type TextContent = {
  text: string;
  type: "text";
};

export type Tool<
  T extends ViteMCPAuth,
  Params extends ToolParameters = ToolParameters,
  OutputParams extends ToolParameters = ToolParameters,
> = {
  _meta?: Record<string, unknown>;
  annotations?: SDKToolAnnotations;
  canAccess?: (auth: T | undefined) => boolean;
  description?: string;
  execute: (
    args: StandardSchemaV1.InferOutput<Params>,
    context: Context<T>,
  ) => Promise<
    | AudioContent
    | ContentResult
    | ImageContent
    | InputRequiredResult
    | ResourceContent
    | ResourceLink
    // What the output schema accepts, not what it produces: the payload is
    // parsed with it, and what that produces is what the client receives.
    | StandardSchemaV1.InferInput<OutputParams>
    | string
    | StructuredResult<StandardSchemaV1.InferInput<OutputParams>>
    | TextContent
    | void
  >;
  name: string;
  outputSchema?: OutputParams;
  parameters?: Params;
  timeoutMs?: number;
};

export type ToolParameters = StandardSchemaV1;

export type ViteMCPAuth = Record<string, unknown> | undefined;

/**
 * The tool an entry of an array of tools is, by its own schemas. A union is
 * taken a member at a time, so each kind of tool the array holds keeps its
 * own rather than all sharing the first's.
 */
type BatchTool<T extends ViteMCPAuth, Item> = Item extends unknown
  ? Tool<
      T,
      Item extends { parameters?: infer Params extends ToolParameters }
        ? Params
        : ToolParameters,
      Item extends { outputSchema?: infer OutputParams extends ToolParameters }
        ? OutputParams
        : ToolParameters
    >
  : never;

type Literal = boolean | null | number | string | undefined;

/**
 * Name and URI of the placeholder registered — and immediately removed — to
 * latch a primitive family's request handlers when `canAccess` hid every
 * member of it from this caller. See `#buildServer`. Never reaches the wire.
 *
 * The name holds to the SEP tool-name charset (`A-Za-z0-9._-`) even though it
 * is never listed: the SDK validates on registration, so a `/` in here would
 * put a five-line naming warning on every fully-filtered request.
 */
const LATCH_NAME = "vitemcp.internal.capability-latch";
const LATCH_URI = "vitemcp-internal:capability-latch";

/**
 * The spec's log levels, least severe first. A request's
 * `io.modelcontextprotocol/logLevel` names the least severe one it wants.
 */
const LOG_LEVELS: readonly LoggingLevel[] = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
];

/** A tool's schemas in the form the SDK registers them. */
type SdkToolSchemas = { inputSchema: unknown; outputSchema: unknown };

/** The default logger when stdout carries the protocol: every level to stderr. */
const stderrLogger: Logger = {
  debug: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  log: (...args) => console.error(...args),
  warn: (...args) => console.warn(...args),
};

export class ViteMCP<T extends ViteMCPAuth = ViteMCPAuth> {
  /**
   * The `auth` provider this server was constructed with, or `undefined` when
   * OAuth was configured through the `oauth` option instead (or not at all).
   *
   * Exposed so a caller who inlined the provider into the options — the way
   * every example does — can still reach it at shutdown. The provider holds an
   * `OAuthProxy` with two cleanup timers, and `stop()` deliberately leaves them
   * running: the server does not own the provider, and a stopped server can be
   * started again. The timers do not keep the process alive, so a stopped
   * server lets it exit; they run on until the provider is destroyed, and
   * terminal teardown is the caller's call:
   *
   * ```ts
   * await server.stop();
   * server.authProvider?.destroy();
   * ```
   *
   * In that order — `destroy()` is terminal, and a request still draining would
   * throw against a destroyed provider.
   */
  public get authProvider():
    | AuthProvider<T extends OAuthSession ? T : OAuthSession>
    | undefined {
    return this.#options.auth;
  }

  /**
   * The port the HTTP server is actually listening on, or `null` when it is
   * not running over HTTP. Pass `httpStream.port: 0` to let the OS assign a
   * free port and read it back here — this avoids the race inherent in
   * picking a port first and binding it afterwards.
   */
  public get port(): null | number {
    const address = this.#httpServer?.address();
    return address && typeof address === "object" ? address.port : null;
  }

  public get serverState(): ServerState {
    return this.#serverState;
  }
  #authenticate: Authenticate<T> | undefined;
  /**
   * Carries the `authenticate` result from the HTTP route into the per-request
   * server factory. The SDK invokes that factory from within `handler.fetch`,
   * so the running store is always the one this request established — whereas
   * a field on `this` would be shared by every concurrent request.
   */
  #authStore = new AsyncLocalStorage<{ auth: T | undefined }>();
  #connectedServers: McpServer[] = [];
  #corsMiddleware: null | ReturnType<typeof cors> = null;
  #handler: McpHttpHandler | null = null;
  #honoApp = new Hono();
  #httpServer: http.Server | https.Server | null = null;
  /** The last `start()` or `stop()`, settled either way: see `#inCallOrder`. */
  #lifecycle: Promise<void> = Promise.resolve();
  #logger: Logger;
  #maxToolInputElements: number;
  #options: ServerOptions<T>;
  #prompts: Prompt<T>[] = [];
  /**
   * The RFC 9728 protected-resource document this server publishes, if it
   * publishes one — what a 401 points a client at. Latched when the routes are
   * mounted rather than read back from `auth` per rejection: the provider's
   * config getter builds its proxy on demand and refuses once destroyed.
   */
  #protectedResource: { resource?: unknown } | undefined;
  /** The entries whose `canAccess` was reported: see `#admits`. */
  #reportedCanAccess = new WeakSet<Guarded<T>>();
  #resources: Resource<T>[] = [];
  #resourceTemplates: ResourceTemplate<T>[] = [];
  /**
   * The hostnames a web page may send a request to any route from, while the
   * server is bound to a loopback address; `null` when only the MCP endpoint
   * checks (see `#startHttp`).
   */
  #routeOrigins: null | string[] = null;
  #serverState: ServerState = ServerState.Stopped;
  #stdioHandle: null | StdioServerHandle = null;

  #tools: Tool<T>[] = [];
  /** Each tool's schemas, as `#sdkSchemasFor` converted them. */
  #toolSchemas = new WeakMap<Tool<T>, Promise<SdkToolSchemas | undefined>>();

  public constructor(options: ServerOptions<T>) {
    this.#options = options;
    this.#logger = options.logger ?? console;
    this.#maxToolInputElements = resolveMaxToolInputElements(
      options.maxToolInputElements,
    );

    // An AuthProvider supplies the authenticate hook. Resolved here rather
    // than inside the HTTP path so the wiring is not silently absent on
    // stdio / `connect()`.
    const provider = options.auth;
    this.#authenticate =
      options.authenticate ??
      (provider
        ? (((request: Request) =>
            provider.authenticate(request)) as unknown as Authenticate<T>)
        : undefined);

    this.#honoApp = this.#freshApp();
  }

  // An entry added under a key already in use replaces the one there: the SDK
  // refuses to register a key twice, and as the server is rebuilt for every
  // request, a duplicate failed every request, not only its own. Keys are the
  // SDK's — a resource's URI, and every other entry's name.
  public addPrompt(prompt: Prompt<T>) {
    this.#prompts = this.#prompts.filter((p) => p.name !== prompt.name);
    this.#prompts.push(prompt);
    this.#notifyListChanged("prompts");
  }

  public addPrompts(prompts: Prompt<T>[]) {
    for (const prompt of prompts) {
      this.#prompts = this.#prompts.filter((p) => p.name !== prompt.name);
      this.#prompts.push(prompt);
    }
    this.#notifyListChanged("prompts");
  }

  public addResource(resource: Resource<T>) {
    this.#resources = this.#resources.filter((r) => r.uri !== resource.uri);
    this.#resources.push(resource);
    this.#notifyListChanged("resources");
  }

  public addResources(resources: Resource<T>[]) {
    for (const resource of resources) {
      this.#resources = this.#resources.filter((r) => r.uri !== resource.uri);
      this.#resources.push(resource);
    }
    this.#notifyListChanged("resources");
  }

  public addResourceTemplate(template: ResourceTemplate<T>) {
    this.#resourceTemplates = this.#resourceTemplates.filter(
      (r) => r.name !== template.name,
    );
    this.#resourceTemplates.push(template);
    this.#notifyListChanged("resources");
  }

  public addResourceTemplates(templates: ResourceTemplate<T>[]) {
    for (const template of templates) {
      this.#resourceTemplates = this.#resourceTemplates.filter(
        (r) => r.name !== template.name,
      );
      this.#resourceTemplates.push(template);
    }
    this.#notifyListChanged("resources");
  }

  public addTool<
    Params extends ToolParameters,
    OutputParams extends ToolParameters = ToolParameters,
  >(tool: Tool<T, Params, OutputParams>) {
    assertStandardSchema(tool.parameters, tool.name, "parameters");
    assertStandardSchema(tool.outputSchema, tool.name, "outputSchema");
    this.#tools = this.#tools.filter((t) => t.name !== tool.name);
    this.#tools.push(tool as unknown as Tool<T>);
    this.#notifyListChanged("tools");
  }

  /**
   * Adds tools to the server. Each tool's `execute` takes what the tool's own
   * `parameters` parse to, however the tools of a batch differ.
   */
  public addTools<const Params extends readonly unknown[]>(tools: {
    [K in keyof Params]: {
      outputSchema?: undefined;
    } & Tool<T, Params[K] & ToolParameters>;
  }): void;
  // A batch that declares an `outputSchema` is held to it, as `addTool` holds
  // a tool. TypeScript infers only one schema for each tool written in place,
  // so here every tool shares the batch's schemas, or they are given
  // explicitly...
  public addTools<
    Params extends ToolParameters,
    OutputParams extends ToolParameters = ToolParameters,
  >(tools: readonly Tool<T, Params, OutputParams>[]): void;
  // ...unless the tools were declared beforehand, with their types settled:
  // each is then held to its own schemas. One whose type could not be
  // inferred, or that has a key no tool has, is refused.
  public addTools<Items extends readonly unknown[]>(tools: {
    [K in keyof Items]: unknown extends Items[K]
      ? never
      : [Exclude<keyof Items[K], keyof Tool<T>>] extends [never]
        ? BatchTool<T, Items[K]> & Items[K]
        : never;
  }): void;
  public addTools<
    Params extends ToolParameters,
    OutputParams extends ToolParameters = ToolParameters,
  >(tools: readonly Tool<T, Params, OutputParams>[]) {
    // All checked before any is added: a batch that throws leaves the tools as
    // they were, rather than serving those ahead of the one it threw over.
    for (const tool of tools) {
      assertStandardSchema(tool.parameters, tool.name, "parameters");
      assertStandardSchema(tool.outputSchema, tool.name, "outputSchema");
    }

    for (const tool of tools) {
      this.#tools = this.#tools.filter((t) => t.name !== tool.name);
      this.#tools.push(tool as unknown as Tool<T>);
    }
    this.#notifyListChanged("tools");
  }

  /**
   * Connects the server to an arbitrary transport — used for in-memory unit
   * testing, where a linked transport pair replaces a real socket.
   */
  public async connect(
    transport: Parameters<McpServer["connect"]>[0],
  ): Promise<McpServer> {
    const server = await this.#buildServer(undefined);
    await server.connect(transport);
    this.#connectedServers.push(server);
    this.#serverState = ServerState.Running;
    return server;
  }

  /**
   * Resolves a resource (or resource template) URI to an embeddable resource
   * body, for returning inline from a tool.
   *
   * Pass the calling tool's `context` to resolve the URI as `resources/read`
   * would for that caller: the loader receives that context, `auth` included,
   * and a resource or template whose `canAccess` refuses the caller is not
   * found. Without one, the loader runs outside any request, with `auth`
   * undefined, and `canAccess` is not consulted.
   */
  public async embedded(
    uri: string,
    context?: LoadContext<T>,
  ): Promise<LoadedResource> {
    // Loaders were only ever handed a context built here, so one that scoped
    // what it returned to the caller served the anonymous version to every
    // tool that embedded it. The caller's context brings the caller's access
    // along with its `auth`: otherwise a tool embedding a URI it was handed
    // could reach what `resources/read` refuses that same caller.
    const visible = (entry: Guarded<T>, kind: string): boolean =>
      !context || this.#admits(entry, kind, context.auth);
    // No `release()` for a context built here: one built outside a request has
    // no source signals to stop mirroring. A caller's context is the caller's
    // to release.
    const loadContext = (): LoadContext<T> =>
      context ?? this.#makeContext(undefined, undefined).context;

    const direct = this.#resources.find(
      (resource) => resource.uri === uri && visible(resource, "Resource"),
    );

    if (direct) {
      const loaded = await direct.load(loadContext());
      const first = Array.isArray(loaded) ? loaded[0] : loaded;

      if (!first) {
        throw new UnexpectedStateError(`Resource loaded no content: ${uri}`, {
          uri,
        });
      }

      return {
        ...first,
        mimeType: first.mimeType ?? direct.mimeType,
        uri: first.uri ?? uri,
      };
    }

    let incomplete: { missing: string; name: string } | undefined;

    for (const template of this.#resourceTemplates) {
      if (!visible(template, "Resource template")) {
        continue;
      }

      // Matched as `resources/read` matches it, so a URI reaches the same
      // template, with the same arguments, whichever way it is asked for. A
      // matcher that let `{id}` take a `/` had `docs://{id}` claim
      // `docs://x/history` from `docs://{id}/history`, and handed its loader a
      // path it never declared.
      const found = matchResourceTemplate(template, uri);

      if (!found) {
        continue;
      }

      // One that leaves out an argument it requires gives way to a later
      // template that serves the URI.
      if (found.missing) {
        incomplete ??= { missing: found.missing, name: template.name };
        continue;
      }

      const loaded = await template.load(
        found.variables as Record<string, string>,
        loadContext(),
      );
      const first = Array.isArray(loaded) ? loaded[0] : loaded;

      if (!first) {
        throw new UnexpectedStateError(
          `Resource template loaded no content: ${uri}`,
          { uri },
        );
      }

      return {
        ...first,
        mimeType: first.mimeType ?? template.mimeType,
        uri: first.uri ?? uri,
      };
    }

    if (incomplete) {
      throw new UnexpectedStateError(
        `Resource template '${incomplete.name}' requires argument '${incomplete.missing}'`,
        { uri },
      );
    }

    throw new UnexpectedStateError(`Resource not found: ${uri}`, { uri });
  }

  /** The Hono app serving the HTTP transport, for mounting custom routes. */
  public getApp(): Hono {
    return this.#honoApp;
  }

  /**
   * Whether a tool of this name is registered. `addTool` replaces one that is,
   * so this is how code adding tools of its own — `fromOpenAPI`, say — leaves
   * the ones already there alone.
   */
  public hasTool(name: string): boolean {
    return this.#tools.some((tool) => tool.name === name);
  }

  /**
   * Publishes `notifications/resources/updated` for a URI to any subscription
   * that opted in to it and whose caller may read it. HTTP only: a stdio
   * client is never reached.
   */
  public notifyResourceUpdated(uri: string): void {
    this.#handler?.notify.resourceUpdated(uri);
  }

  public removePrompt(name: string) {
    this.#prompts = this.#prompts.filter((p) => p.name !== name);
    this.#notifyListChanged("prompts");
  }

  public removePrompts(names: string[]) {
    this.#prompts = this.#prompts.filter((p) => !names.includes(p.name));
    this.#notifyListChanged("prompts");
  }

  public removeResource(name: string) {
    this.#resources = this.#resources.filter((r) => r.name !== name);
    this.#notifyListChanged("resources");
  }

  public removeResources(names: string[]) {
    this.#resources = this.#resources.filter((r) => !names.includes(r.name));
    this.#notifyListChanged("resources");
  }

  public removeResourceTemplate(name: string) {
    this.#resourceTemplates = this.#resourceTemplates.filter(
      (r) => r.name !== name,
    );
    this.#notifyListChanged("resources");
  }

  public removeResourceTemplates(names: string[]) {
    this.#resourceTemplates = this.#resourceTemplates.filter(
      (r) => !names.includes(r.name),
    );
    this.#notifyListChanged("resources");
  }

  public removeTool(name: string) {
    this.#tools = this.#tools.filter((t) => t.name !== name);
    this.#notifyListChanged("tools");
  }

  public removeTools(names: string[]) {
    this.#tools = this.#tools.filter((t) => !names.includes(t.name));
    this.#notifyListChanged("tools");
  }

  public async start(
    options:
      | {
          httpStream: {
            /**
             * The hostnames a web page may send requests from, as its
             * `Origin` header names them: `app.example.com`, not
             * `https://app.example.com` (DNS-rebinding guard). The MCP
             * endpoint refuses a page from any other with a 403, and on a
             * loopback address, so does every route. Defaults to
             * `localhost`, `127.0.0.1` and `[::1]` on a loopback address,
             * and to none on any other.
             */
            allowedOrigins?: string[];
            basePath?: string;
            cors?: false | Parameters<typeof cors>[0];
            enableJsonResponse?: boolean;
            endpoint?: string;
            host?: string;
            /**
             * Whether to also serve 2025-era clients. Defaults to
             * `"stateless"`: the SDK client negotiates 2025 unless given
             * `versionNegotiation: { mode: "auto" }`. `"reject"` serves only
             * 2026-07-28 and enforces `Mcp-Method`/`Mcp-Name`.
             */
            legacy?: "reject" | "stateless";
            maxBodySize?: number;
            port: number;
            sslCa?: string;
            sslCert?: string;
            sslKey?: string;
          };
          transportType: "httpStream";
        }
      | { transportType: "stdio" },
  ): Promise<void> {
    return this.#inCallOrder(() => this.#start(options));
  }

  public async stop(): Promise<void> {
    return this.#inCallOrder(() => this.#stop());
  }

  /**
   * Whether `entry`'s `canAccess` lets `auth` see it.
   *
   * One that throws hides the entry, as a refusal would, and is reported the
   * first time (fastmcp#798). Every request builds the whole server, so the
   * throw failed every request, whatever it asked for, rather than hiding the
   * one entry whose check could not be made.
   *
   * Only `true` admits. An `async` one, which the type does not allow, answers
   * a promise, and taken for what it was, that showed the entry to every
   * caller, whatever it would have resolved to. It hides the entry instead,
   * and so does any other answer but a boolean, reported unless it is one a
   * refusal would give, such as `undefined`.
   */
  #admits(entry: Guarded<T>, kind: string, auth: T | undefined): boolean {
    if (!entry.canAccess) {
      return true;
    }

    let admitted: unknown;

    try {
      admitted = entry.canAccess(auth);
    } catch (error) {
      this.#reportCanAccess(
        entry,
        `${kind} '${entry.name}' is hidden, since its canAccess threw: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );

      return false;
    }

    if (typeof admitted === "boolean") {
      return admitted;
    }

    const promised =
      typeof (admitted as null | PromiseLike<unknown>)?.then === "function";

    // Nothing awaits it, so a rejection would go unhandled.
    if (promised) {
      Promise.resolve(admitted).catch(() => {});
    }

    if (admitted) {
      this.#reportCanAccess(
        entry,
        `${kind} '${entry.name}' is hidden, since its canAccess returned ${
          promised ? "a promise" : "something other than a boolean"
        }: canAccess must return true or false, synchronously`,
      );
    }

    return false;
  }

  /**
   * Runs the `authenticate` hook and decides whether the exchange may proceed,
   * returning either the store to run it under or the `Response` refusing it.
   *
   * Deliberately *not* done inside the per-request server factory: that
   * factory's only return channel is an `McpServer`, so a refusal raised there
   * is indistinguishable from a crash and reaches the client as a 500 with no
   * `WWW-Authenticate` — the one header that tells an MCP client where to log
   * in. Doing it here also covers the legacy fallback, which shares the same
   * route, so no transport can be reached without passing this.
   */
  async #authenticateRequest(
    request: Request,
  ): Promise<{ auth: T | undefined } | Response> {
    if (!this.#authenticate) {
      return { auth: undefined };
    }

    let auth: null | T | undefined;

    try {
      auth = await this.#authenticate(request);
    } catch (error) {
      // A hook may throw the exact response it wants sent — the documented way
      // to refuse with a specific status, body or challenge.
      if (error instanceof Response) {
        return error;
      }

      // Anything else is a fault in the hook. Fail closed: a hook that threw
      // did not authorise anyone, so this must never fall through to the
      // handler. Reported here because the throw no longer reaches the SDK's
      // `onerror`, which used to be what logged it.
      this.#logger.error("[ViteMCP error]", error);

      return bearerAuthChallengeResponse(
        new OAuthError(OAuthErrorCode.ServerError, "Internal Server Error"),
      );
    }

    // A falsy result means the hook could not identify the caller, which is a
    // refusal and not an anonymous session: `AuthProvider.authenticate`
    // returns `undefined` for a missing, malformed or revoked bearer token.
    // Serving those requests anyway would hand every primitive that has no
    // `canAccess` guard to callers who presented no credentials at all.
    // Tested for falsiness rather than nullishness because a session is always
    // an object here, so nothing legitimate is caught — but an untyped hook
    // returning `false` is caught, and it plainly means "no".
    if (!auth) {
      return this.#options.allowAnonymous
        ? { auth: undefined }
        : this.#unauthorized(request);
    }

    return { auth };
  }

  /**
   * `era` is the protocol era the server will speak, where it is known: one
   * built for `connect()` speaks whichever the client picks.
   * `resourceSubscriptions` declares `resources.subscribe`. Set it only where
   * `notifyResourceUpdated` delivers: to 2026-07-28 HTTP clients.
   */
  async #buildServer(
    auth: T | undefined,
    {
      era,
      resourceSubscriptions = false,
    }: { era?: "legacy" | "modern"; resourceSubscriptions?: boolean } = {},
  ): Promise<McpServer> {
    const server = new McpServer(
      {
        description: this.#options.description,
        icons: this.#options.icons,
        name: this.#options.name,
        title: this.#options.title,
        version: this.#options.version,
        websiteUrl: this.#options.websiteUrl,
      },
      {
        // Without it the SDK refuses to send `notifications/message`, and
        // `log.*` swallows the refusal, so every log line vanished silently.
        // Left out for a 2025-era client: `log.*` answers only the 2026-07-28
        // per-request opt-in, so the `logging/setLevel` it would promise that
        // client could never take effect.
        capabilities: era === "legacy" ? {} : { logging: {} },
        instructions: this.#options.instructions,
        maxToolInputElements: this.#maxToolInputElements,
      },
    );

    const visible = <P extends Guarded<T>>(
      all: readonly P[],
      kind: string,
    ): P[] => all.filter((entry) => this.#admits(entry, kind, auth));

    // A tool whose schemas cannot be converted is left out rather than allowed
    // to fail the request: every request builds the whole server, so one such
    // tool would otherwise take down every method, not just itself.
    const tools = (
      await Promise.all(
        visible(this.#tools, "Tool").map(async (tool) => {
          const schemas = await this.#sdkSchemasFor(tool);

          return schemas && { schemas, tool };
        }),
      )
    ).filter((entry) => entry !== undefined);
    const resources = visible(this.#resources, "Resource");
    const resourceTemplates = visible(
      this.#resourceTemplates,
      "Resource template",
    );
    const prompts = visible(this.#prompts, "Prompt");

    for (const { schemas, tool } of tools) {
      const outputSchema = schemas.outputSchema as StandardSchemaV1 | undefined;
      const parse =
        outputSchema &&
        ((payload: unknown) =>
          parseStructuredContent(outputSchema, payload, tool.name));

      const call = async (args: unknown, ctx: unknown) => {
        // Paired so the deadline reaches `execute` through `context.signal`
        // as well as rejecting the caller — a timeout the tool cannot see
        // leaves its work running behind an already-settled promise.
        const timeout = tool.timeoutMs
          ? { controller: new AbortController(), ms: tool.timeoutMs }
          : undefined;
        const { context, release } = this.#makeContext(
          auth,
          ctx,
          timeout?.controller.signal,
        );

        try {
          const result = await (timeout
            ? withTimeout(tool.execute(args, context), timeout, tool.name)
            : tool.execute(args, context));
          return serializableToolResult(
            await normalizeToolResult(result, parse),
            tool.name,
          );
        } catch (error) {
          if (error instanceof UserError) {
            // The SDK checks a success's structured content against the
            // output schema, not an error's, but a client may check both — the
            // v1 SDK's does. Extras that did not match had that client throw
            // the message away, as a -32602, so they are sent only if they do,
            // and as the schema parses them, as a success's content is.
            const structuredContent =
              error.extras && parse
                ? await parse(error.extras).catch(() => undefined)
                : error.extras;

            return serializableToolResult(
              {
                content: [{ text: error.message, type: "text" }],
                isError: true,
                ...(structuredContent ? { structuredContent } : {}),
              },
              tool.name,
            );
          }
          throw error;
        } finally {
          release();
        }
      };

      server.registerTool(
        tool.name,
        {
          _meta: tool._meta,
          annotations: tool.annotations,
          description: tool.description,
          inputSchema: schemas.inputSchema as never,
          outputSchema: (outputSchema && alreadyParsed(outputSchema)) as never,
        },
        // The SDK passes arguments only to a tool that declares an input
        // schema; one that does not is called with the request context alone.
        // Registering `call` as it stands would take that context for `args`
        // and leave the tool without one: no progress, no logs, no request id
        // and a `signal` that never fires. Its arguments are the empty object,
        // as a prompt's or a resource template's are when there are none:
        // handed `undefined`, a tool that read them as an object threw.
        (schemas.inputSchema ? call : (ctx: unknown) => call({}, ctx)) as never,
      );
    }

    for (const resource of resources) {
      server.registerResource(
        resource.name,
        resource.uri,
        {
          cacheHint: resource.cache,
          description: resource.description,
          mimeType: resource.mimeType,
        },
        (async (uri: URL, ctx: unknown) => {
          const { context, release } = this.#makeContext(auth, ctx);

          try {
            const loaded = await resource.load(context);
            const bodies = Array.isArray(loaded) ? loaded : [loaded];
            return {
              contents: bodies.map((body) => ({
                ...body,
                mimeType: body.mimeType ?? resource.mimeType,
                uri: body.uri ?? uri.toString(),
              })),
            };
          } catch (error) {
            throw toProtocolError(error);
          } finally {
            release();
          }
        }) as never,
      );
    }

    for (const [index, template] of resourceTemplates.entries()) {
      // No prototype, because the SDK looks a variable's completer up here by
      // name: on a plain object, asking to complete a variable called
      // `constructor` or `toString` found `Object.prototype`'s, called it, and
      // failed the request instead of answering with nothing.
      const complete: Record<
        string,
        (value: string, context?: CompletionContext) => Promise<string[]>
      > = Object.create(null);
      const listed = new Map(
        (template.arguments ?? []).map((arg) => [arg.name, arg]),
      );
      // The template's own completer answers for every variable in it. Taken
      // from `arguments` alone, it was never called for one they left out, nor
      // at all for a template that lists none.
      const variables = new Set([
        ...listed.keys(),
        ...new UriTemplate(template.uriTemplate).variableNames,
      ]);
      for (const name of variables) {
        const completer =
          listed.get(name)?.complete ??
          (template.complete
            ? (value: string, context?: CompletionContext) =>
                template.complete!(name, value, context)
            : undefined);

        if (completer) {
          complete[name] = toSdkCompleter(completer);
        }
      }

      const later = resourceTemplates.slice(index + 1);

      server.registerResource(
        template.name,
        new SDKResourceTemplate(
          // A match that leaves out an argument the template requires, as a
          // query expression lets a URI do, gives way to a later template
          // that serves the URI. Without one, it takes the URI, to answer
          // that the argument is missing.
          new MatchedUriTemplate(template.uriTemplate, (uri) => {
            const found = matchResourceTemplate(template, uri);

            return found &&
              (!found.missing || !later.some((next) => fullyMatches(next, uri)))
              ? found.variables
              : null;
          }),
          { complete: complete as never, list: undefined },
        ),
        {
          cacheHint: template.cache,
          description: template.description,
          mimeType: template.mimeType,
        },
        (async (uri: URL, args: Record<string, string>, ctx: unknown) => {
          const missing = matchResourceTemplate(
            template,
            uri.toString(),
          )?.missing;

          if (missing) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidParams,
              `Resource template '${template.name}' requires argument '${missing}'`,
            );
          }

          const { context, release } = this.#makeContext(auth, ctx);

          try {
            const loaded = await template.load(args ?? {}, context);
            const bodies = Array.isArray(loaded) ? loaded : [loaded];
            return {
              contents: bodies.map((body) => ({
                ...body,
                mimeType: body.mimeType ?? template.mimeType,
                uri: body.uri ?? uri.toString(),
              })),
            };
          } catch (error) {
            throw toProtocolError(error);
          } finally {
            release();
          }
        }) as never,
      );
    }

    for (const prompt of prompts) {
      const argsSchema = promptArgsSchema(prompt);

      // The SDK answers `prompts/get` with exactly what `load` returns, so the
      // description `prompts/list` shows is added here. One the loaded result
      // brings wins.
      const descriptionField =
        prompt.description === undefined
          ? {}
          : { description: prompt.description };

      const load = async (
        args: Record<string, string> | undefined,
        ctx: unknown,
      ) => {
        const { context, release } = this.#makeContext(auth, ctx);

        try {
          const loaded = await prompt.load(args ?? {}, context);

          if (typeof loaded !== "string") {
            return { ...descriptionField, ...loaded };
          }

          return {
            ...descriptionField,
            messages: [
              {
                content: { text: loaded, type: "text" },
                role: "user" as const,
              },
            ],
          };
        } catch (error) {
          throw toProtocolError(error);
        } finally {
          release();
        }
      };

      server.registerPrompt(
        prompt.name,
        { argsSchema, description: prompt.description } as never,
        // As for tools: without `argsSchema` the SDK passes the request
        // context alone.
        (argsSchema ? load : (ctx: unknown) => load(undefined, ctx)) as never,
      );
    }

    // `canAccess` is documented to filter rejected primitives out of the list,
    // so a caller who may see none of them is owed an empty list. The SDK
    // registers a family's request handlers — and its capability — on the
    // first `registerTool`/`registerResource`/`registerPrompt`, so a request
    // that registered nothing never got them and `tools/list` came back
    // `-32601 Method not found`: the method does not exist, rather than the
    // caller may see nothing in it. Registering a placeholder and removing it
    // latches the handlers without the placeholder ever being listed or
    // callable — and it cannot collide, because this runs only when nothing
    // else in the family registered. A server carrying none of a primitive at
    // all still advertises nothing, so `-32601` stays correct there.
    if (this.#tools.length > 0 && tools.length === 0) {
      server
        .registerTool(LATCH_NAME, {}, (() => ({ content: [] })) as never)
        .remove();
    }

    // One registration latches `resources/list`, `resources/templates/list`
    // and `resources/read` together, so the two resource families share it.
    if (
      this.#resources.length + this.#resourceTemplates.length > 0 &&
      resources.length + resourceTemplates.length === 0
    ) {
      server
        .registerResource(LATCH_NAME, LATCH_URI, {}, (() => ({
          contents: [],
        })) as never)
        .remove();
    }

    if (this.#prompts.length > 0 && prompts.length === 0) {
      server
        .registerPrompt(LATCH_NAME, {}, (() => ({ messages: [] })) as never)
        .remove();
    }

    // The SDK drops `resourceSubscriptions` from a `subscriptions/listen`
    // filter unless the server declares `resources.subscribe`, so without it
    // no update ever reached a client. Added to a resources capability that
    // registration declared, never in place of one: a server without resources
    // must not advertise the family.
    if (resourceSubscriptions && server.server.getCapabilities().resources) {
      server.server.registerCapabilities({ resources: { subscribe: true } });
    }

    return server;
  }

  /**
   * Whether `resources/read` would serve `uri` to this caller: a resource of
   * that URI, or a template matching it, that `canAccess` leaves visible.
   */
  #canRead(uri: string, auth: T | undefined): boolean {
    return (
      this.#resources.some(
        (resource) =>
          resource.uri === uri && this.#admits(resource, "Resource", auth),
      ) ||
      this.#resourceTemplates.some(
        (template) =>
          this.#admits(template, "Resource template", auth) &&
          fullyMatches(template, uri),
      )
    );
  }

  /**
   * The bus `notifyResourceUpdated` publishes to and `subscriptions/listen`
   * streams read from, narrowed per stream to updates its caller could read.
   *
   * `canAccess` keeps a resource out of `resources/read`, so its updates must
   * not reach that caller either, or subscribing to the URI would reveal what
   * reading it cannot. The SDK subscribes a stream while serving its listen
   * request, so that caller's auth is still in scope here.
   */
  #eventBus(): ServerEventBus {
    const events = new InMemoryServerEventBus((error) =>
      this.#logger.error("[ViteMCP error]", error),
    );

    return {
      publish: (event) => events.publish(event),
      subscribe: (listener) => {
        const auth = this.#authStore.getStore()?.auth;

        return events.subscribe((event) => {
          if (
            event.kind !== "resource_updated" ||
            this.#canRead(event.uri, auth)
          ) {
            listener(event);
          }
        });
      },
    };
  }

  /**
   * Builds the Hono app with the CORS shim, and the origin check after it,
   * installed ahead of user routes.
   */
  #freshApp(): Hono {
    const app = new Hono();

    app.use("*", (c, next) =>
      this.#corsMiddleware ? this.#corsMiddleware(c, next) : next(),
    );

    // After CORS, as the MCP endpoint's own check is: a preflight is answered,
    // and the request it clears is the one refused.
    app.use("*", async (c, next) => {
      const refused =
        this.#routeOrigins &&
        originValidationResponse(c.req.raw, this.#routeOrigins);

      if (refused) {
        return refused;
      }

      await next();
    });

    return app;
  }

  /**
   * Runs `transition` once every `start()` and `stop()` called before it has
   * settled, so that each finds the server as the last one left it. Run as
   * they came, a `stop()` during a `start()` closed a listener that had not
   * come up yet, and that `start()` never settled; and a `start()` right
   * behind a `stop()` was refused, as though the server were still running
   * (fastmcp#766). One that fails does not hold up the next.
   */
  #inCallOrder(transition: () => Promise<void>): Promise<void> {
    const settled = this.#lifecycle.then(transition);

    this.#lifecycle = settled.catch(() => {});

    return settled;
  }

  /**
   * Bridges the v2 per-request context onto ViteMCP's `Context`.
   *
   * `timeoutSignal` is folded into `context.signal` for a tool that declares
   * `timeoutMs`; everything else mirrors the SDK's request signal alone. Call
   * `release()` once the handler has settled — see {@link requestScope}. It
   * also ends the context's notifications, as an abort does.
   */
  #makeContext(
    auth: T | undefined,
    rawCtx: unknown,
    timeoutSignal?: AbortSignal,
  ): { context: Context<T>; release: () => void } {
    const ctx = rawCtx as {
      mcpReq?: {
        _meta?: {
          progressToken?: number | string;
        };
        /**
         * The reserved `io.modelcontextprotocol/*` keys, which the SDK moves
         * here out of `_meta`.
         */
        envelope?: { [LOG_LEVEL_META_KEY]?: LoggingLevel };
        id?: string;
        inputResponses?: Record<string, unknown>;
        notify?: (n: unknown) => Promise<void>;
        requestState?: <T>() => T | undefined;
        signal?: AbortSignal;
      };
    };
    const mcpReq = ctx?.mcpReq;
    const scope = requestScope(mcpReq?.signal, timeoutSignal);
    let settled = false;

    // A request's notifications stop with it: once it is cancelled, times out
    // or has been answered, nothing is left for them to belong to. One sent
    // anyway reached a client that had let its progress token go, which
    // reports it as unknown; over HTTP the request's stream is gone, and the
    // send threw "Not connected" into the handler.
    const notify = async (notification: unknown): Promise<void> => {
      if (settled || scope.signal.aborted) {
        return;
      }

      await mcpReq?.notify?.(notification);
    };

    // The spec forbids `notifications/message` for a request that did not opt
    // in via `_meta`, and the level it opts in with is a floor: a client that
    // asks for `error` wants errors, not everything. Failures are swallowed: a
    // log line must never take down the request.
    const requestedLevel = mcpReq?.envelope?.[LOG_LEVEL_META_KEY];

    const emit = (
      level: LoggingLevel,
      message: string,
      data?: SerializableValue,
    ) => {
      if (
        !requestedLevel ||
        LOG_LEVELS.indexOf(level) < LOG_LEVELS.indexOf(requestedLevel)
      ) {
        return;
      }

      void notify({
        method: "notifications/message",
        params: { data: { context: data, message }, level },
      }).catch(() => {});
    };

    return {
      context: {
        auth,
        elicit: (params) =>
          inputRequired.elicit({
            message: params.message,
            requestedSchema: params.requestedSchema as never,
          }),
        input: (key, schema) =>
          acceptedContent(
            mcpReq?.inputResponses,
            key,
            schema as never,
          ) as never,
        inputRequired: (inputRequests, requestState) =>
          inputRequired({ inputRequests, requestState }),
        inputResponses: mcpReq?.inputResponses,
        log: {
          debug: (m, d) => emit("debug", m, d),
          error: (m, d) => emit("error", m, d),
          info: (m, d) => emit("info", m, d),
          warn: (m, d) => emit("warning", m, d),
        },
        reportProgress: async (progress) => {
          const progressToken = mcpReq?._meta?.progressToken;

          // No token means the client did not ask for progress on this request;
          // emitting anyway would be an uncorrelatable notification.
          if (progressToken === undefined) {
            return;
          }

          await notify({
            method: "notifications/progress",
            params: {
              message: progress.message,
              progress: progress.progress,
              progressToken,
              total: progress.total,
            },
          });
        },
        requestId: mcpReq?.id,
        // The SDK exposes this as an accessor; call it so callers get the
        // value.
        requestState: mcpReq?.requestState?.<string>(),
        signal: scope.signal,
      },
      release: () => {
        settled = true;
        scope.release();
      },
    };
  }

  /**
   * Publishes a change event to any open `subscriptions/listen` stream. This
   * replaces the 2025-era `notifications/*_list_changed` broadcast, which had
   * no addressee on a stateless transport.
   */
  #notifyListChanged(kind: "prompts" | "resources" | "tools") {
    // Typed on purpose: a cast here once let wrong method names no-op.
    const notifier = this.#handler?.notify;

    if (!notifier) {
      return;
    }

    if (kind === "tools") notifier.toolsChanged();
    if (kind === "prompts") notifier.promptsChanged();
    if (kind === "resources") notifier.resourcesChanged();
  }

  /** Warns of `entry`'s `canAccess`, the first time only. */
  #reportCanAccess(entry: Guarded<T>, message: string): void {
    if (!this.#reportedCanAccess.has(entry)) {
      this.#reportedCanAccess.add(entry);
      this.#logger.warn(`[ViteMCP warning] ${message}`);
    }
  }

  /**
   * A tool's schemas in the form the SDK registers them, or `undefined` for a
   * tool whose schemas cannot be converted — reported when that is found.
   *
   * Converted once per tool: `#buildServer` runs on every request, so a tool
   * that cannot be served would otherwise be reported on each of them.
   */
  #sdkSchemasFor(tool: Tool<T>): Promise<SdkToolSchemas | undefined> {
    let schemas = this.#toolSchemas.get(tool);

    if (!schemas) {
      schemas = Promise.all([
        this.#toSdkSchema(
          tool.parameters,
          `Tool "${tool.name}" parameters`,
          "input",
        ),
        this.#toSdkSchema(
          tool.outputSchema,
          `Tool "${tool.name}" outputSchema`,
          "output",
        ),
      ]).then(
        ([inputSchema, outputSchema]) => ({ inputSchema, outputSchema }),
        (error: unknown) => {
          this.#logger.error(
            `[ViteMCP error] Tool "${tool.name}" is not served:`,
            error,
          );

          return undefined;
        },
      );
      this.#toolSchemas.set(tool, schemas);
    }

    return schemas;
  }

  async #start(options: Parameters<ViteMCP<T>["start"]>[0]): Promise<void> {
    // Starting a transport again replaced its handle, and `stop()` closes only
    // the handle it holds: the first went on running after `stop()` returned —
    // an HTTP listener holding its port, and the process, open.
    if (
      options.transportType === "stdio" ? this.#stdioHandle : this.#httpServer
    ) {
      throw new UnexpectedStateError(
        `ViteMCP is already running on ${
          options.transportType === "stdio" ? "stdio" : "HTTP"
        }; call stop() before starting it again`,
      );
    }

    this.#serverState = ServerState.Starting;

    try {
      if (options.transportType === "stdio") {
        // stdout is the transport here, and the default console logger writes
        // info, log and debug to it — straight into the stream the client
        // parses as JSON-RPC. A logger passed in is the caller's to direct.
        this.#logger = this.#options.logger ?? stderrLogger;
        this.#stdioHandle = serveStdio(({ era }) =>
          this.#buildServer(undefined, { era }),
        );
        this.#logger.info(`[ViteMCP info] server is running on stdio`);
      } else {
        await this.#startHttp(options.httpStream);
      }

      this.#serverState = ServerState.Running;
    } catch (error) {
      // An HTTP start that failed, on a port in use say, is undone, so that
      // nothing is left behind to make the next `start()` refuse to run.
      if (options.transportType === "httpStream") {
        await this.#stopHttp();
      }

      this.#serverState = ServerState.Error;
      throw error;
    }
  }

  async #startHttp(config: {
    allowedOrigins?: string[];
    basePath?: string;
    cors?: false | Parameters<typeof cors>[0];
    enableJsonResponse?: boolean;
    endpoint?: string;
    host?: string;
    legacy?: "reject" | "stateless";
    maxBodySize?: number;
    port: number;
    sslCa?: string;
    sslCert?: string;
    sslKey?: string;
  }): Promise<void> {
    const maxBodySize = config.maxBodySize ?? OAUTH_PROXY_MAX_BODY_SIZE;

    this.#handler = createMcpHandler(
      // Authentication has already run in the route below, which is the only
      // place that can turn a refusal into an HTTP status. What reaches here
      // is either an authenticated session or a deliberately anonymous one.
      async ({ era }) =>
        this.#buildServer(this.#authStore.getStore()?.auth, {
          era,
          // A 2025-era client reads `resources.subscribe` as a promise of
          // `resources/subscribe`, which is not served.
          resourceSubscriptions: era === "modern",
        }),
      {
        bus: this.#eventBus(),
        // Tradeoff: `server/discover` advertises only 2026-07-28, so legacy
        // requests are answered unadvertised and skip Mcp-* validation.
        legacy: config.legacy ?? "stateless",
        // The SDK reads the body again, under a cap of its own: 4 MiB unless
        // told otherwise, which refused bodies a larger `maxBodySize` admits.
        // The request listener has applied this one already.
        maxRequestBodySize: maxBodySize,
        ...(config.enableJsonResponse ? { responseMode: "json" as const } : {}),
        onerror: (error) => this.#logger.error("[ViteMCP error]", error),
      },
    );

    this.#corsMiddleware = config.cors === false ? null : cors(config.cors);

    // An explicit `oauth` config is served as written. A provider's cannot be
    // complete until the endpoint is known, which is here.
    const provider = this.#options.auth;
    const oauth =
      this.#options.oauth ??
      (provider &&
        withEndpointAsResource(
          provider.getOAuthConfig(),
          config.endpoint ?? "/mcp",
        ));

    if (
      oauth?.enabled !== false &&
      (oauth?.proxy ?? oauth?.authorizationServer ?? oauth?.protectedResource)
    ) {
      this.#honoApp.route(
        "/",
        createOAuthRouter({
          authorizationServer: oauth.authorizationServer,
          basePath: config.basePath,
          endpoint: config.endpoint ?? "/mcp",
          protectedResource: oauth.protectedResource,
          proxy: oauth.proxy,
        }),
      );

      this.#protectedResource = oauth.protectedResource;
    }

    const health = this.#options.health;
    if (health?.enabled !== false) {
      this.#honoApp.get(health?.path ?? "/health", (c) =>
        c.text(health?.message ?? "ok", (health?.status ?? 200) as 200),
      );
    }

    const endpoint = `${config.basePath ?? ""}${config.endpoint ?? "/mcp"}`;
    const handler = this.#handler;
    const host = config.host ?? "127.0.0.1";
    const isLoopback = ["::1", "127.0.0.1", "localhost"].includes(host);

    // Default-deny on loopback (the DNS-rebinding case); a routable bind is
    // assumed deliberate and must configure its own origins.
    const allowedOrigins =
      config.allowedOrigins ?? (isLoopback ? localhostAllowedOrigins() : []);

    if (!config.allowedOrigins && !isLoopback) {
      this.#logger.warn(
        `[ViteMCP warning] no 'allowedOrigins' configured while bound to ${host}; browser origins will be rejected`,
      );
    }

    // Only the MCP endpoint checked, so on a loopback server a page from any
    // other site reached the rest — custom routes, the health check, the OAuth
    // endpoints — and, CORS being open to all by default, read what they
    // answered. There, every route refuses such a page as the endpoint does.
    // A routable bind is public by choice, and the routes added to it may
    // serve pages elsewhere, so it is left to its MCP endpoint's check.
    this.#routeOrigins = isLoopback ? allowedOrigins : null;

    // A Hono route, not a pre-routing short-circuit, so CORS covers it.
    // Routing around Hono 405'd every preflight — and this revision makes
    // every POST preflighted via `Mcp-Method`/`Mcp-Name`.
    this.#honoApp.all(endpoint, async (c) => {
      // Transport security (MUST): a present-but-unrecognised Origin is 403.
      // Stops DNS rebinding; requests with no Origin are unaffected.
      const rejected = originValidationResponse(c.req.raw, allowedOrigins);

      if (rejected) {
        return rejected;
      }

      const authenticated = await this.#authenticateRequest(c.req.raw);

      if (authenticated instanceof Response) {
        return authenticated;
      }

      return this.#authStore.run(authenticated, () => handler.fetch(c.req.raw));
    });

    const app = this.#honoApp;

    const useTls = Boolean(config.sslCert && config.sslKey);

    const requestListener = (
      req: http.IncomingMessage,
      res: http.ServerResponse,
    ) => {
      void (async () => {
        try {
          // The cap must apply before conversion: reading first and
          // measuring after is the DoS this guards against.
          const body = await readCappedNodeBody(req, maxBodySize);

          if (body === OVERSIZE) {
            res.writeHead(400, {
              Connection: "close",
              "Content-Type": "application/json",
            });
            // Drain rather than pause (pausing stalls the response), then
            // half-close once the 400 has flushed. A forced destroy would RST
            // while the client is still writing and discard the response.
            req.resume();
            res.once("finish", () => res.socket?.end());
            res.end(
              JSON.stringify({
                error: "invalid_request",
                error_description: `Request body exceeds ${formatBytes(maxBodySize)}`,
              }),
            );
            return;
          }

          // Node req/res go through as Hono's env so custom routes can still
          // reach `c.env.incoming`.
          const response = await app.fetch(
            nodeToWebRequest(req, body, useTls, clientDisconnectSignal(res)),
            {
              incoming: req,
              outgoing: res,
            },
          );

          res.writeHead(response.status, toNodeHeaders(response.headers));

          if (!response.body) {
            res.end();
            return;
          }

          // Node holds the head back until the first body byte, which for an
          // SSE stream means the client's `fetch` stays pending until the
          // first event — and a stream that fails before then is a bare
          // socket close with no status to read.
          res.flushHeaders();

          // Piped, not buffered: `arrayBuffer()` withholds every byte until
          // the handler is done, which collapses an SSE stream into a single
          // delivery at the end — `reportProgress` then lands with the tool
          // result instead of during the call. `pipeline` also carries a
          // client disconnect back into the body, so an abandoned stream
          // stops producing.
          await pipeline(Readable.fromWeb(response.body), res);
        } catch (error) {
          // Past `writeHead` the exchange is committed: no status is left to
          // send, and ending cleanly would frame a truncated body as a whole
          // one. Abort so the client reads it as the failure it is.
          if (res.headersSent) {
            // A client that hung up first is routine, and its own doing.
            const disconnected =
              (error as NodeJS.ErrnoException).code ===
              "ERR_STREAM_PREMATURE_CLOSE";

            if (disconnected) {
              this.#logger.debug(
                `[ViteMCP debug] client disconnected mid-response:`,
                error,
              );
            } else {
              this.#logger.error(
                `[ViteMCP error] response stream failed:`,
                error,
              );
            }

            res.destroy();
            return;
          }

          // A body that aborts mid-stream rejects here. Settle with a 400
          // rather than leaving the exchange pending forever.
          this.#logger.debug(`[ViteMCP debug] request failed:`, error);

          res.writeHead(400, {
            Connection: "close",
            "Content-Type": "application/json",
          });

          res.end(
            JSON.stringify({
              error: "invalid_request",
              error_description: "Request body could not be read",
            }),
          );
        }
      })();
    };

    // TLS is terminated here when certs are supplied, rather than assuming a
    // proxy in front.
    this.#httpServer = useTls
      ? https.createServer(
          {
            ...(config.sslCa ? { ca: await readFile(config.sslCa) } : {}),
            cert: await readFile(config.sslCert!),
            key: await readFile(config.sslKey!),
          },
          requestListener,
        )
      : http.createServer(requestListener);

    const httpServer = this.#httpServer;

    // A port in use is reported as an `error` event. Without a listener for
    // it, `start()` never settled, and the error was thrown where no caller
    // could catch it, which ends a Node process.
    await new Promise<void>((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(config.port, config.host ?? "127.0.0.1", () => {
        httpServer.off("error", reject);
        resolve();
      });
    });

    this.#logger.info(
      `[ViteMCP info] server is running on ${useTls ? "HTTPS" : "HTTP"} at ${
        useTls ? "https" : "http"
      }://${config.host ?? "127.0.0.1"}:${this.port ?? config.port}${endpoint}`,
    );
  }

  async #stop(): Promise<void> {
    for (const server of this.#connectedServers) {
      await server.close().catch(() => {});
    }
    this.#connectedServers = [];

    await this.#stdioHandle?.close?.();
    this.#stdioHandle = null;

    await this.#stopHttp();

    this.#serverState = ServerState.Stopped;
  }

  /** Closes the HTTP transport, and whatever a `start()` of it had set up. */
  async #stopHttp(): Promise<void> {
    // Hono seals its matcher once used, so a restarted server needs a fresh
    // app; the routes are re-registered by the next `start()`.
    this.#honoApp = this.#freshApp();
    this.#corsMiddleware = null;
    this.#routeOrigins = null;

    await this.#handler?.close();
    this.#handler = null;

    const httpServer = this.#httpServer;
    this.#httpServer = null;

    // One that failed to listen reports that it is not running, which is no
    // reason to stop: it is closed either way.
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  }

  /**
   * A tool schema in the form the SDK registers it — see `toSdkSchema` — with
   * a failed conversion reported under the tool's own name.
   */
  async #toSdkSchema(
    schema: unknown,
    label: string,
    io: "input" | "output",
  ): Promise<unknown> {
    try {
      return await toSdkSchema(schema, io, convertToJsonSchema);
    } catch (error) {
      throw new UnexpectedStateError(
        `${label} is not a supported Standard Schema: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { label },
      );
    }
  }

  /**
   * The RFC 6750 §3 challenge sent when `authenticate` refuses a request.
   *
   * `resource_metadata` (RFC 9728 §5.1) is the parameter that turns a bare
   * rejection into a login: it points the client at this server's
   * protected-resource document, from which it discovers the authorization
   * server and starts the flow. It is omitted when this server publishes no
   * such document.
   *
   * The URL is formed from the resource that document names: the address the
   * server was configured as, which is the one a client can reach. The
   * request's own URL is not that address behind a proxy that terminates TLS —
   * it carries the listener's scheme and whatever Host was forwarded, so a
   * challenge built from it sent clients to `http://`, or to an internal host.
   * It is the fallback only, for a document that names no resource.
   */
  #unauthorized(request: Request): Response {
    const published = this.#protectedResource;

    return bearerAuthChallengeResponse(
      new OAuthError(OAuthErrorCode.InvalidToken, "Authentication required"),
      published
        ? {
            resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(
              toUrl(published.resource) ?? new URL(request.url),
            ),
          }
        : {},
    );
  }
}

/** `value` as a URL, or `undefined` when it is not an absolute one. */
const toUrl = (value: unknown): undefined | URL =>
  typeof value === "string" && URL.canParse(value) ? new URL(value) : undefined;

/**
 * An auth provider's OAuth config, naming the MCP endpoint as the protected
 * resource rather than the provider's base URL.
 *
 * RFC 9728 §3.3: the document served at
 * `/.well-known/oauth-protected-resource<endpoint>` must name the URL that
 * path was derived from, and strict clients discard one that does not. The
 * base URL already carries any `basePath`, as the proxy's own endpoints do.
 */
const withEndpointAsResource = <
  C extends { protectedResource: { resource: string } },
>(
  config: C,
  endpoint: string,
): C => ({
  ...config,
  protectedResource: {
    ...config.protectedResource,
    resource: `${withoutTrailingSlash(config.protectedResource.resource)}${endpoint}`,
  },
});

/**
 * Builds a web-standard Request from a Node request whose body is already
 * consumed. The SDK's `toWebRequest` would either re-read the drained stream
 * or JSON-stringify the body a second time.
 */
const nodeToWebRequest = (
  req: http.IncomingMessage,
  body: Buffer,
  secure: boolean,
  signal: AbortSignal,
): Request => {
  const host = req.headers.host ?? "localhost";
  // Scheme has to follow the listener, or absolute URLs derived from
  // `c.req.url` (issuers, redirect URIs) come out as http:// under TLS.
  const url = `${secure ? "https" : "http"}://${host}${req.url ?? "/"}`;
  const headers = new Headers();

  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || name.startsWith(":")) {
      continue;
    }

    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    } else {
      headers.set(name, value);
    }
  }

  const method = (req.method ?? "GET").toUpperCase();
  const hasBody = method !== "GET" && method !== "HEAD" && body.byteLength > 0;

  return new Request(url, {
    headers,
    method,
    signal,
    ...(hasBody ? { body } : {}),
  });
};

/**
 * A response's headers in the form Node writes them.
 *
 * `Headers` folds a repeated header into one comma-joined value, except
 * `Set-Cookie`: a cookie's own `Expires` contains a comma, so it yields an
 * entry per cookie instead. An object keyed by header name keeps only the last
 * of those, which dropped every cookie but one. Given an array, Node writes a
 * header line for each entry.
 */
const toNodeHeaders = (headers: Headers): http.OutgoingHttpHeaders => {
  const cookies = headers.getSetCookie();

  return {
    ...Object.fromEntries(headers),
    ...(cookies.length > 0 ? { "set-cookie": cookies } : {}),
  };
};

/**
 * Aborts when the client goes away before the response is written.
 *
 * The SDK reads `Request.signal` to tear the exchange down and abort in-flight
 * handlers, and a hand-built `Request` otherwise carries one that never fires
 * — so on Node this has to be wired to the socket. Edge runtimes supply their
 * own and need none of this.
 *
 * Keyed off `res`, not `req`: the request stream is fully drained before this
 * runs, so its `close` has already fired and says nothing about the client.
 */
const clientDisconnectSignal = (res: http.ServerResponse): AbortSignal => {
  const controller = new AbortController();

  // A completed response emits `close` too; only a premature one is a
  // disconnect.
  const abortIfPremature = () => {
    if (!res.writableEnded) {
      controller.abort(new Error("Client disconnected"));
    }
  };

  // Subscribing to an already-closed response would never fire, leaving the
  // handler unaware the caller is gone. Not reachable today — nothing awaits
  // between the body read and here — but one `await` away from being so.
  if (res.closed) {
    abortIfPremature();
  } else {
    res.once("close", abortIfPremature);
  }

  return controller.signal;
};

/**
 * Rejects if a tool outruns its `timeoutMs`, and aborts `timeout.controller`
 * first so `execute` — which reaches that signal through `context.signal` —
 * can abandon whatever it started instead of running on unobserved.
 */
const withTimeout = <T>(
  work: Promise<T>,
  timeout: { controller: AbortController; ms: number },
  toolName: string,
): Promise<T> =>
  new Promise<T>((resolve, reject) => {
    const expire = () => {
      const error = new UserError(
        `Tool '${toolName}' timed out after ${timeout.ms}ms`,
        { timeoutMs: timeout.ms, toolName },
      );

      // Abort before rejecting so the reason `execute` observes is the same
      // error the caller receives.
      timeout.controller.abort(error);
      reject(error);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;

    // A negative `timeoutMs` is a deadline already past. A timer takes it as
    // 1 ms, so a tool that settled within that millisecond succeeded, and
    // only a slower one timed out (fastmcp#841). Expired here, before `work`
    // can settle, every call times out.
    if (timeout.ms < 0) {
      expire();
    } else {
      timer = setTimeout(expire, timerDelay(timeout.ms));
    }

    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });

/**
 * Builds `context.signal` — never `undefined`, so callers can forward it to
 * `fetch` without a guard — and bounds it to a single handler run.
 *
 * Handing the SDK's request signal straight through would abort on *success*
 * too: the per-request transport is torn down as soon as the result is sent,
 * which aborts every controller it owns. A signal that always ends aborted is
 * useless for the one idiom that matters here — `addEventListener("abort",
 * cleanup)` would roll back every completed call. So the sources are mirrored
 * only while the handler is in flight, and `release()` stops the mirroring.
 *
 * A context built outside a request (`embedded()`) has no sources at all and
 * gets a signal that never fires.
 */
const requestScope = (
  ...sources: (AbortSignal | undefined)[]
): { release: () => void; signal: AbortSignal } => {
  const controller = new AbortController();
  const detach = new AbortController();

  for (const source of sources) {
    if (source === undefined) {
      continue;
    }

    if (source.aborted) {
      controller.abort(source.reason);
      break;
    }

    source.addEventListener("abort", () => controller.abort(source.reason), {
      once: true,
      signal: detach.signal,
    });
  }

  return { release: () => detach.abort(), signal: controller.signal };
};

/** Sentinel returned when a request body exceeds the configured cap. */
const OVERSIZE = Symbol("oversize");

/**
 * Reads a Node request body with a hard cap, bailing out as soon as the limit
 * is crossed rather than after the fact. A declared `Content-Length` over the
 * cap short-circuits before any chunk is read.
 */
const readCappedNodeBody = async (
  req: http.IncomingMessage,
  maxBytes: number,
): Promise<Buffer | typeof OVERSIZE> => {
  const declared = Number(req.headers["content-length"] ?? 0);

  if (declared > maxBytes) {
    return OVERSIZE;
  }

  let size = 0;
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buf.byteLength;

    if (size > maxBytes) {
      return OVERSIZE;
    }

    chunks.push(buf);
  }

  return Buffer.concat(chunks);
};

/**
 * JSON Schema for a Standard Schema that has none of its own, for advertising:
 * Valibot's own converter for Valibot, zod-to-json-schema for Zod 3, and
 * xsschema for every other library.
 */
const convertToJsonSchema: JsonSchemaConverter = async (schema, io) => {
  const { vendor } = schema["~standard"];

  if (vendor === "valibot") {
    return valibotToJsonSchema(schema, io);
  }

  // Zod 4 is marked by `_zod`. It carries a JSON Schema of its own, and comes
  // here only from a release that predates that, which xsschema converts.
  if (vendor === "zod" && !("_zod" in schema)) {
    return zod3ToJsonSchema(schema, io);
  }

  return toJsonSchema(schema);
};

/**
 * JSON Schema for a Zod 3 schema, for advertising: the side of it `io` names.
 *
 * xsschema converts one with zod-to-json-schema's defaults, which describe a
 * pipe by both of its sides at once, as an `allOf` — a string piped to a number
 * was advertised as both, which no value is — and a transform by what it
 * accepts, on either side. Here a pipe is described by the side asked for, and
 * a transform's output is left open, as Zod 4's is, since nothing says what it
 * is. Zod 3 still does the validating.
 */
const zod3ToJsonSchema = (
  schema: StandardSchemaV1,
  io: "input" | "output",
): JsonSchema =>
  zodToJsonSchema(schema as Parameters<typeof zodToJsonSchema>[0], {
    override: (def) => {
      const { effect, typeName } = def as {
        effect?: { type?: string };
        typeName?: string;
      };

      return io === "output" &&
        typeName === "ZodEffects" &&
        effect?.type === "transform"
        ? {}
        : ignoreOverride;
    },
    pipeStrategy: io,
  }) as JsonSchema;

/** Rejects non-Standard-Schema at registration, not on first call. */
const assertStandardSchema = (
  schema: unknown,
  toolName: string,
  field: "outputSchema" | "parameters",
) => {
  if (schema === undefined) {
    return;
  }

  const standard = (schema as { "~standard"?: { validate?: unknown } })?.[
    "~standard"
  ];

  if (typeof standard?.validate !== "function") {
    throw new UnexpectedStateError(
      `Tool '${toolName}' ${field} must implement Standard Schema. If you are using Zod, upgrade to version 3.24 or later.`,
      { toolName },
    );
  }
};

/**
 * A tool's structured content as its output schema parses it, which is what
 * `tools/list` describes: a schema is advertised by what it produces. Sent as
 * `execute` returned it, a value the schema transforms, pipes or fills a
 * default into reached the client in the shape it had before, and a client
 * that checks it against the advertised schema refused the result.
 *
 * Throws when the content does not pass, worded as the SDK words its own check
 * of a result, which this one replaces (see `alreadyParsed`).
 */
const parseStructuredContent = async (
  schema: StandardSchemaV1,
  value: unknown,
  toolName: string,
): Promise<unknown> => {
  const result = await schema["~standard"].validate(value);

  if (result.issues) {
    throw new Error(
      `Output validation error: Invalid structured content for tool ${toolName}: ${result.issues
        .map(formatIssue)
        .join(", ")}`,
    );
  }

  return result.value;
};

/** A schema issue as the SDK reports one: the path to it, then the message. */
const formatIssue = (issue: StandardSchemaV1.Issue): string =>
  issue.path?.length
    ? `${issue.path
        .map((segment) =>
          String(typeof segment === "object" ? segment.key : segment),
        )
        .join(".")}: ${issue.message}`
    : issue.message;

/**
 * An output schema as the SDK registers it: advertised as it is, and passing
 * whatever it is handed. ViteMCP has parsed the result with it already (see
 * `parseStructuredContent`), and the SDK's own check would parse the parsed
 * value a second time, against the side of the schema `execute` returns — a
 * string piped to a number then refused the number it had become.
 */
const alreadyParsed = (schema: StandardSchemaV1): StandardSchemaV1 => ({
  "~standard": {
    ...schema["~standard"],
    validate: (value: unknown) => ({ value }),
  },
});

/**
 * A completer as the SDK calls it: answered with the values alone, and what it
 * throws answered as `toProtocolError` says. The request's `context` is passed
 * on, so a completer can narrow to what the client already chose.
 */
const toSdkCompleter =
  (
    completer: (
      value: string,
      context?: CompletionContext,
    ) => Promise<Completion>,
  ) =>
  async (value: string, context?: CompletionContext): Promise<string[]> => {
    try {
      return (await completer(value, context)).values;
    } catch (error) {
      throw toProtocolError(error);
    }
  };

const promptArgsSchema = <T extends ViteMCPAuth>(prompt: Prompt<T>) => {
  const args = prompt.arguments;

  if (!args?.length) {
    return undefined;
  }

  const shape: Record<string, z.ZodType> = {};
  for (const arg of args) {
    const explicitCompleter =
      arg.complete ??
      (prompt.complete
        ? (value: string, context?: CompletionContext) =>
            prompt.complete!(arg.name, value, context)
        : undefined);

    // An enum completes itself unless the author said otherwise. The spec's
    // prompt argument carries only name/description/required, so `prompts/list`
    // has nowhere to put the permitted values and completion is the one channel
    // that can reach the client — without this the argument is validated
    // against a set the client is never shown.
    const enumValues = arg.enum;
    const completer =
      explicitCompleter ??
      (enumValues?.length
        ? async (value: string): Promise<Completion> => ({
            // An empty value is how an editor asks for the whole set before the
            // user has typed anything; filtering it would answer with nothing.
            values: value
              ? enumValues.filter((option) =>
                  option.toLowerCase().includes(value.toLowerCase()),
                )
              : [...enumValues],
          })
        : undefined);

    // The enum belongs on the schema too: that is what `prompts/get` checks the
    // incoming argument against.
    const valueSchema = enumValues?.length
      ? z.enum(enumValues as [string, ...string[]])
      : z.string();
    const described = arg.description
      ? valueSchema.describe(arg.description)
      : valueSchema;
    const base = completer
      ? completable(described, toSdkCompleter(completer) as never)
      : described;
    shape[arg.name] = (arg.required ? base : base.optional()) as z.ZodType;
  }

  return ownKeysOnly(z.object(shape));
};

/** The `StructuredResult` wrapper and nothing else — see `normalizeToolResult`. */
const isStructuredResult = (
  value: Record<string, unknown>,
): value is StructuredResult => {
  // Own properties only: an inherited `structuredContent` — a getter on a model
  // or ORM prototype, say — is not a nomination.
  if (
    !Object.hasOwn(value, "structuredContent") ||
    value.structuredContent === undefined
  ) {
    return false;
  }

  // The companions are copied into the result envelope as they stand, so a
  // wrongly typed one would put an unserializable value on the wire and fail
  // the call itself. Declining the wrapper leaves the whole object to be read
  // as a payload, which costs a tool error at worst.
  if (value.isError !== undefined && typeof value.isError !== "boolean") {
    return false;
  }

  if (
    value._meta !== undefined &&
    (typeof value._meta !== "object" ||
      value._meta === null ||
      Array.isArray(value._meta))
  ) {
    return false;
  }

  // A key with no value cannot be what makes this a payload rather than a
  // wrapper — it never reaches the wire either way, so `{ structuredContent,
  // trace: debug ? id : undefined }` is still a wrapper.
  return Object.keys(value).every(
    (key) =>
      key === "structuredContent" ||
      key === "isError" ||
      key === "_meta" ||
      value[key] === undefined,
  );
};

/**
 * Normalizes the several shapes `execute` may return into a CallToolResult.
 *
 * Most of these shapes are told apart by inspecting the returned value, which
 * is a guess: a structured payload is an arbitrary object and can carry the
 * same keys the shorthands are recognized by. An output schema narrows that
 * guess — a tool that declared one returns its structured payload directly —
 * and `structuredContent` settles what remains, which inspection cannot
 * resolve at all.
 *
 * `parse` is the tool's output schema, when it declared one (see
 * `parseStructuredContent`). A success's structured content goes out as the
 * schema parses it, and the text fallback is written for what it parsed to.
 * An error's goes out as it was, since only a success's is checked.
 */
const normalizeToolResult = async (
  result: unknown,
  parse?: (payload: unknown) => Promise<unknown>,
): Promise<unknown> => {
  if (result === undefined || result === null) {
    return { content: [] };
  }

  if (typeof result === "string") {
    return { content: [{ text: result, type: "text" }] };
  }

  if (typeof result === "object") {
    const value = result as Record<string, unknown>;

    // Already an input_required (MRTR) or a full content result — pass through,
    // with a full result's structured content parsed. Its content blocks are
    // the tool's own, and stay as written.
    //
    // A structured payload with its own array-valued `content` field looks just
    // like one, and inspecting the elements would only move the guess: an empty
    // array carries nothing to inspect. An output schema settles it, as it does
    // for the shorthand below. It makes `structuredContent` mandatory on a
    // success, so a result with neither that nor `isError` could only be
    // refused, and is the payload. Beside either, or with no output schema, the
    // array is content blocks, and such a payload returns `{ structuredContent }`
    // instead.
    const refusedAsResult =
      parse !== undefined &&
      !value.isError &&
      value.structuredContent === undefined;

    if (
      value.resultType === "input_required" ||
      (Array.isArray(value.content) && !refusedAsResult)
    ) {
      return parse &&
        value.resultType !== "input_required" &&
        !value.isError &&
        value.structuredContent !== undefined
        ? { ...value, structuredContent: await parse(value.structuredContent) }
        : value;
    }

    // Stated outright, so no guessing: the payload is whatever `execute`
    // nominated, and the fallback below is written for it as usual. Passing the
    // value through unread would nest it under a second `structuredContent`.
    //
    // Only the bare wrapper counts. Anything carrying keys of its own is a
    // payload that happens to have a `structuredContent` field, and unwrapping
    // it would both drop those keys and put them on the wire, where a field
    // `execute` meant for itself does not belong.
    if (isStructuredResult(value)) {
      const structuredContent =
        parse && !value.isError
          ? await parse(value.structuredContent)
          : value.structuredContent;

      return {
        content: [
          {
            // `undefined` is excluded already; this covers what else JSON
            // declines to represent, so a broken payload stays a tool error
            // rather than an unserializable content block.
            text: JSON.stringify(structuredContent) ?? "null",
            type: "text",
          },
        ],
        structuredContent,
        ...(value.isError === undefined ? {} : { isError: value.isError }),
        ...(value._meta === undefined ? {} : { _meta: value._meta }),
      };
    }

    // The single-content-block shorthand, off once an output schema is declared:
    // a structured payload discriminated on `type` is the ordinary way to write
    // a union, and reading one as a content block would drop the payload the
    // schema promised. Such a tool cannot be after the shorthand anyway — a
    // declared schema makes `structuredContent` mandatory.
    if (
      !parse &&
      (value.type === "text" ||
        value.type === "image" ||
        value.type === "audio" ||
        value.type === "resource" ||
        value.type === "resource_link")
    ) {
      return { content: [value] };
    }

    // Also carry serialized JSON as text, for clients that ignore
    // `structuredContent`.
    const structuredContent = parse ? await parse(value) : value;

    return {
      content: [{ text: JSON.stringify(structuredContent), type: "text" }],
      structuredContent,
    };
  }

  return { content: [{ text: String(result), type: "text" }] };
};

export { delay };

// Convenience re-exports so the common auth surface is reachable from the
// package root; `@vitemcp/server/auth` remains the full module.
export {
  AuthProvider,
  AzureProvider,
  getAuthSession,
  GitHubProvider,
  GoogleProvider,
  OAuthProvider,
  requireAll,
  requireAny,
  requireAuth,
  requireRole,
  requireScopes,
} from "./auth/index.js";

export type {
  AuthProviderConfig,
  AzureProviderConfig,
  AzureSession,
  GenericOAuthProviderConfig,
  GitHubSession,
  GoogleSession,
  OAuthSession,
} from "./auth/index.js";

// `ServerOptions.oauth.proxy` is typed as this, so it must be nameable here.
export { OAuthProxy, OAuthProxyError } from "./auth/OAuthProxy.js";

export { DiscoveryDocumentCache } from "./DiscoveryDocumentCache.js";

export {
  jsonSchemaAdapter,
  type JsonSchemaObject,
  type JsonSchemaStandardSchema,
} from "./jsonSchemaAdapter.js";

// Re-exported because they appear in this package's public signatures and
// `@modelcontextprotocol/server` is only a transitive dependency for consumers.
export type {
  CacheScope,
  Icon,
  InputRequest,
  InputRequiredResult,
  ToolAnnotations,
} from "@modelcontextprotocol/server";
