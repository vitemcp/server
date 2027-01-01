import type {
  AudioContent,
  ContentResult,
  Context,
  ImageContent,
  StructuredResult,
  ViteMCPAuth,
} from "../ViteMCP.js";
import type { ToolBinding } from "./schemas.js";
import type { ContextualHeaders, HttpRoute, OpenApiServer } from "./types.js";

import { UserError } from "../ViteMCP.js";
import { losesIntegerDigits } from "./losesIntegerDigits.js";
import {
  appendDeepObject,
  appendFormValue,
  appendQueryParameter,
  type QueryPair,
  queryPair,
  serializeCookieParameter,
  serializePathParameter,
  serializeSimpleParameter,
  toHeaderJson,
  toQueryString,
} from "./parameters.js";

export type ExecuteRequestOptions<T extends ViteMCPAuth> = {
  args: Record<string, unknown>;
  baseUrl: string;
  binding: ToolBinding;
  context: Context<T>;
  fetchImpl: typeof globalThis.fetch;
  headers?: ContextualHeaders<T>;
  maxResponseCharacters: number;
  query?: ContextualHeaders<T>;
  route: HttpRoute;
};

export type ExecuteRequestResult =
  | AudioContent
  | ContentResult
  | ImageContent
  | string
  | StructuredResult<Record<string, unknown>>;

/** Bodies over this are never treated as inline media, whatever the type. */
const MAX_INLINE_MEDIA_BYTES = 8 * 1024 * 1024;

export const executeRequest = async <T extends ViteMCPAuth>(
  options: ExecuteRequestOptions<T>,
): Promise<ExecuteRequestResult> => {
  const { args, binding, context, route } = options;

  const pathValues = new Map<string, string>();
  const query: QueryPair[] = [];
  const cookies: string[] = [];
  // `Headers` rather than an object, so that a header the operation names
  // `Content-Type` and one this function sets as `content-type` are recognised
  // as the same header instead of being sent twice.
  const headers = new Headers();
  // No prototype, so a body property called `__proto__` is set like any other.
  // On an ordinary object the assignment set no property, and the value never
  // reached the body.
  const bodyValues: Record<string, unknown> = Object.create(null);

  for (const [key, value] of Object.entries(args)) {
    const binder = binding.parameters[key];

    if (!binder || value === undefined) {
      continue;
    }

    if (binder.kind === "body") {
      bodyValues[binder.name] = value;
      continue;
    }

    // RFC 6570, which OpenAPI's styles are modelled on, treats `null` as
    // undefined, and leaves an undefined value out. A nullable parameter
    // accepts `null`, and a model fills optional arguments with it, so a
    // header or cookie given one was sent holding the text `null`. The path
    // keeps its value, since the URL cannot be built without one.
    if (value === null && binder.parameter.in !== "path") {
      continue;
    }

    // A parameter given as JSON content is one JSON text wherever it goes,
    // which `style` and `explode` do not apply to.
    const [parameter, given] = binder.json
      ? [
          { in: binder.parameter.in, name: binder.parameter.name },
          binder.parameter.in === "header"
            ? toHeaderJson(value)
            : JSON.stringify(value),
        ]
      : [binder.parameter, value];

    switch (parameter.in) {
      case "cookie":
        cookies.push(...serializeCookieParameter(parameter, given));
        break;
      case "header":
        setHeader(
          headers,
          parameter.name,
          serializeSimpleParameter(parameter, given),
        );
        break;
      case "path":
        pathValues.set(
          parameter.name,
          serializePathParameter(parameter, given),
        );
        break;
      case "query":
        appendQueryParameter(query, parameter, given);
        break;
    }
  }

  const configuredQuery = await resolve(options.query, context);
  const configured = new Set(Object.keys(configuredQuery));

  if (cookies.length > 0) {
    setHeader(headers, "cookie", cookies.join("; "));
  }

  const body = buildBody(binding, bodyValues, headers);

  // Applied last on purpose. These are the credentials the server was
  // configured with, and an operation that happens to declare a header or
  // query parameter of the same name must not let a model-supplied argument
  // replace them.
  for (const [name, value] of Object.entries(
    await resolve(options.headers, context),
  )) {
    setHeader(headers, name, value);
  }

  const url = requestUrl(
    options.baseUrl,
    buildPath(route, pathValues),
    toQueryString([
      ...query.filter(([name]) => !configured.has(name)),
      ...Object.entries(configuredQuery).map(([name, value]) =>
        queryPair(name, value),
      ),
    ]),
    configured,
  );

  const response = await options.fetchImpl(url, {
    body,
    headers,
    method: route.method.toUpperCase(),
    // Forwarded so an abandoned tool call stops the upstream request too,
    // rather than leaving it running behind a settled promise.
    signal: context.signal,
  });

  return await readResponse(response, options);
};

