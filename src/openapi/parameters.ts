import type { OpenApiParameter } from "./types.js";

/**
 * A query parameter: its name, and its value already encoded.
 *
 * Encoded as each is added rather than all at once as the query is written,
 * because an unexploded array or object joins its items with a comma that
 * has to stay one. Written by `URLSearchParams`, that comma was encoded along
 * with any inside an item, so `["x,y", "z"]` went as `x%2Cy%2Cz`, which no
 * server can split back into `x,y` and `z`.
 */
export type QueryPair = readonly [name: string, value: string];

/**
 * Appends one form field, bracketing anything nested.
 *
 * OpenAPI's `style`/`explode` pair only describes flat values, so a nested
 * object has no encoding the specification defines. Sending it as one JSON
 * string is the reading a server never expects: it wants fields. The bracket
 * convention — `metadata[order]=42`, as popularised by Stripe — is what the
 * APIs accepting nested form bodies actually parse, so it is what a nested
 * value serializes to here. A field whose `encoding` gives it a JSON
 * `contentType` is the exception, its document saying so: `buildBody` sends it
 * as JSON text.
 *
 * A member of an exploded `form` query object is a field of its own too, and
 * is sent the same way, as OpenAPI serializes a form field as a query
 * parameter of its style. Sent as JSON, `range: { gte: 2 }` went as
 * `range={"gte":2}`, which a server reads as one string, while a form body
 * sent the same object as `range[gte]=2`.
 */
export const appendFormValue = (
  form: QueryPair[],
  name: string,
  value: unknown,
): void => {
  // RFC 6570 treats `null` as undefined, and OpenAPI gives a form field the
  // query's serialization rules, so a null field, entry or member is left out
  // as it is in a query. A model fills optional arguments with `null`, and
  // each was sent as the text `null`, which a server reads as that word.
  if (value === undefined || value === null) {
    return;
  }

  if (Array.isArray(value)) {
    // Its null entries go before indexing, so the entries after one keep
    // consecutive indices rather than leaving a hole in the array the server
    // rebuilds.
    const entries = value.filter((entry) => entry !== null);
    // A flat array keeps OpenAPI's `explode: true` default and repeats the
    // key. Indices appear only once an entry is itself nested, where repeating
    // the key would run every entry's fields together into one.
    const nested = entries.some(
      (entry) => typeof entry === "object" && entry !== null,
    );

    for (const [index, entry] of entries.entries()) {
      appendFormValue(form, nested ? `${name}[${index}]` : name, entry);
    }

    return;
  }

  if (isRecord(value)) {
    for (const [key, entry] of Object.entries(value)) {
      appendFormValue(form, `${name}[${key}]`, entry);
    }

    return;
  }

  form.push(queryPair(name, String(value)));
};

/**
 * Appends a `deepObject` value: a query parameter of that style, or a form
 * field its `encoding` gives it. An object's members are bracketed under its
 * name, as a form field's are (see `appendFormValue`).
 *
 * OpenAPI defines the style for objects only. An array of scalars has no
 * member names to bracket, so each item goes under the name with empty
 * brackets, `expand[]=customer&expand[]=invoice`, as the APIs that declare the
 * style for one read it; Stripe declares its `expand` lists so. Repeated as a
 * form field's array is, `expand=customer&expand=invoice`, it reached a server
 * that tells a list by its brackets, as Rack and PHP do, as its last item
 * alone (fastmcp#752). An array holding objects keeps its indices,
 * `items[0][id]=1`, and one nested in an object is sent as a form field's is.
 */
export const appendDeepObject = (
  form: QueryPair[],
  name: string,
  value: unknown,
): void => {
  const flat =
    Array.isArray(value) &&
    value.every((entry) => typeof entry !== "object" || entry === null);

  appendFormValue(form, flat ? `${name}[]` : name, value);
};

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
  query: QueryPair[],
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

  // Sent as a form field is, which brackets an object's members under its
  // name as OpenAPI has `deepObject` do, and brackets every level below them
  // too: `filter[range][gte]=2`. As JSON, `filter[range]={"gte":2}`, a nested
  // value reached a server as one string. Anything but an object was left out
  // of the request without a word. An array goes as `appendDeepObject` says.
  if (style === "deepObject") {
    appendDeepObject(query, name, value);
    return;
  }

  if (explode) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        query.push(queryPair(name, stringify(entry)));
      }

      return;
    }

    if (isRecord(value)) {
      for (const [key, entry] of Object.entries(value)) {
        appendFormValue(query, key, entry);
      }

      return;
    }

    query.push(queryPair(name, stringify(value)));
    return;
  }

  // Each item, key and value is encoded on its own and the commas between
  // them are not, so a comma inside one is not read as another separator:
  // `x%2Cy,z`. A space or a pipe between them is encoded as one inside an
  // item is, as it always was.
  const delimiter = DELIMITERS[style] ?? ",";
  const separator =
    delimiter === "," ? delimiter : encodeQueryComponent(delimiter);
  const items = Array.isArray(value)
    ? value.map(stringify)
    : isRecord(value)
      ? Object.entries(value).flatMap(([key, entry]) =>
          entry === undefined ? [] : [key, stringify(entry)],
        )
      : undefined;

  if (items === undefined) {
    query.push(queryPair(name, stringify(value)));
    return;
  }

  // An empty array or object is left out, as it is when exploded. RFC 6570,
  // which OpenAPI's styles are modelled on, treats it as undefined; sent as
  // `tags=`, it would reach the API as a filter for the empty string.
  if (items.length > 0) {
    query.push([name, items.map(encodeQueryComponent).join(separator)]);
  }
};

