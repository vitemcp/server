import type { JsonSchemaObject } from "../jsonSchemaAdapter.js";
import type { SchemaNormalizer } from "./normalize.js";
import type { HttpRoute, OpenApiParameter, OpenApiSchema } from "./types.js";

import { collectDefinitions, isMarked, schemaFor } from "./normalize.js";

/** Everything derived from one operation that building a request needs. */
export type ToolBinding = {
  /** How to encode the request body, when the operation takes one. */
  bodyEncoding?: BodyEncoding;
  /** Whether the operation requires its request body — see `buildBody`. */
  bodyRequired?: boolean;
  /** A note about the operation, when part of it could not be modelled. */
  caveat?: string;
  inputSchema: JsonSchemaObject;
  outputSchema?: JsonSchemaObject;
  /** Tool argument name to where it belongs in the request. */
  parameters: Record<string, ParameterBinding>;
  /**
   * Set when the body is exposed as one argument rather than flattened into
   * several — an array body, one the schema describes as a scalar, or one
   * offering alternatives.
   */
  wholeBodyKey?: string;
};

type BodyEncoding = {
  contentType: string;
  /** The form fields in `deepObject` style; see `formFieldStyles`. */
  deepObject?: string[];
  /**
   * The style of each form field whose items are joined into one value;
   * see `formFieldStyles`.
   */
  delimited?: Record<string, string>;
  /**
   * The form fields whose object is a field per property; see
   * `formFieldStyles`.
   */
  exploded?: string[];
  /**
   * The form fields sent as JSON text, their `encoding` giving them a JSON
   * `contentType`; see `formFieldStyles`.
   */
  json?: string[];
  kind: "form" | "json" | "text";
};

type ParameterBinding =
  | {
      /** Sent as one JSON text, the parameter being given as JSON content. */
      json?: true;
      kind: "parameter";
      parameter: OpenApiParameter;
    }
  | { kind: "body"; name: string };

/**
 * Flattens an operation's parameters and request body into the single object
 * schema an MCP tool takes, and records where each argument goes.
 *
 * Flattening is what makes these tools usable: a model filling one flat
 * argument list gets it right far more often than one asked to nest a body
 * under `body` and parameters under `params`. Names can collide across the
 * four parameter locations and the body, so a colliding parameter is suffixed
 * with its location (`id__query`) while a body property keeps the bare name —
 * the body is the part a model is most likely to name correctly unprompted. A
 * suffixed name that is already taken gets a number as well (`id__query_2`),
 * so no argument ever replaces another. `__proto__` is suffixed wherever it
 * appears; see `collides`.
 */