/**
 * Resolves the address to send to: an explicit override, else the nearest
 * `servers` entry, with a relative URL joined against wherever the document
 * itself was loaded from.
 *
 * That last part is what makes documents like Swagger's own Petstore work —
 * its `servers` is `[{ url: "/api/v3" }]`, which a validator accepts and an
 * HTTP client cannot use.
 */
export const resolveBaseUrl = (
  servers: OpenApiServer[] | undefined,
  origin: string | undefined,
  override: string | undefined,
): string => {
  if (override) {
    return trimSlash(override);
  }

  const server = servers?.[0];

  if (!server?.url) {
    // OpenAPI's default for an omitted or empty `servers` is one server at
    // `/`, which resolves against wherever the document was loaded from.
    // Refused, a document published by its own API without a `servers` entry
    // needed `baseUrl`, though it says where its calls go.
    if (origin) {
      return trimSlash(new URL("/", origin).toString());
    }

    throw new Error(
      "The OpenAPI document declares no `servers`, and was not loaded from an http(s) URL, so there is no address to call. Pass `baseUrl` to fromOpenAPI().",
    );
  }

  const variables = server.variables ?? {};

  // Each placeholder in the URL as written is replaced once, and a default is
  // literal text. Replaced a variable at a time, a default holding `{id}` had
  // it filled in by `id`'s own default, or kept it, depending on which of the
  // two the document declared first. Replaced by a function rather than a
  // string, which `replace` reads for patterns: a default of `$$` arrived as
  // `$`, and `$&` put the placeholder back. A placeholder no variable declares
  // is left as it is.
  const url = server.url.replace(
    /\{([^{}]+)\}/g,
    (placeholder, name: string) =>
      Object.hasOwn(variables, name) ? variables[name].default : placeholder,
  );

  try {
    return trimSlash(new URL(url).toString());
  } catch {
    if (!origin) {
      throw new Error(
        `The OpenAPI document's server URL ("${url}") is relative, and the document was not loaded from an http(s) URL, so there is nothing to resolve it against. Pass \`baseUrl\` to fromOpenAPI().`,
      );
    }

    return trimSlash(new URL(url, origin).toString());
  }
};

