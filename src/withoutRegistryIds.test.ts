import type { JsonSchema } from "xsschema";

import { expect, test } from "vitest";

import { withoutRegistryIds } from "./withoutRegistryIds.js";

const tagged = { id: "Tag", type: "string" };
const plain = { type: "string" };

test("drops the id Zod before 4.4 writes beside a definition and at the root", () => {
  // As Zod 4.3 writes `z.object({ shipTo: address }).meta({ id: "Order" })`.
  const address = {
    properties: { city: { type: "string" } },
    required: ["city"],
    type: "object",
  };
  const order = {
    $schema: "https://json-schema.org/draft/2020-12/schema",
    properties: { shipTo: { $ref: "#/$defs/Address" } },
    required: ["shipTo"],
    type: "object",
  };

  expect(
    withoutRegistryIds({
      ...order,
      $defs: { Address: { ...address, id: "Address" } },
      id: "Order",
    } as JsonSchema),
  ).toEqual({ ...order, $defs: { Address: address } });
});

test.each<[string, (schema: object) => unknown]>([
  ["additionalProperties", (schema) => schema],
  ["allOf", (schema) => [schema]],
  ["anyOf", (schema) => [schema, { type: "null" }]],
  ["contains", (schema) => schema],
  ["else", (schema) => schema],
  ["if", (schema) => schema],
  ["items", (schema) => schema],
  ["items", (schema) => [schema]],
  ["not", (schema) => schema],
  ["oneOf", (schema) => [schema]],
  ["prefixItems", (schema) => [schema]],
  ["propertyNames", (schema) => schema],
  ["then", (schema) => schema],
  ["unevaluatedProperties", (schema) => schema],
  ["$defs", (schema) => ({ Tag: schema })],
  ["definitions", (schema) => ({ Tag: schema })],
  ["dependencies", (schema) => ({ a: schema, b: ["a"] })],
  ["dependentSchemas", (schema) => ({ a: schema })],
  ["patternProperties", (schema) => ({ "^x-": schema })],
  ["properties", (schema) => ({ tag: schema })],
])("drops an id under %s", (keyword, place) => {
  expect(
    withoutRegistryIds({ [keyword]: place(tagged) } as JsonSchema),
  ).toEqual({ [keyword]: place(plain) });
});

test("keeps a property called id, and an id in the values a schema describes", () => {
  const schema = {
    const: { id: "w1" },
    default: { id: "w1" },
    enum: [{ id: "w1" }],
    examples: [{ id: "w1" }],
    properties: { id: { type: "string" } },
    required: ["id"],
    type: "object",
  } as JsonSchema;

  expect(withoutRegistryIds(schema)).toBe(schema);
});

test("leaves the schema it is given as it was", () => {
  const schema = { $defs: { Tag: tagged }, id: "Root", type: "object" };
  const before = structuredClone(schema);

  withoutRegistryIds(schema as JsonSchema);

  expect(schema).toEqual(before);
});