export const buildToolBinding = (
  route: HttpRoute,
  normalizer: SchemaNormalizer,
  withOutputSchema: boolean,
): ToolBinding => {
  const body = describeBody(route, normalizer);
  const properties: Record<string, OpenApiSchema> = {};
  const parameters: Record<string, ParameterBinding> = {};
  const required: string[] = [];

  const byName = new Map<string, OpenApiParameter[]>();

  for (const parameter of route.parameters) {
    byName.set(parameter.name, [
      ...(byName.get(parameter.name) ?? []),
      parameter,
    ]);
  }

  // `__proto__` is suffixed as though it collided, and so is a body property of
  // that name, below. No argument called `__proto__` reaches a tool: Zod, which
  // the SDK parses every message with, drops the key, from the schema
  // `tools/list` sends as well as from a call's arguments. Left bare, the tool
  // offered no such argument, and one that required it refused every call.
  const collides = (name: string, occurrences: OpenApiParameter[]) =>
    name === "__proto__" || occurrences.length > 1 || body.properties.has(name);

  // Every name that stays bare is reserved before any suffix is handed out. A
  // document may itself name a parameter or body property `id__query`; a
  // suffix landing on it would give two destinations one argument, and
  // whichever was written last would silently replace the other.
  const takenKeys = new Set(body.properties.keys());

  for (const [name, occurrences] of byName) {
    if (!collides(name, occurrences)) {
      takenKeys.add(name);
    }
  }

  /** The first of `base`, `base_2`, `base_3`, … not yet taken, now taken. */
  const claimKey = (base: string): string => {
    let key = base;

    for (let suffix = 2; takenKeys.has(key); suffix++) {
      key = `${base}_${suffix}`;
    }

    takenKeys.add(key);

    return key;
  };

  for (const [name, occurrences] of byName) {
    for (const parameter of occurrences) {
      const key = collides(name, occurrences)
        ? claimKey(`${name}__${parameter.in}`)
        : name;

      const input = parameterInput(parameter);

      properties[key] = describeParameter(parameter, input.schema, normalizer);
      parameters[key] = input.json
        ? { json: true, kind: "parameter", parameter }
        : { kind: "parameter", parameter };

      // The specification makes a path parameter required whether or not it
      // says so, since the URL cannot be built without it.
      if (parameter.in === "path" || parameter.required) {
        required.push(key);
      }
    }
  }

  const bodyKeys: string[] = [];
  const requiredOnceSent: string[] = [];

  for (const [name, property] of body.properties) {
    const key = name === "__proto__" ? claimKey(`${name}__body`) : name;

    properties[key] = schemaFor(
      property.schema,
      "request",
      normalizer.definitions,
    ) as OpenApiSchema;
    parameters[key] = { kind: "body", name };
    bodyKeys.push(key);

    if (property.required) {
      (body.required ? required : requiredOnceSent).push(key);
    }
  }

  const inputSchema: JsonSchemaObject = {
    additionalProperties: false,
    properties,
    type: "object",
    ...(required.length > 0 ? { required: required.sort() } : {}),
  };

  // `requestBody.required` defaults to false, and a body that is not required
  // may be left out even though its schema requires properties. Required
  // outright, they refused every call that left the body out. They still hold
  // once the body is sent, which supplying any one of its arguments means.
  if (requiredOnceSent.length > 0) {
    inputSchema.if = { anyOf: bodyKeys.map((key) => ({ required: [key] })) };
    inputSchema.then = { required: requiredOnceSent.sort() };
  }

  const definitions = collectDefinitions(properties, normalizer.definitions);

  if (definitions) {
    inputSchema.$defs = definitionsFor(definitions, "request");
  }

  return {
    bodyEncoding: body.encoding,
    bodyRequired: body.required,
    caveat: body.caveat,
    inputSchema,
    outputSchema: withOutputSchema
      ? buildOutputSchema(route, normalizer)
      : undefined,
    parameters,
    wholeBodyKey: body.wholeBodyKey,
  };
};

type BodyProperty = { required: boolean; schema: OpenApiSchema };

type DescribedBody = {
  caveat?: string;
  encoding?: BodyEncoding;
  properties: Map<string, BodyProperty>;
  required?: boolean;
  wholeBodyKey?: string;
};

/**
 * Picks the media type to send and turns its schema into tool arguments.
 *
 * `GET` is excluded outright. A body on a `GET` is legal in OpenAPI and
 * rejected by `fetch`, so a tool built from one would advertise arguments it
 * could never send; leaving them out states the limitation in the schema
 * instead of failing at call time.
 */