/** A query parameter whose value is one item, encoded whole. */
export const queryPair = (name: string, value: string): QueryPair => [
  name,
  encodeQueryComponent(value),
];

/** Renders the collected query parameters. */
export const toQueryString = (query: readonly QueryPair[]): string =>
  query
    .map(([name, value]) => `${encodeQueryComponent(name)}=${value}`)
    .join("&");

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
 * Serializes a header parameter in the comma-joined `simple` style headers
 * take. It is not percent-encoded, since a header value is not a URL. An
 * object in it is JSON text, written as `toHeaderJson` writes it.
 */
export const serializeSimpleParameter = (
  parameter: OpenApiParameter,
  given: unknown,
): string => {
  const explode = parameter.explode ?? false;
  const value = withoutNullMembers(given);
  const text = (item: unknown): string =>
    typeof item === "object" && item !== null
      ? toHeaderJson(item)
      : String(item);

  if (Array.isArray(value)) {
    return value.map(text).join(",");
  }

  if (isRecord(value)) {
    return Object.entries(value)
      .flatMap(([key, entry]) =>
        entry === undefined
          ? []
          : [explode ? `${key}=${text(entry)}` : `${key},${text(entry)}`],
      )
      .join(",");
  }

  return text(value);
};

/**
 * JSON text a header can carry. A header is bytes, one to a character, so
 * `Headers` refused a character past U+00FF, as `東京` is, and sent one past
 * U+007F, as `é` is, as a byte no JSON reader takes for it. JSON can write
 * any character as `\uXXXX`, and one beyond U+FFFF as a pair of them, which
 * a JSON reader reads back as the character it was (fastmcp#793).
 */
export const toHeaderJson = (value: unknown): string =>
  JSON.stringify(value).replace(
    /[^\x20-\x7E]/g,
    (unit) => `\\u${unit.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

const DELIMITERS: Record<string, string> = {
  form: ",",
  pipeDelimited: "|",
  simple: ",",
  spaceDelimited: " ",
};

/**
 * Encodes a query parameter's name or value as `URLSearchParams` does, but
 * with a space as `%20`. `URLSearchParams` writes a space as `+`, which is the
 * form-encoding rule rather than the URL one; OpenAPI's `spaceDelimited` style
 * means a literal space. A `+` in the text itself is `%2B` by then, so every
 * remaining one came from a space.
 */
const encodeQueryComponent = (text: string): string =>
  new URLSearchParams([["", text]]).toString().slice(1).replaceAll("+", "%20");

/**
 * Escapes the characters RFC 6265 forbids in a cookie value, so an argument
 * containing `;` sets one cookie with a peculiar value rather than two
 * cookies. Everything else is left alone — `=` in particular, since base64
 * cookie values end in it.
 *
 * A character past ASCII is one of them, and is percent-encoded as its UTF-8
 * bytes are in a URL. Left as it was, `Headers` refused one past U+00FF, as
 * `東京` is, failing the call, and sent one past U+007F, as `é` is, as a byte
 * that is not UTF-8. A lone surrogate, which has no UTF-8, is U+FFFD.
 */
const encodeCookieValue = (value: string): string =>
  value.replace(
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u001F\u007F ",;\\]|[^\u0000-\u007F]+/gu,
    (characters) => encodeURIComponent(characters.toWellFormed()),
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
 * Only the members the style itself serializes. A value nested inside one is
 * sent as JSON, where `null` means what it says, except in an exploded `form`
 * object or a `deepObject` one, whose members are fields of their own: their
 * nulls are left out as a form body's are (see `appendFormValue`).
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