const buildBody = (
  binding: ToolBinding,
  values: Record<string, unknown>,
  headers: Headers,
): string | undefined => {
  const encoding = binding.bodyEncoding;

  // A JSON body the operation requires is sent as `{}` when no argument went
  // into it, and a form as an empty one: every property in it may be
  // optional, but the body itself is not, and a server that requires one
  // refuses a request that has none — or no media type to read it by.
  const sendEmpty =
    (encoding?.kind === "json" || encoding?.kind === "form") &&
    binding.bodyRequired;

  if (!encoding || (Object.keys(values).length === 0 && !sendEmpty)) {
    return undefined;
  }

  const payload = binding.wholeBodyKey ? values[binding.wholeBodyKey] : values;

  if (payload === undefined) {
    return undefined;
  }

  if (!headers.has("content-type")) {
    headers.set("content-type", encoding.contentType);
  }

  if (encoding.kind === "text") {
    return typeof payload === "string" ? payload : JSON.stringify(payload);
  }

  if (encoding.kind === "form") {
    if (!isRecord(payload)) {
      return typeof payload === "string" ? payload : JSON.stringify(payload);
    }

    const form: QueryPair[] = [];
    const deepObject = encoding.deepObject ?? [];
    const delimited = encoding.delimited ?? {};
    const exploded = encoding.exploded ?? [];
    const json = encoding.json ?? [];

    for (const [name, value] of Object.entries(payload)) {
      // A field the body's `encoding` gives a style is serialized as a query
      // parameter of that style would be, as OpenAPI has it.
      const style = Object.hasOwn(delimited, name)
        ? delimited[name]
        : undefined;

      if (style !== undefined) {
        appendQueryParameter(
          form,
          { explode: false, in: "query", name, style },
          value,
        );
      } else if (json.includes(name)) {
        // A field its `encoding` gives a JSON `contentType` is JSON text, and
        // an array one per item, as OpenAPI encodes an array field. A string is
        // sent as given, since it already is the text, and a `null` field or
        // item is left out, as everywhere in a form; one inside an object is
        // part of its JSON.
        for (const item of Array.isArray(value) ? value : [value]) {
          if (item !== null) {
            form.push(
              queryPair(
                name,
                typeof item === "string" ? item : JSON.stringify(item),
              ),
            );
          }
        }
      } else if (deepObject.includes(name)) {
        appendDeepObject(form, name, value);
      } else if (exploded.includes(name) && isRecord(value)) {
        // An object is then a field per property, each value serialized as a
        // field's is: a `null` left out, an array repeated, an object
        // bracketed under the property's name.
        for (const [key, entry] of Object.entries(value)) {
          appendFormValue(form, key, entry);
        }
      } else {
        appendFormValue(form, name, value);
      }
    }

    // A form writes a space as `+`, as `URLSearchParams` does. Every `%20`
    // came from one, since a `%` of the text itself is `%25`.
    return toQueryString(form).replaceAll("%20", "+");
  }

  return JSON.stringify(payload);
};

/**
 * Substitutes path parameters. The leading slash is left to `requestUrl`,
 * which puts one between the server URL and the path whether or not the
 * document wrote it.
 *
 * A placeholder nothing fills is refused rather than sent: the request would
 * go to a literal `%7Bid%7D` and could still come back 2xx. That happens when
 * the document names a placeholder it declares no path parameter for, which
 * leaves the tool no argument to fill it with.
 *
 * So is a value that leaves a whole segment `.` or `..`. A URL resolves those
 * as steps through the path instead of sending them: `/users/{id}/profile`
 * with `id: ".."` would request `/profile`, and a `..` at the front would climb
 * out of the `/api/v3` prefix too. Encoding cannot prevent it, since
 * `encodeURIComponent` leaves dots alone and a URL reads `%2e` as a dot
 * anyway. A dot segment the document writes into the path itself is left
 * alone.
 */