const describeBody = (
  route: HttpRoute,
  normalizer: SchemaNormalizer,
): DescribedBody => {
  const properties = new Map<string, BodyProperty>();
  const content =
    route.method === "get" ? undefined : route.requestBody?.content;

  if (!content || Object.keys(content).length === 0) {
    return { properties };
  }

  const mediaType = selectContentType(Object.keys(content));
  const kind = mediaType === undefined ? undefined : bodyKind(mediaType);

  if (mediaType === undefined || kind === undefined) {
    return {
      caveat: `This operation sends a ${Object.keys(content).sort().join(" or ")} body, which this tool cannot construct.`,
      properties,
    };
  }

  const { deepObject, delimited, exploded, json } =
    kind === "form"
      ? formFieldStyles(content[mediaType]?.encoding)
      : { deepObject: [], delimited: {}, exploded: [], json: [] };
  const encoding: BodyEncoding = {
    contentType: sentAs(mediaType),
    kind,
    ...(deepObject.length > 0 ? { deepObject } : {}),
    ...(Object.keys(delimited).length > 0 ? { delimited } : {}),
    ...(exploded.length > 0 ? { exploded } : {}),
    ...(json.length > 0 ? { json } : {}),
  };
  const required = route.requestBody?.required ?? false;
  const rawSchema = content[mediaType]?.schema;
  const schema = rawSchema ? normalizer.normalize(rawSchema) : undefined;

  // A request body's `description` lives beside its schema, as a parameter's
  // does (see `describeParameter`), and like it, never reached the model unless
  // folded in. Flattened, each argument has a description of its own instead.
  const description = route.requestBody?.description?.trim()
    ? route.requestBody.description
    : undefined;
  const wholeBody = (whole: OpenApiSchema): BodyProperty => ({
    required,
    schema: description ? { ...whole, description } : whole,
  });

  if (kind === "text") {
    properties.set("body", wholeBody(schema ?? { type: "string" }));
    return { encoding, properties, required, wholeBodyKey: "body" };
  }

  if (!schema) {
    return { encoding, properties, required };
  }

  // A body that takes keys besides those it names is not flattened either: its
  // named keys became arguments of a tool that refuses any other, so the keys
  // the caller chooses were refused before anything was sent.
  //
  // Nor is a JSON body that may be `null`, which arguments of its own have no
  // way to say: no argument sends no body at all, and `null` could not be sent
  // (fastmcp#790). A form cannot carry it either way.
  const object =
    takesOtherKeys(schema, normalizer.definitions) ||
    (kind === "json" && takesNull(schema, normalizer.definitions))
      ? undefined
      : flattenObject(schema, normalizer.definitions);

  // An object that declares no properties is not one without a body: it is a
  // dictionary, whose keys are the caller's to choose, or an object that must
  // be sent empty. Flattened, either would leave the tool no argument to carry
  // it in. Generators write a dictionary exactly this way, with an empty
  // `properties` beside `additionalProperties`.
  if (object && Object.keys(object.properties).length > 0) {
    for (const [name, property] of Object.entries(object.properties)) {
      properties.set(name, {
        // The server's to fill in; see `schemaFor`.
        required:
          object.required.has(name) &&
          !isMarked(property, "readOnly", normalizer.definitions),
        schema: property,
      });
    }

    // JSON Schema lets an object require a key it gives no schema, which then
    // takes any value. Made no argument, it was refused as a key the tool does
    // not take, so a body the API requires it in could not be sent at all
    // (fastmcp#828).
    for (const name of object.required) {
      if (!Object.hasOwn(object.properties, name)) {
        properties.set(name, { required: true, schema: {} });
      }
    }

    return { encoding, properties, required };
  }

  // An array body, a dictionary, a scalar behind a `$ref`, one that offers
  // alternatives with `anyOf` or `oneOf`, or one that takes keys besides those
  // it names: there is nothing to flatten, so the whole body becomes one
  // argument, validated against all of its schema.
  //
  // A form is fields, so a whole form body is an object, which its schema need
  // not say, as a `$ref` beside `minProperties` does not, or may let `null`
  // through. What was not an object was sent as text of its own: a string as
  // written, past the encoding its fields have, and `null` as `null`
  // (fastmcp#786).
  properties.set(
    "body",
    wholeBody(
      kind === "form" && schema.type !== "object"
        ? { ...schema, type: "object" }
        : schema,
    ),
  );

  return { encoding, properties, required, wholeBodyKey: "body" };
};

/**
 * How many `$defs` one response schema may pull in before it is dropped.
 *
 * Response schemas reference the document's shared components far more freely
 * than request bodies do, and `tools/list` carries every tool's at once. On
 * Stripe's document the median operation reaches 868 definitions and roughly
 * 1MB, which is 362MB across the server — unsendable, and slow well before it
 * fails. The same document splits cleanly either side of this number: schemas
 * either stay under 50 definitions or jump past 500, nothing in between, so a
 * cap in that gap drops the runaway schemas and keeps every tractable one.
 */
const MAX_OUTPUT_SCHEMA_DEFINITIONS = 100;

