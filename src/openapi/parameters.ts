import type { OpenApiParameter } from "./types.js";

/**
 * Serializes parameters the way the OpenAPI `style`/`explode` pair says to.
 *
 * Worth doing properly rather than stringifying: a `tags` array sent as
 * `?tags=a&tags=b` to an operation declaring `style: form, explode: false`
 * reaches a server that reads a single comma-joined value, and silently sees
 * only `a`. The default of `form` + `explode: true` is the common case, but it
 * is a default, not the rule.
 */
export const appendQueryParameter = (
  query: URLSearchParams,
  parameter: OpenApiParameter,
  given: unknown,
): void => {
  const style = parameter.style ?? "form";
  const explode = parameter.explode ?? style === "form";
  const name = parameter.name;

  if (given === null || given === undefined) {
    return;
  }

  const value = withoutNullMembers(given);

  if (style === "deepObject") {
    if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
          query.append(`${name}[${key}]`, stringify(entry));
        }
      }
    }

    return;
  }

  if (explode) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        query.append(name, stringify(entry));
      }

      return;
    }

    if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        if (entry !== undefined) {
          query.append(key, stringify(entry));
        }
      }

      return;
    }

    query.append(name, stringify(value));
    return;
  }

  const separator = DELIMITERS[style] ?? ",";

  // An empty array or object is left out, as it is when exploded. RFC 6570,
  // which OpenAPI's styles are modelled on, treats it as undefined; sent as
  // `tags=`, it would reach the API as a filter for the empty string.
  if (Array.isArray(value)) {
    if (value.length > 0) {
      query.append(name, value.map(stringify).join(separator));
    }

    return;
  }

  if (isRecord(value)) {
    const entries = Object.entries(value).flatMap(([key, entry]) =>
      entry === undefined ? [] : [key, stringify(entry)],
    );

    if (entries.length > 0) {
      query.append(name, entries.join(separator));
    }

    return;
  }

  query.append(name, stringify(value));
};

/**
 * Renders the collected query parameters.
 *
 * `URLSearchParams` writes a space as `+`, which is the form-encoding rule
 * rather than the URL one; OpenAPI's `spaceDelimited` style means a literal
 * space. A `+` that was itself part of a value is already `%2B` by this point,
 * so every remaining one came from a space and can be rewritten safely.
 */
export const toQueryString = (query: URLSearchParams): string =>
  query.toString().replaceAll("+", "%20");

/**
 * A cookie parameter as the `name=value` pairs it is sent as. A cookie is in
 * `form` style unless the document says otherwise, and `form`'s `explode`
 * defaults to true, as does that of OpenAPI 3.2's `cookie` style: an array is
 * a cookie per item, each under the parameter's name — `color=blue;
 * color=black` — and an object a cookie per property, under the property's —
 * `R=100; G=200`. Unexploded, either is one cookie, its items joined by
 * commas: `color=blue,black`, `color=R,100,G,200`.
 *
 * Serialized as a header is, with commas whatever `explode` said, an array or
 * object went as one cookie, the commas between its items escaped along with
 * any inside them, so a server could not tell where one item ended; and an
 * empty one went as `color=`, which is left out now, as it is from the query.
 * Each item is escaped on its own, so a comma inside one stays apart from
 * those between them.
 */
export const serializeCookieParameter = (
  parameter: OpenApiParameter,
  given: unknown,
): string[] => {
  const style = parameter.style ?? "form";
  const explode = parameter.explode ?? (style === "form" || style === "cookie");
  const name = parameter.name;
  const value = withoutNullMembers(given);

  if (Array.isArray(value)) {
    const items = value.map((entry) => encodeCookieValue(stringify(entry)));

    if (items.length === 0) {
      return [];
    }

    return explode
      ? items.map((item) => `${name}=${item}`)
      : [`${name}=${items.join(",")}`];
  }

  if (isRecord(value)) {
    const entries = Object.entries(value).flatMap(([key, entry]) =>
      entry === undefined
        ? []
        : [[encodeCookieValue(key), encodeCookieValue(stringify(entry))]],
    );

    if (entries.length === 0) {
      return [];
    }

    // A key that names a cookie of its own cannot hold `=`, which would end
    // the name early.
    return explode
      ? entries.map(([key, entry]) => `${key.replaceAll("=", "%3D")}=${entry}`)
      : [`${name}=${entries.flat().join(",")}`];
  }

  return [`${name}=${encodeCookieValue(stringify(value))}`];
};