const buildPath = (route: HttpRoute, values: Map<string, string>): string => {
  const unfilled = [...route.path.matchAll(/\{([^{}]*)\}/g)]
    .filter(([, name]) => !values.has(name))
    .map(([placeholder]) => placeholder);

  if (unfilled.length > 0) {
    throw new UserError(
      `${route.method.toUpperCase()} ${route.path} cannot be called: the OpenAPI document declares no path parameter for ${unfilled.join(", ")}.`,
    );
  }

  let path = route.path;

  // By a function, as in `resolveBaseUrl`: a matrix-style value carries the
  // parameter's name unencoded, and a name holding `$$` arrived as `$`.
  for (const [name, value] of values) {
    path = path.replaceAll(`{${name}}`, () => value);
  }

  // Position by position, and up to a query or fragment the document writes
  // into the path, as Box's `/files/{file_id}#get_shared_link` does. Taken
  // whole, `..#get_shared_link` was no dot segment, though the URL resolved
  // the `..` as one, and a dot segment the document writes let a value make
  // one in any other segment too (fastmcp#838).
  const written = pathSegments(route.path);
  const introduced = pathSegments(path).find(
    (segment, index) => isDotSegment(segment) && segment !== written[index],
  );

  if (introduced !== undefined) {
    throw new UserError(
      `${route.method.toUpperCase()} ${route.path} cannot be called with a path segment of "${introduced}": a URL resolves it as a step through the path, so the request would reach a different endpoint.`,
    );
  }

  return path.replace(/^\//, "");
};

/** The decoded name of one `name=value` pair of a query string. */
const parameterName = (pair: string): string =>
  new URLSearchParams(pair).keys().next().value ?? "";

/**
 * The address of a call: the operation's path appended to the server URL's,
 * and its query after the server URL's own and the path's.
 *
 * Resolved against the server URL with a `/` added to its end, a query or
 * fragment there took the `/`, so the path replaced the last segment of the
 * server's, and the query was dropped: `…/subscriptions/abc?api-version=1`
 * and `resourceGroups/prod` made `…/subscriptions/resourceGroups/prod`.
 * OpenAPI has the path "appended (no relative URL resolution)", and resolved,
 * a first segment holding a colon, as `documents:analyzeEntities` does, was
 * read as a scheme, which made the path a URL of its own.
 *
 * Appended as text and then parsed, a `#` the document writes into a path
 * starts a fragment, as Box's `/files/{file_id}#get_shared_link` means it to.
 * No fragment is sent. The queries of the server URL and the path are sent as
 * written, less a parameter the configured `query` replaces, whose name
 * `replaced` holds.
 */
const requestUrl = (
  baseUrl: string,
  path: string,
  query: string,
  replaced: ReadonlySet<string>,
): URL => {
  const kept = (search: string) =>
    search
      .slice(1)
      .split("&")
      .filter((pair) => pair !== "" && !replaced.has(parameterName(pair)));
  const server = new URL(baseUrl);
  const own = kept(server.search);

  server.search = "";
  server.hash = "";

  const url = new URL(`${trimSlash(server.href)}/${path}`);

  // A path may hold a query of its own, as an API with one endpoint for every
  // action has, in `/?Action=DescribeUsers`. It was replaced by the call's,
  // and every call reached the API with no action (fastmcp#781).
  url.search = [...own, ...kept(url.search), query].filter(Boolean).join("&");
  url.hash = "";

  return url;
};

const resolve = async <T extends ViteMCPAuth>(
  source: ContextualHeaders<T> | undefined,
  context: Context<T>,
): Promise<Record<string, string>> => {
  if (!source) {
    return {};
  }

  return typeof source === "function" ? await source(context) : source;
};

/**
 * Reads a body as text, in the charset its `content-type` names.
 *
 * `Response.text()` decodes UTF-8 whatever the header says, so an API that
 * answered in ISO-8859-1 or windows-1252 had each character past ASCII arrive
 * as U+FFFD: `café` as `caf�`. JSON stays UTF-8, as `Response.json()` reads it:
 * RFC 8259 requires UTF-8 and defines no charset for JSON, so a charset on it
 * is a label to distrust, not a fact about the bytes. A charset `TextDecoder`
 * does not know is read as UTF-8, as before.
 */
const readText = async (response: Response, json: boolean): Promise<string> => {
  const charset = json
    ? undefined
    : /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(
        response.headers.get("content-type") ?? "",
      )?.[1];
  let decoder: InstanceType<typeof TextDecoder>;

  try {
    decoder = new TextDecoder(charset);
  } catch {
    return response.text();
  }

  return decoder.decode(await response.arrayBuffer());
};

const readResponse = async <T extends ViteMCPAuth>(
  response: Response,
  options: ExecuteRequestOptions<T>,
): Promise<ExecuteRequestResult> => {
  const { binding, maxResponseCharacters, route } = options;
  const contentType = response.headers.get("content-type") ?? "";
  // Without its parameters, so `text/plain; profile=json` is not taken for
  // JSON, and lowercased, since media types are case-insensitive: an API that
  // answers `Application/JSON` has still answered JSON.
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  const json = /\bjson\b/.test(mediaType);
  const label = `${route.method.toUpperCase()} ${route.path}`;

  if (!response.ok) {
    throw new UserError(
      `${label} failed with ${response.status} ${response.statusText}: ${truncate(
        await readText(response, json),
        2000,
      )}`,
    );
  }

  if (/^(?:audio|image)\//.test(mediaType) && !binding.outputSchema) {
    const bytes = new Uint8Array(await response.arrayBuffer());

    if (bytes.byteLength <= MAX_INLINE_MEDIA_BYTES) {
      return mediaType.startsWith("image/")
        ? { data: toBase64(bytes), mimeType: mediaType, type: "image" }
        : { data: toBase64(bytes), mimeType: mediaType, type: "audio" };
    }

    throw new UserError(
      `${label} returned ${bytes.byteLength} bytes of ${contentType}, too large to return inline.`,
    );
  }

  const text = await readText(response, json);
  const parsed = json
    ? tryParse(text.length <= maxResponseCharacters ? text : undefined)
    : undefined;
  // Parsing rounds an integer beyond 2^53, as most 64-bit IDs are, so text
  // written back from the parsed value would name another record, or none.
  // Such a response's text is the body as the API wrote it.
  const verbatim = parsed !== undefined && losesIntegerDigits(text);

  // A JSON object goes back as structured content, which ViteMCP mirrors as
  // JSON text for clients that ignore it — so nothing is lost, and clients
  // that read it get a value instead of a string to re-parse.
  if (isRecord(parsed)) {
    return verbatim
      ? { content: [{ text, type: "text" }], structuredContent: parsed }
      : { structuredContent: parsed };
  }

  if (binding.outputSchema) {
    throw new UserError(
      `${label} declares a JSON object response but returned ${
        contentType || "an untyped body"
      }. Set \`outputSchema: false\` if this document's response schemas do not match the API.`,
    );
  }

  if (text === "") {
    return `${response.status} ${response.statusText}`.trim();
  }

  return parsed === undefined || verbatim
    ? truncate(text, maxResponseCharacters)
    : truncate(JSON.stringify(parsed, null, 2), maxResponseCharacters);
};

/** `.` or `..`, or a `%2e` spelling of either, which a URL reads the same. */
const isDotSegment = (segment: string): boolean =>
  /^(?:\.|%2e){1,2}$/i.test(segment);

/**
 * The segments of a path, up to the query or fragment it holds. A value's own
 * `?` and `#` are percent-encoded, so only the document's start one.
 */
const pathSegments = (path: string): string[] =>
  path.split(/[?#]/, 1)[0].split("/");

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * `Headers` rejects a value containing a newline, which is the whole reason a
 * header parameter cannot be used to smuggle extra headers. Rethrown as a
 * `UserError` so a model that supplied one gets told what to fix instead of
 * the call failing as an internal error.
 */
const setHeader = (headers: Headers, name: string, value: string): void => {
  try {
    headers.set(name, value);
  } catch {
    throw new UserError(
      `"${name}" is not a valid header name, or the value given for it is not a valid header value.`,
    );
  }
};

const toBase64 = (bytes: Uint8Array): string => {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }

  let binary = "";

  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary);
};

/**
 * Trims the slashes that end a URL's path. Its query and fragment are left as
 * they are: trimmed from the end of the whole URL, a query of `?next=/` lost
 * its `/`.
 */
const trimSlash = (value: string): string => {
  const end = value.search(/[?#]/);

  return end === -1
    ? value.replace(/\/+$/, "")
    : value.slice(0, end).replace(/\/+$/, "") + value.slice(end);
};

const truncate = (text: string, limit: number): string =>
  text.length <= limit
    ? text
    : `${text.slice(0, limit)}\n\n[truncated after ${limit} characters]`;

const tryParse = (text: string | undefined): unknown => {
  if (text === undefined) {
    return undefined;
  }

  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