/**
 * Derives a tool's `outputSchema` from its successful JSON responses: the
 * schema itself when there is one, and any of them when an operation declares
 * several — a 202 carrying a job reference beside a 200 carrying the result.
 * Declared from the first alone, a valid 202 failed validation against the
 * 200's schema, and the call that got it was reported as an error.
 *
 * The `2XX` range counts as a success like any 2xx code. Left out, it was the
 * same failure: a 202 answering with the range's shape was checked against the
 * 200's alone.
 *
 * So does each JSON media type a success offers: `application/geo+json` beside
 * `application/ld+json`, say. The request asks for neither, so the server may
 * answer in either, and declared from the first alone, an answer in the other
 * failed the same way.
 *
 * Every success has to qualify, in each of its JSON media types, or no schema
 * is declared. MCP requires `structuredContent` to be an object, so a success
 * that is an array, a scalar or empty — a 204 — could not be returned against
 * any schema, and the tool falls back to text, as for an operation that
 * declares no response schema.
 */
const buildOutputSchema = (
  route: HttpRoute,
  normalizer: SchemaNormalizer,
): JsonSchemaObject | undefined => {
  const statuses = Object.keys(route.responses)
    .filter((code) => /^2(?:\d\d|XX)$/.test(code))
    .sort();
  const alternatives = new Map<string, OpenApiSchema>();

  for (const status of statuses) {
    // A 204 or a 205 carries no content (RFC 9110 §15.3.5-6), whatever the
    // document says it holds, as when it reuses the 200's definition. Held to
    // that schema, the empty answer to a write that had succeeded came back as
    // the tool's error, which invited the caller to make it again
    // (fastmcp#805).
    if (status === "204" || status === "205") {
      return undefined;
    }

    const content = route.responses[status]?.content ?? {};
    const contentTypes = Object.keys(content).filter(isJsonMediaType);

    if (contentTypes.length === 0) {
      return undefined;
    }

    for (const contentType of contentTypes) {
      const raw = content[contentType]?.schema;

      if (!raw) {
        return undefined;
      }

      const schema = normalizer.normalize(raw);

      if (!resolvesToObject(schema, normalizer.definitions)) {
        return undefined;
      }

      // Keyed by content, so a 200 and a 201 that share a schema, or two media
      // types of one, declare it once rather than as identical alternatives.
      alternatives.set(JSON.stringify(schema), schema);
    }
  }

  if (alternatives.size === 0) {
    return undefined;
  }

  const [first, ...others] = alternatives.values();
  const schema = others.length === 0 ? first : { anyOf: [first, ...others] };
  const definitions = collectDefinitions(schema, normalizer.definitions);

  // Dropping the schema, rather than truncating its definitions, is what keeps
  // the result usable: a schema whose `$ref`s no longer resolve is worse than
  // no schema at all. The tool falls back to returning text, which is what it
  // does for every operation that declares no response schema.
  if (
    definitions &&
    Object.keys(definitions).length > MAX_OUTPUT_SCHEMA_DEFINITIONS
  ) {
    return undefined;
  }

  return {
    ...(schemaFor(schema, "response", normalizer.definitions) as OpenApiSchema),
    type: "object",
    ...(definitions ? { $defs: definitionsFor(definitions, "response") } : {}),
  } as JsonSchemaObject;
};

/** Each of `definitions` as `direction` sees it; see `schemaFor`. */
const definitionsFor = (
  definitions: Record<string, OpenApiSchema>,
  direction: "request" | "response",
): Record<string, OpenApiSchema> =>
  Object.fromEntries(
    Object.entries(definitions).map(([name, definition]) => [
      name,
      schemaFor(definition, direction, definitions) as OpenApiSchema,
    ]),
  );

/**
 * The schema a parameter's argument takes, and whether its value is sent as
 * JSON.
 *
 * A parameter may give a `content` map in place of `schema`, naming the media
 * type its value is sent as. JSON content — `application/json`, or a type
 * with a `+json` suffix such as `application/vnd.api+json` — takes that media
 * type's schema, and its value is sent as one JSON text, which `style` and
 * `explode` do not apply to. Taken as a string, as every parameter without a
 * `schema` was, it refused the object such a parameter carries, and took JSON
 * only as text the model had to write itself. Any other media type keeps the
 * string, sent as given: a string can carry text such as XML. A `schema`
 * written beside `content`, which the specification does not allow, wins.
 */