/**
 * Serializes a path parameter, percent-encoding the values but not the
 * delimiters that separate them — the delimiters are part of the path's
 * structure, and encoding them would hide it from the server.
 */
export const serializePathParameter = (
  parameter: OpenApiParameter,
  value: unknown,
): string => {
  const style = parameter.style ?? "simple";
  const explode = parameter.explode ?? false;
  const body = serializeSimple(value, explode, parameter.name, style);

  if (style === "label") {
    return `.${body}`;
  }

  if (style === "matrix") {
    // An exploded matrix parameter already repeats `;name=` per entry.
    return explode && (Array.isArray(value) || isRecord(value))
      ? body
      : `;${parameter.name}=${body}`;
  }

  return body;
};

/**
 * Serializes a header or cookie parameter. Both default to a comma-joined
 * `simple` form; neither is percent-encoded, since header values are not a URL.
 */
export const serializeSimpleParameter = (
  parameter: OpenApiParameter,
  given: unknown,
): string => {
  const explode = parameter.explode ?? false;
  const value = withoutNullMembers(given);

  if (Array.isArray(value)) {
    return value.map(stringify).join(",");
  }

  if (isRecord(value)) {
    return Object.entries(value)
      .flatMap(([key, entry]) =>
        entry === undefined
          ? []
          : [
              explode
                ? `${key}=${stringify(entry)}`
                : `${key},${stringify(entry)}`,
            ],
      )
      .join(",");
  }

  return stringify(value);
};

const DELIMITERS: Record<string, string> = {
  form: ",",
  pipeDelimited: "|",
  simple: ",",
  spaceDelimited: " ",
};

/**
 * Escapes the characters RFC 6265 forbids in a cookie value, so an argument
 * containing `;` sets one cookie with a peculiar value rather than two
 * cookies. Everything else is left alone — `=` in particular, since base64
 * cookie values end in it.
 */
const encodeCookieValue = (value: string): string =>
  // eslint-disable-next-line no-control-regex
  value.replace(/[\u0000-\u001F\u007F ",;\\]/g, (character) =>
    encodeURIComponent(character),
  );

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * An array or object without its `null` members. RFC 6570 leaves an undefined
 * member out of an expansion, and treats `null` as undefined, as
 * `executeRequest` does for a `null` parameter. A model fills an optional bound
 * with `null` — `{ gte: 1, lte: null }` — and each such member was sent as the
 * text `null`, a filter on that word.
 *
 * Only the members the style itself serializes: a value nested inside one is
 * sent as JSON, where `null` means what it says.
 */
const withoutNullMembers = (value: unknown): unknown => {
  if (Array.isArray(value)) {
    return value.filter((entry) => entry !== null);
  }

  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).filter(([, entry]) => entry !== null),
    );
  }

  return value;
};

const serializeSimple = (
  value: unknown,
  explode: boolean,
  name: string,
  style: string,
): string => {
  const encode = (entry: unknown): string =>
    encodeURIComponent(stringify(entry));

  if (Array.isArray(value)) {
    if (style === "matrix" && explode) {
      return value.map((entry) => `;${name}=${encode(entry)}`).join("");
    }

    if (style === "label" && explode) {
      return value.map(encode).join(".");
    }

    return value.map(encode).join(",");
  }

  if (isRecord(value)) {
    const entries = Object.entries(value).filter(
      ([, entry]) => entry !== undefined,
    );

    // Keys are encoded as well as values: they are the caller's too, and left
    // as written, a key holding `/` added a path segment.
    if (style === "matrix" && explode) {
      return entries
        .map(([key, entry]) => `;${encodeURIComponent(key)}=${encode(entry)}`)
        .join("");
    }

    if (explode) {
      return entries
        .map(([key, entry]) => `${encodeURIComponent(key)}=${encode(entry)}`)
        .join(style === "label" ? "." : ",");
    }

    return entries
      .flatMap(([key, entry]) => [encodeURIComponent(key), encode(entry)])
      .join(",");
  }

  return encode(value);
};

/**
 * `JSON.stringify` for anything that is not already a primitive, so a nested
 * object reaching a scalar slot arrives as something a server can parse rather
 * than as `[object Object]`.
 */
const stringify = (value: unknown): string =>
  typeof value === "object" && value !== null
    ? JSON.stringify(value)
    : String(value);
