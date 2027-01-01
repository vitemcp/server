# OpenAPI

`fromOpenAPI()` turns an OpenAPI 3.x document into a ViteMCP server, one tool
per `GET`, `POST`, `PUT`, `PATCH` or `DELETE` operation. Parameters and the
request body are flattened into a single argument list, `$ref`s are resolved,
and each tool calls the real API when invoked.

This is the complete reference. For the abbreviated version, see
[Generating a server from OpenAPI](../README.md#generating-a-server-from-openapi)
in the README.

## Contents

- [Quick start](#quick-start)
- [Installing the bundler](#installing-the-bundler)
- [Choosing operations](#choosing-operations)
- [Authentication](#authentication)
- [How an operation becomes a tool](#how-an-operation-becomes-a-tool)
- [Arguments](#arguments)
- [Responses](#responses)
- [The base URL](#the-base-url)
- [Options](#options)
- [Limits](#limits)
- [Testing](#testing)

## Quick start

```typescript
import { fromOpenAPI } from "@vitemcp/server/openapi";

const server = await fromOpenAPI({
  include: (operation) => operation.tags.includes("pet"),
  spec: "https://petstore3.swagger.io/api/v3/openapi.json",
});

await server.start({ transportType: "stdio" });
```

`spec` takes a URL, a file path, inline JSON text, or an already-parsed object.
Pass a URL or a path where you can: external `$ref`s and a relative `servers`
entry are both resolved against it, and a parsed object has no location to
resolve them against.

The result is an ordinary `ViteMCP` instance. Add your own tools to it, or pass
`server` to register the generated ones onto a server you already have:

```typescript
const server = new ViteMCP({ name: "Ops", version: "1.0.0" });

server.addTool({ execute: async () => "pong", name: "ping" });

await fromOpenAPI({ server, spec: "./openapi.json" });
```

## Installing the bundler

A single-file JSON document needs nothing beyond ViteMCP.

YAML documents, and documents whose `$ref`s point at other files or URLs, are
loaded through [`@apidevtools/swagger-parser`](https://www.npmjs.com/package/@apidevtools/swagger-parser).
It is an optional peer dependency, imported only when one of those cases comes
up, so a project that never meets one does not carry it:

```bash
npm install @apidevtools/swagger-parser
```

Without it, such a document fails with a message naming the package.

A path item may itself be a `$ref` — to `components.pathItems`, or to a file
several paths share. It is followed, and whatever is written beside the
reference (`parameters`, say) applies to that path alone.

Swagger 2.0 is not supported. Convert it first — <https://converter.swagger.io>
does it in place.

## Choosing operations

A document with two hundred operations makes two hundred tools, which is a tool
list no client can present and no model can choose from. `fromOpenAPI` will not
produce one silently: with no `include`, `exclude` or `maxTools`, more than 40
operations is an error rather than a large server.

```typescript
await fromOpenAPI({
  exclude: (operation) => operation.operationId === "deleteAllOrders",
  include: (operation) => operation.tags.includes("orders"),
  spec: "./openapi.json",
});
```

Both predicates receive `{ deprecated, description, method, operationId, path,
summary, tags }`. `exclude` runs after `include`.

Deprecated operations are dropped by default; an `include` that asks for them
brings them back. `maxTools` raises or lowers the ceiling, and exceeding it is
an error too — truncating would drop operations you asked for without saying
which.

Operations are ordered reads first (`GET`, `POST`, `PUT`, `PATCH`, `DELETE`)
and then by path, so the tool list stays stable as the document grows.

## Authentication

`headers` is sent with every generated call. Pass an object for a credential
the process owns:

```typescript
await fromOpenAPI({
  headers: { authorization: `Bearer ${process.env.API_TOKEN}` },
  spec: "./openapi.json",
});
```

Pass a function for one the caller brought. ViteMCP is stateless, so the
function runs per request and sees that request's `context`:

```typescript
const server = await fromOpenAPI<Session>({
  headers: (context) => ({
    authorization: `Bearer ${context.auth!.upstreamToken}`,
  }),
  server: existing,
  spec: "./openapi.json",
});
```

`query` does the same for APIs that take their key in the query string.

Both are applied **after** the operation's own parameters. If a document
declares a header or query parameter with the same name as one of your
credentials, the configured value wins — a model that can be talked into
supplying its own `authorization` argument cannot displace the real one.

## How an operation becomes a tool

**Name.** `operationId`, if there is one, with any generated
`__path__method` suffix removed; otherwise the `summary`, otherwise
`method_path`. Slugified, capped at 64 characters, and suffixed `_2`, `_3`, …
on collision, with another operation's name or with a tool the `server` already
has, which keeps its name rather than being replaced. One that slugifies to
nothing, such as a `summary` written in Chinese, gives way to the next.
`toolNames` overrides it, keyed by `operationId` or as a function:

```typescript
await fromOpenAPI({
  spec: "./openapi.json",
  toolNames: { getPetById: "find_pet" },
});
```

**Description.** The `summary`, the `description`, and the method and path —
two operations on neighbouring paths often share a summary word for word.

**Annotations.** Derived from the method, so a client can tell a read from a
delete without reading the description:

| Method   | `readOnlyHint` | `destructiveHint` | `idempotentHint` |
| -------- | -------------- | ----------------- | ---------------- |
| `GET`    | `true`         | —                 | `true`           |
| `POST`   | `false`        | `false`           | `false`          |
| `PUT`    | `false`        | `true`            | `true`           |
| `PATCH`  | `false`        | `true`            | `false`          |
| `DELETE` | `false`        | `true`            | `true`           |

`openWorldHint` is `true` throughout — every one of these tools calls somebody
else's API. The `summary` becomes the annotation `title`.

## Arguments

Path, query, header and cookie parameters and the request body are flattened
into one object schema. A model filling one flat argument list gets it right far
more often than one asked to nest a body under `body` and parameters under
`params`.

An operation's own parameter replaces the path item's of the same name and
location, and a header's name matches whatever its case, as HTTP reads one:
`x-api-version` on the operation replaces `X-Api-Version` on the path item,
rather than the tool taking both, each required.

A request body defined by `$ref`, or composed with `allOf`, is followed and
flattened too, along with any properties and requirements it declares beside
them. A key it requires but gives no schema becomes an argument that takes any
value. A body with no properties to flatten — an array, a scalar, or a
dictionary that only declares `additionalProperties` — becomes a single `body`
argument instead. So does one that offers alternatives with `anyOf` or `oneOf`,
at the top level or in an `allOf` branch: a flat argument list cannot say which
combination of them a call has to meet, so the whole body is one argument,
validated against its entire schema.

So does a body that names properties and takes others besides: with
`additionalProperties` set to `true` or to a schema, or `unevaluatedProperties`
where `additionalProperties` is left out, on the body or on the definition its
`$ref` names, or with `patternProperties`, on the body, its `$ref` or an `allOf`
branch. Flat, its properties would be the only keys a call could send. Call it
with `{ body: { … } }`, the named properties and the others together:
`{ body: { name: "lamp", "x-stock": 5 } }` for a body that names `name` and
takes an integer for each key matching `^x-`.

So does a body with a rule that depends on what it holds: an `if` with its
`then` or `else`, `dependentSchemas`, `dependentRequired`, a draft-07
`dependencies` entry, a schema or a list of names, or a `not`, such as one that
forbids sending two keys together, on the body, its `$ref` or an `allOf` branch.
Flat, a key only the rule names was refused, and a body that broke the rule was
sent.

So does a body that limits how many keys it holds, with `minProperties` above 0
or with `maxProperties`, on the body, its `$ref` or an `allOf` branch. Flat, its
keys were arguments beside the parameters', where nothing counts them apart, so
the limit was lost, and a `PATCH` body that must change at least one field was
sent as `{}`. So does one that holds the names of its keys to a rule, with
`propertyNames` set to `false` or to a schema that says anything, such as a
`pattern`, on the body, its `$ref` or an `allOf` branch; `true` and `{}` admit
every name. Flat, a name the rule admits beyond the named properties could not
be sent, and with `false` a property was sent that the API refuses. So does a
JSON body that may be `null`: `nullable: true` in OpenAPI 3.0,
`type: ["object", "null"]` in 3.1, or a `$ref` to such a schema.
`{ body: null }` sends JSON `null`, and leaving `body` out sends no body, which
only an optional body allows; flat, nothing could tell the two apart. A body
with none of these and no `patternProperties`, that leaves
`additionalProperties` and `unevaluatedProperties` out or sets them to `false`,
is flattened as before.

A JSON body the operation marks `required` is sent as `{}` when no argument
fills it: one whose properties are all optional, called with only a path
parameter, or one the document gives no schema. A required form-urlencoded body
is sent the same way, as an empty form with its `Content-Type`. An optional body
that nothing fills is left out.

A body is optional unless `requestBody.required` is `true`, and an optional
body's required properties are required only once it is sent: a call may leave
every body argument out, but one that supplies any of them has to supply all
the properties the body requires. The tool's schema says so with `if`/`then`.
A required path, query, header or cookie parameter is required either way.

Names can collide between the four locations and the body. A colliding
parameter is suffixed with its location; the body keeps the bare name:

```
petId          the request body's own property
petId__query   the query parameter of the same name
```

If the suffixed name is one the document already uses — a parameter or body
property literally called `petId__query` — a number is appended as well
(`petId__query_2`), so no argument ever replaces another.

A parameter or body property called `__proto__` is suffixed the same way —
`__proto____path`, `__proto____body` — even when nothing collides with it: the
MCP SDK drops a key by that name from every message it parses, so no argument
could reach it otherwise. The request still uses the name `__proto__`.

Path parameters are required whether or not the document says so, since the URL
cannot be built without them. A placeholder the document declares no parameter
for has no argument to fill it, so calling that tool returns an error rather
than requesting a literal `{petId}`. So does an argument that would fill a whole
segment with `.` or `..`, which a URL resolves as a step through the path:
`petId: ".."` on `/pets/{petId}/photos` would otherwise request `/photos`. Each
parameter's `description` and `deprecated` flag are folded into its schema,
which is what the model reads when deciding what to put there. So is a request
body's `description`, ahead of its schema's own, into the `body` argument that
carries the body whole.

`style` and `explode` are honoured: `form` (exploded and not), `spaceDelimited`,
`pipeDelimited` and `deepObject` for query parameters, `simple`, `label` and
`matrix` for path parameters, and `form` for cookies. An array sent to an
operation declaring `explode: false` arrives comma-joined, not repeated. Each
item, key and value is encoded on its own and the commas between them are not,
so `["x,y", "z"]` is sent as `x%2Cy,z`, which a server can split back into the
two. A cookie is exploded unless the document says otherwise, as a query
parameter is: an array is a cookie per item, `color=blue; color=black`, and an
object a cookie per property, `R=100; G=200`. A character RFC 6265 forbids in a
cookie, such as `;`, is percent-encoded, and so is one past ASCII, as UTF-8:
`東京` is sent as `%E6%9D%B1%E4%BA%AC`. An empty array or object is left
out of the query and the cookies, rather than sent as `tags=`. A `null` given
for a nullable query, header or cookie parameter is left out as well, rather
than sent as the text `null`, and so is a `null` item or member of one:
`{ gte: 1, lte: null }` is sent as `gte=1`. A value nested in an exploded `form`
object is sent as a form body's field is, an object bracketed under its
property's name and an array repeated, leaving out a `null` and an empty array:
`filter: { range: { gte: 2 }, tags: ["a", "b"] }` is sent as
`range[gte]=2&tags=a&tags=b`. `deepObject` brackets every level the same way,
`filter[range][gte]=2`, and sends each item of an array of scalars under its
name with empty brackets, as Stripe reads its `expand` lists:
`expand: ["customer", "invoice"]` is sent as
`expand[]=customer&expand[]=invoice`. An array of objects keeps its indices,
`items[0][price]=p1`, and an array nested in an object is repeated.

A parameter given as `content` instead of `schema` takes its media type's schema
when that media type is JSON — `application/json`, or one with a `+json` suffix
such as `application/vnd.api+json` — and its value is sent as one JSON text,
wherever the parameter goes: `filter: { status: "sold" }` is sent as
`?filter=%7B%22status%22%3A%22sold%22%7D`. JSON text in a header, given as
content or as an object in an array, writes a character past ASCII as `\uXXXX`,
since a header carries a byte per character: `{ city: "東京" }` is sent as
`{"city":"\u6771\u4eac"}`. A parameter given any other media type takes a
string, sent as it is.

`components.schemas` referenced by an operation travel with it as `$defs` —
only the ones it actually reaches, so `tools/list` does not carry the whole
document once per tool. OpenAPI's `nullable`, draft-04 boolean
`exclusiveMinimum`/`exclusiveMaximum`, a stray `required: true`, and a `type`
list that names a type twice are normalized on the way, since none of them
compiles as JSON Schema. A property named after one of them keeps its name, in
`properties` and in the `dependentRequired` and `dependencies` rules keyed by
it: `dependentRequired: { nullable: ["reason"] }` still asks for a `reason`.

`nullable: true` beside a `$ref`, `allOf`, `anyOf` or `oneOf`, the way some
generators write a nullable reference, takes `null` as well, in a request and in
a response. Those refuse `null` whatever `type` says, so they go into one branch
of an `anyOf` beside `{ type: "null" }`.

A `pattern`, or a key of `patternProperties`, loses the backslash on punctuation
that needs none, such as `\:` or `\_`. OpenAPI 3.0 allows one, but AJV and the
MCP SDK client compile a pattern with the `u` flag, which refuses it, and every
call to the tool failed. A pattern that still does not compile, such as one
starting with Python's `(?i)`, is left out, and the API checks the value. A key
like that becomes `.*`, so that the names it admitted are still let through.

A `readOnly` property is not required in a tool's input, even where the schema's
`required` lists it: OpenAPI applies that to the response only, and the server
assigns the value — an `id`, a `created_at`. Nor is it where a
`dependentRequired` or `dependencies` rule names it, or the `required` of an
`allOf`, `anyOf`, `then`, `else` or `dependentSchemas` branch, which describe
the same object, where the object declares it itself or in a definition it
composes. An `if`, a `not` and a request's `oneOf` branches keep the name, which
would otherwise change what they match. The flag counts on a definition the
property references, directly, from an `allOf`, or from the one branch of an
`anyOf` or `oneOf` beside `null`, as well as on the property itself. The
property is still offered, and an output schema still requires it. That holds in
a parameter's object as in a body's, written inline or referenced.

## Responses

A JSON object comes back as `structuredContent`, mirrored as JSON text for
clients that do not read it. A JSON array or scalar comes back as
pretty-printed text — MCP's structured content has to be an object. An
`image/*` or `audio/*` response becomes an image or audio content block. Any
other body comes back as text, truncated at `maxResponseCharacters`
(1,000,000 by default).

Parsing JSON rounds an integer beyond 2^53, so a response holding one, such as a
64-bit ID, has its text sent as the API wrote it rather than written back from
the parsed value, which would turn `1234567890123456789` into
`1234567890123456800`. Read such a value from the text: `structuredContent`
still holds the rounded number.

A non-2xx response becomes a tool error carrying the status and the first 2,000
characters of the body, so the model can react to it rather than the call
failing outright.

`context.signal` is forwarded to the upstream request, so an abandoned or
timed-out tool call stops the HTTP request it started.

### Output schemas

`outputSchema: true` declares each tool's output schema from the operation's 2xx
JSON responses, the `2XX` range included. An operation declaring several — a 200
with the result beside a 202 with a job reference, say — accepts a response
matching any of them. So does one whose response comes in several JSON media
types, such as `application/geo+json` beside `application/ld+json`: the request
asks for neither, so the server may answer in either.

It is off by default. MCP makes a declared output schema binding and the SDK
rejects a result that does not validate against it, so on a document whose
response schemas have drifted from the real API — which is the common case —
turning this on converts a cosmetic inaccuracy into a failed tool call. Turn it
on when the document is generated from the server's own types.

Only object-typed responses get a schema. When any 2xx response is an array, a
scalar or empty — a 204 — the tool declares none and returns text, since
structured content could not carry that response. The same goes for any one of a
response's JSON media types, and for one declared without a schema. A 204 or a
205 counts as empty even where the document gives it a JSON schema, as one
reusing the 200's does: neither can carry content.

A `writeOnly` property is not required in an output schema, even where the
schema's `required` lists it: OpenAPI applies that to the request only, and a
response leaves the value out — a `password`, say. As with `readOnly`, the flag
counts on a definition the property references, and the same rules and branches
leave the name out, as do the branches of a response's `oneOf`, read as `anyOf`.
The request still requires it.

A `oneOf` in a response is declared as `anyOf`, without its `discriminator`.
The branches of a discriminated union usually overlap, each requiring only the
discriminator, so a response meant for one meets several, which `oneOf` fails.
A request keeps `oneOf`.

A response schema pulling in more than 100 shared definitions is also left
undeclared. Every tool's schema travels in one `tools/list`, and on a large
document the response schemas reach most of the components table: unbounded,
Stripe's would be roughly 362MB across the server. Those tools return text, as
they would for an operation that declares no response schema at all.

## The base URL

Resolved from the operation's `servers`, then the path item's, then the
document's. Server variables are substituted with their defaults, as literal
text: a default that itself contains `{name}` is not substituted again.

A relative entry is resolved against wherever the document was loaded from —
Swagger's own Petstore ships `servers: [{ url: "/api/v3" }]`, which a validator
accepts and an HTTP client cannot use. A document with no `servers` at all
means `/`, OpenAPI's default, which resolves the same way. If the document was
not loaded from an http(s) URL there is nothing to resolve either against, and
`baseUrl` is required.

`baseUrl` overrides all of it, which is also how you point a tool set at a
staging host.

The operation's path is appended to the server URL's path, as OpenAPI says,
rather than resolved against it. A query on the server URL, or on `baseUrl`,
is sent with every call, ahead of the operation's own query parameters: an
argument for one of the same name is sent beside it, and the `query` option
replaces it. So is a query written into the path, as in `/?Action=DescribeUsers`
for an API with one endpoint for every action, after the server URL's. No
fragment is sent, nor one written into a path, as Box's
`/files/{file_id}#get_shared_link` is. Resolved, a query or fragment took the
place of the server path's last segment and the query was lost, and a path
whose first segment holds a colon, such as `/documents:analyzeEntities`, was
read as a URL of its own.

## Options

| Option                  | Type                                 | Default                      | Purpose                                               |
| ----------------------- | ------------------------------------ | ---------------------------- | ----------------------------------------------------- |
| `spec`                  | `string \| object`                   | —                            | URL, file path, inline JSON, or a parsed document     |
| `baseUrl`               | `string`                             | from `servers`               | Overrides the address to call                         |
| `include`               | `(operation) => boolean`             | —                            | Keeps only matching operations                        |
| `exclude`               | `(operation) => boolean`             | —                            | Drops matching operations, after `include`            |
| `maxTools`              | `number`                             | `40` when no selection given | Ceiling on generated tools; exceeding it throws       |
| `headers`               | `object \| (context) => object`      | —                            | Headers for every call; override operation parameters |
| `query`                 | `object \| (context) => object`      | —                            | Query parameters for every call; same precedence      |
| `toolNames`             | `Record<string, string> \| function` | —                            | Overrides generated names                             |
| `outputSchema`          | `boolean`                            | `false`                      | Declares output schemas from response schemas         |
| `maxResponseCharacters` | `number`                             | `1_000_000`                  | Truncation point for a response body                  |
| `timeoutMs`             | `number`                             | —                            | Applied to every generated tool                       |
| `fetch`                 | `typeof fetch`                       | global `fetch`               | HTTP client, for tests or a proxy                     |
| `server`                | `ViteMCP`                            | a new one                    | Registers onto an existing server                     |
| `name` / `version`      | `string`                             | the document's `info`        | Server metadata, when creating one                    |

## Limits

- **Tools only.** Every operation becomes a tool, `GET`s included, but for
  `HEAD`, `OPTIONS` and `TRACE` ones, which are left out: they ask about a
  resource or the connection rather than act on it, so a tool made from one
  would give a model nothing to act on. There is no resource or
  resource-template mapping — agent clients call tools far more reliably than
  they read resources.
- **Request bodies** are `application/json` or a `+json` type,
  `application/x-www-form-urlencoded`, and text or XML (sent as a single `body`
  string), matched in any case and with any parameters:
  `application/x-www-form-urlencoded; charset=utf-8` is a form. A `text/*` body
  is sent as `text/plain`; another range, such as `application/*+xml`, is not a
  type a request can be sent as. `multipart/form-data` and binary uploads are
  not constructed; an operation that only accepts one says so in its
  description and sends no body.
- **Form-encoded bodies** follow the OpenAPI default, `style: form` with
  `explode: true`: an array of scalars is repeated once per entry. Anything
  nested — an object, or an array of objects — is bracketed
  (`metadata[order]=42`, `items[0][price]=p1`), which is what the APIs
  accepting nested form bodies read. A `null` field, array entry or object
  member is left out, as it is in a query, rather than sent as the text `null`;
  a JSON body keeps its `null`. A field the body's `encoding` gives
  `style: form` with `explode: false`, `spaceDelimited` or `pipeDelimited` is
  one value instead, its items joined as a query parameter's are:
  `id=a%2Cb,c`, `color=red%7Cblue`. One it gives `style: form` with
  `explode: true` sends an object as a field per property, as a query parameter
  does: `filter: { active: false }` is `active=false`, not
  `filter[active]=false`. Those are the defaults of an entry setting any of
  `style`, `explode` and `allowReserved`. One setting none is described by its
  `contentType`, as OpenAPI 3.0.4 and 3.1.1 have it: a JSON one sends the field
  as JSON text, so `address: { city: "Oslo" }` is `address={"city":"Oslo"}`
  before percent-encoding, a `null` inside it staying part of the JSON. An array
  is one such value per item, and a string is sent as given. Any other
  `contentType` keeps the default above, and so does a `deepObject` entry, but
  for an array of scalars, which is sent as a `deepObject` query parameter's is:
  `expand[]=customer&expand[]=invoice`. A form body taken whole as `body` has to
  be an object, even where its schema leaves out `type` or allows `null`: a form
  is fields, and anything else was sent as text of its own.
- **A body on a `GET`** is legal in OpenAPI and rejected by `fetch`, so it is
  left out of the schema rather than advertised and then refused.
- **No response validation** beyond the optional `outputSchema`.
- **`allowReserved`** on a query parameter is ignored; values are always
  percent-encoded.

## Testing

Pass `fetch` to record or stub what the generated tools would send, and drive
the result through an in-memory transport:

```typescript
const calls: URL[] = [];

const server = await fromOpenAPI({
  fetch: async (input) => {
    calls.push(new URL(String(input)));
    return new Response("{}", {
      headers: { "content-type": "application/json" },
    });
  },
  spec: document,
});
```

See [Unit testing with an in-memory transport](../README.md#unit-testing-with-an-in-memory-transport).