const parameterInput = (
  parameter: OpenApiParameter,
): { json: boolean; schema: unknown } => {
  const content = parameter.content ?? {};
  const mediaType = parameter.schema
    ? undefined
    : findJsonMediaType(Object.keys(content));

  return mediaType === undefined
    ? { json: false, schema: parameter.schema ?? { type: "string" } }
    : { json: true, schema: content[mediaType]?.schema ?? {} };
};

/**
 * A parameter's own `description` and `deprecated` live beside its schema
 * rather than inside it, so they have to be folded in here or they never reach
 * the model — and the description is the main thing it has to go on when
 * deciding what to put in the argument.
 */
const describeParameter = (
  parameter: OpenApiParameter,
  input: unknown,
  normalizer: SchemaNormalizer,
): OpenApiSchema => {
  // As the request sees it, as a body property is seen. A definition a `$ref`
  // names already was, so a server-computed `subtotal` its object requires was
  // left out of the requirement only when the object was a component: written
  // inline, it was required, and a call could not be made without inventing
  // it (fastmcp#804).
  const schema = schemaFor(
    normalizer.normalize(input),
    "request",
    normalizer.definitions,
  ) as OpenApiSchema;
  const description = [
    parameter.deprecated ? "Deprecated." : undefined,
    parameter.description ?? (schema.description as string | undefined),
  ]
    .filter(Boolean)
    .join(" ");

  return description ? { ...schema, description } : schema;
};

/**
 * Finds the properties of the object a body schema describes, following
 * `$ref`s and merging an `allOf` composition.
 *
 * Following the reference is what makes flattening work at all in practice:
 * almost every document defines its request bodies as a `$ref` to a named
 * component, and stopping at the reference would put the entire body behind a
 * single opaque argument.
 *
 * Everything in a schema applies at once — the target of its `$ref`, each
 * `allOf` branch, and the properties and requirements it declares beside them
 * — so all of it is merged. Merging the branches alone dropped what the schema
 * declared itself, and the tool's closed input schema then refused every call
 * that sent those properties.
 *
 * A schema carrying `anyOf` or `oneOf` is not flattened at all. Their branches
 * are alternatives, and one flat argument list cannot say which combination of
 * them a call has to meet. Flattened from its own properties, such a body was
 * sent without the fields its branches require, while a call that supplied
 * them was refused; whole, it is validated against all of it.
 *
 * Nor is one that declares keys outside `properties` (see
 * `declaresKeysElsewhere`), wherever it is merged from. Those keys had no
 * argument to go in, and the tool, which refuses any key it does not list,
 * refused every call that sent one. Nor is one that limits how many keys it
 * holds (see `limitsKeyCount`), or what they are called (see
 * `constrainsKeyNames`).
 */
const flattenObject = (
  schema: OpenApiSchema | undefined,
  definitions: Record<string, OpenApiSchema>,
  depth = 0,
):
  | { properties: Record<string, OpenApiSchema>; required: Set<string> }
  | undefined => {
  if (
    !schema ||
    depth > 8 ||
    isNonEmptyArray(schema.anyOf) ||
    isNonEmptyArray(schema.oneOf) ||
    declaresKeysElsewhere(schema) ||
    limitsKeyCount(schema) ||
    constrainsKeyNames(schema)
  ) {
    return undefined;
  }

  const parts: unknown[] = [];

  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/$defs/")) {
    parts.push(definitions[schema.$ref.slice("#/$defs/".length)]);
  }

  if (isNonEmptyArray(schema.allOf)) {
    parts.push(...schema.allOf);
  }

  const own = isPropertyMap(schema.properties) ? schema.properties : undefined;

  if (parts.length === 0 && !own) {
    return undefined;
  }

  // No prototype, so that `Object.assign` copies a property called
  // `__proto__` instead of making it this object's prototype.
  const properties: Record<string, OpenApiSchema> = Object.create(null);
  const required = new Set<string>();

  for (const part of parts) {
    const flattened = flattenObject(
      part as OpenApiSchema,
      definitions,
      depth + 1,
    );

    if (!flattened) {
      return undefined;
    }

    Object.assign(properties, flattened.properties);

    for (const name of flattened.required) {
      required.add(name);
    }
  }

  // Merged last, as the most specific: a property the schema restates from
  // one it inherits keeps the schema's own declaration.
  Object.assign(properties, own);

  if (Array.isArray(schema.required)) {
    for (const name of schema.required as string[]) {
      required.add(name);
    }
  }

  return { properties, required };
};

/**
 * Whether an object takes keys besides those it names: `additionalProperties`
 * set to `true` or to a schema, on the schema itself or on the definition it
 * refers to. Left out, it is read as no, since documents leave it out where
 * they mean no such thing. `unevaluatedProperties` set either way says the
 * same where `additionalProperties` is left out, which would otherwise hold
 * those keys itself.
 *
 * Not looked for inside `allOf`, whose parts `flattenObject` merges: there
 * either keyword holds against every key the part does not name, the other
 * parts' included, and kept whole the body would be held to that.
 *
 * Keys declared by pattern or under a condition are `flattenObject`'s to find
 * (see `declaresKeysElsewhere`), `allOf` parts included: such a rule holds only
 * the keys it declares, not every key the part leaves unnamed, so a body kept
 * whole for one is held to what its document meant.
 */
const takesOtherKeys = (
  schema: OpenApiSchema,
  definitions: Record<string, OpenApiSchema>,
  depth = 0,
): boolean => {
  const { additionalProperties, unevaluatedProperties } = schema;

  if (
    opensObject(additionalProperties) ||
    (additionalProperties === undefined && opensObject(unevaluatedProperties))
  ) {
    return true;
  }

  const target =
    additionalProperties === undefined &&
    depth < 8 &&
    typeof schema.$ref === "string" &&
    schema.$ref.startsWith("#/$defs/")
      ? definitions[schema.$ref.slice("#/$defs/".length)]
      : undefined;

  return target ? takesOtherKeys(target, definitions, depth + 1) : false;
};

/**
 * Whether a schema takes `null` by its `type`, as an OpenAPI 3.0 `nullable:
 * true` comes to (see `normalize.ts`), or, where it has none, the definition
 * its `$ref` names does.
 */
const takesNull = (
  schema: OpenApiSchema,
  definitions: Record<string, OpenApiSchema>,
  depth = 0,
): boolean => {
  const { $ref, type } = schema;

  if (type !== undefined) {
    return type === "null" || (Array.isArray(type) && type.includes("null"));
  }

  const target =
    depth < 8 && typeof $ref === "string" && $ref.startsWith("#/$defs/")
      ? definitions[$ref.slice("#/$defs/".length)]
      : undefined;

  return target ? takesNull(target, definitions, depth + 1) : false;
};

/**
 * Whether a schema declares keys outside `properties`, which a flat argument
 * list has no place for: by pattern, in `patternProperties`, or under a
 * condition — in `then` or `else` beside an `if`, or in what a key brings with
 * it, under `dependentSchemas`, `dependentRequired` or draft-07's
 * `dependencies`, which holds either kind. A condition that only requires keys
 * the object names counts as well, and so does a `not`, which holds them to a
 * rule of its own, such as never sending two together: kept whole, the body is
 * still held to it. Flattened, a body that broke the rule was sent.
 */
const declaresKeysElsewhere = (schema: OpenApiSchema): boolean => {
  const dependents = [schema.dependencies, schema.dependentRequired].flatMap(
    (rules) => (isPropertyMap(rules) ? Object.values(rules) : []),
  );

  return (
    (isPropertyMap(schema.patternProperties) &&
      Object.keys(schema.patternProperties).length > 0) ||
    schema.if !== undefined ||
    schema.not !== undefined ||
    (isPropertyMap(schema.dependentSchemas) &&
      Object.keys(schema.dependentSchemas).length > 0) ||
    // A list that names no key requires nothing.
    dependents.some((entry) => !Array.isArray(entry) || entry.length > 0)
  );
};

/**
 * Whether a schema limits how many keys an object holds, with `minProperties`
 * above 0 or with `maxProperties`. Flattened, its keys are arguments beside
 * the parameters', where nothing counts them apart, so the limit was lost: a
 * `PATCH` body that must change at least one field was sent as `{}`
 * (fastmcp#753).
 */
const limitsKeyCount = (schema: OpenApiSchema): boolean =>
  (typeof schema.minProperties === "number" && schema.minProperties > 0) ||
  typeof schema.maxProperties === "number";

/**
 * Whether a schema holds the names of an object's keys to a rule, with
 * `propertyNames` set to `false` or to a schema that says anything; `true` and
 * `{}` admit every name. Flattened, the rule was lost: a name it admits beyond
 * the named properties had no argument to go in, and with `false`, which
 * admits none, a property was sent that the API refuses (fastmcp#773).
 */
const constrainsKeyNames = (schema: OpenApiSchema): boolean =>
  schema.propertyNames === false ||
  (isPropertyMap(schema.propertyNames) &&
    Object.keys(schema.propertyNames).length > 0);

/** `true` or a schema: what `additionalProperties` takes other keys with. */
const opensObject = (value: unknown): boolean =>
  value === true || (typeof value === "object" && value !== null);

const isNonEmptyArray = (value: unknown): value is unknown[] =>
  Array.isArray(value) && value.length > 0;

const isPropertyMap = (
  value: unknown,
): value is Record<string, OpenApiSchema> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * How a request body of `type` is encoded: as JSON, as a form, or as the text
 * of a text or XML type; or `undefined` for one this module cannot construct.
 *
 * Matched as RFC 9110 compares media types, in any case and without their
 * parameters. Compared as written, `Application/JSON` and
 * `application/x-www-form-urlencoded; charset=utf-8` were neither, and the
 * operation got no body argument. A range is not a type a request can be sent
 * as, so it is none of them, save for `text/*`, which any text is, and which
 * is sent as `text/plain` (see `sentAs`). Taken as text, `application/*+xml`
 * went out as the body's `Content-Type`, as `text/*` did.
 */
const bodyKind = (type: string): BodyEncoding["kind"] | undefined => {
  const essence = mediaTypeEssence(type);

  if (isJsonMediaType(type)) {
    return "json";
  }

  if (essence === "application/x-www-form-urlencoded") {
    return "form";
  }

  if (
    essence === "text/*" ||
    (!essence.includes("*") &&
      (essence.startsWith("text/") || essence.includes("xml")))
  ) {
    return "text";
  }

  return undefined;
};

/**
 * The fields of a form body whose `encoding` gives them a style other than
 * the default a field has without one (see `appendFormValue`).
 *
 * `delimited` holds those whose items are joined into one value, each with
 * its style: `form` with `explode: false`, joining them with commas, or
 * `spaceDelimited` or `pipeDelimited`. Without it, a field's array was
 * repeated and its object bracketed whatever the document said, so
 * `id: ["a,b", "c"]` went as `id=a%2Cb&id=c` to an API that reads
 * `id=a%2Cb,c`.
 *
 * `exploded` holds those in `form` style with `explode: true`, whose object
 * is a field per property, as it is in a query: `filter: { active: false }`
 * is `active=false`. Bracketed, it went as `filter[active]=false`, which an
 * API reading `active` never sees.
 *
 * Those are the defaults of an entry setting any of `style`, `explode` and
 * `allowReserved`, which OpenAPI 3.1.1 reads as a query parameter's. One
 * setting none describes its field by `contentType` instead, as OpenAPI 3.0.4
 * and 3.1.1 have it. `json` holds those whose `contentType` is JSON, whose
 * value is sent as JSON text: bracketed, `address: { city: "Oslo" }` went as
 * `address[city]=Oslo` to an API reading `address` as JSON. Any other keeps
 * the default.
 *
 * `deepObject` holds those in that style, whose object is bracketed as by
 * default but whose array of scalars is sent as `appendDeepObject` says, as
 * a query parameter's is: `expand[]=customer`, where it went as
 * `expand=customer`.
 */
const formFieldStyles = (
  encoding: unknown,
): {
  deepObject: string[];
  delimited: Record<string, string>;
  exploded: string[];
  json: string[];
} => {
  const deepObject: string[] = [];
  const delimited: Record<string, string> = {};
  const exploded: string[] = [];
  const json: string[] = [];

  if (!isPropertyMap(encoding)) {
    return { deepObject, delimited, exploded, json };
  }

  for (const [name, rule] of Object.entries(encoding)) {
    if (!isPropertyMap(rule)) {
      continue;
    }

    if (
      typeof rule.style !== "string" &&
      typeof rule.explode !== "boolean" &&
      typeof rule.allowReserved !== "boolean"
    ) {
      if (
        typeof rule.contentType === "string" &&
        isJsonMediaType(rule.contentType)
      ) {
        json.push(name);
      }

      continue;
    }

    const style: string = typeof rule.style === "string" ? rule.style : "form";
    const explode =
      typeof rule.explode === "boolean" ? rule.explode : style === "form";

    if (style === "deepObject") {
      deepObject.push(name);
    } else if (style === "form" && explode) {
      exploded.push(name);
    } else if (
      !explode &&
      (style === "form" ||
        style === "spaceDelimited" ||
        style === "pipeDelimited")
    ) {
      delimited[name] = style;
    }
  }

  return { deepObject, delimited, exploded, json };
};

/**
 * The JSON media type among `types`, the one that is exactly
 * `application/json` first; see `isJsonMediaType`.
 */
const findJsonMediaType = (types: string[]): string | undefined =>
  types.find((type) => mediaTypeEssence(type) === "application/json") ??
  types.find(isJsonMediaType);

/**
 * Whether a media type is JSON: `application/json`, or one with a `+json`
 * structured suffix, in any case and with any parameters. A range such as
 * `application/*+json` is not a type a value can be sent as.
 */
const isJsonMediaType = (type: string): boolean => {
  const essence = mediaTypeEssence(type);

  return (
    essence === "application/json" ||
    (essence.endsWith("+json") && !essence.includes("*"))
  );
};

/**
 * A media type without its parameters, in lower case: what RFC 9110 compares,
 * so `Application/JSON; charset=utf-8` is `application/json`.
 */
const mediaTypeEssence = (type: string): string =>
  type.split(";")[0].trim().toLowerCase();

/**
 * Whether a schema describes a JSON object, following `$ref`s and accepting a
 * composition whose branches all do.
 */
const resolvesToObject = (
  schema: OpenApiSchema | undefined,
  definitions: Record<string, OpenApiSchema>,
  depth = 0,
): boolean => {
  if (!schema || depth > 8) {
    return false;
  }

  if (typeof schema.$ref === "string" && schema.$ref.startsWith("#/$defs/")) {
    return resolvesToObject(
      definitions[schema.$ref.slice("#/$defs/".length)],
      definitions,
      depth + 1,
    );
  }

  for (const keyword of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = schema[keyword];

    if (Array.isArray(branches) && branches.length > 0) {
      return branches.every((branch) =>
        resolvesToObject(branch as OpenApiSchema, definitions, depth + 1),
      );
    }
  }

  return schema.type === "object" || schema.properties !== undefined;
};

/**
 * The media type a request body is sent as, of those its operation takes:
 * JSON first, then a form, then text; see `bodyKind`.
 */
const selectContentType = (available: string[]): string | undefined =>
  findJsonMediaType(available) ??
  available.find((type) => bodyKind(type) === "form") ??
  available.find((type) => bodyKind(type) === "text");

/**
 * The `Content-Type` a body of `type` is sent with: `type` as written, but
 * `text/*` as `text/plain`, a type it covers, since a range is not one a
 * request can be sent as.
 */
const sentAs = (type: string): string =>
  mediaTypeEssence(type) === "text/*"
    ? type.replace(/^\s*text\/\*/i, "text/plain")
    : type;
