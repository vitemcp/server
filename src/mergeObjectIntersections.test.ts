import type { JsonSchema } from "xsschema";

import { describe, expect, it } from "vitest";
import { z } from "zod";

import { mergeObjectIntersections } from "./mergeObjectIntersections.js";

const string: JsonSchema = { type: "string" };
const number: JsonSchema = { type: "number" };

/** An object closed to `properties`, requiring every one of them. */
const closed = (properties: Record<string, JsonSchema>): JsonSchema => ({
  additionalProperties: false,
  properties,
  required: Object.keys(properties),
  type: "object",
});

describe("mergeObjectIntersections", () => {
  it("merges an intersection of closed objects into one closed object", () => {
    expect(
      mergeObjectIntersections({
        $schema: "https://json-schema.org/draft/2020-12/schema",
        allOf: [closed({ a: string }), closed({ b: number })],
        description: "Both halves",
      }),
    ).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      additionalProperties: false,
      description: "Both halves",
      properties: { a: string, b: number },
      required: ["a", "b"],
      type: "object",
    });
  });

  it("merges Zod's output, requiring only what an operand required", () => {
    const schema = z
      .object({ a: z.string() })
      .and(z.object({ b: z.number().optional() }))
      .and(z.object({ c: z.boolean() }));

    expect(
      mergeObjectIntersections(
        z.toJSONSchema(schema, { io: "output" }) as JsonSchema,
      ),
    ).toEqual({
      $schema: "https://json-schema.org/draft/2020-12/schema",
      additionalProperties: false,
      properties: { a: string, b: number, c: { type: "boolean" } },
      required: ["a", "c"],
      type: "object",
    });
  });

  it("leaves the merged object open when an operand is", () => {
    // A key the open operand lets through reaches the result.
    const merged = mergeObjectIntersections({
      allOf: [
        closed({ a: string }),
        { additionalProperties: {}, properties: { b: number }, type: "object" },
      ],
    });

    expect(merged).toEqual({
      properties: { a: string, b: number },
      required: ["a"],
      type: "object",
    });
  });

  it("returns the schema itself when no operand is closed", () => {
    const schema: JsonSchema = {
      allOf: [
        { properties: { a: string }, type: "object" },
        { properties: { b: number }, type: "object" },
      ],
    };

    expect(mergeObjectIntersections(schema)).toBe(schema);
  });

  it.each<[string, JsonSchema]>([
    ["is a reference", { $ref: "#/$defs/B" }],
    [
      "has a rest schema",
      { ...closed({ b: number }), additionalProperties: string },
    ],
    [
      "is a record",
      { additionalProperties: string, propertyNames: string, type: "object" },
    ],
    [
      "composes its own",
      { ...closed({ b: number }), anyOf: [{ required: ["b"] }] },
    ],
  ])("leaves the intersection alone when an operand %s", (_, operand) => {
    const schema: JsonSchema = { allOf: [closed({ a: string }), operand] };

    expect(mergeObjectIntersections(schema)).toBe(schema);
  });

  it("declares a property both operands declare alike once", () => {
    expect(
      mergeObjectIntersections({
        allOf: [closed({ a: string }), closed({ a: string, b: number })],
      }),
    ).toEqual(closed({ a: string, b: number }));
  });

  it("requires a property declared differently to match both declarations", () => {
    const nonEmpty: JsonSchema = { minLength: 1, type: "string" };

    expect(
      mergeObjectIntersections({
        allOf: [closed({ a: string }), closed({ a: nonEmpty })],
      }),
    ).toEqual(closed({ a: { allOf: [string, nonEmpty] } }));
  });

  it("merges the objects a property declares differently, too", () => {
    expect(
      mergeObjectIntersections({
        allOf: [
          closed({ x: closed({ s: string }) }),
          closed({ x: closed({ t: number }) }),
        ],
      }),
    ).toEqual(closed({ x: closed({ s: string, t: number }) }));
  });

  it("merges an intersection nested in another", () => {
    expect(
      mergeObjectIntersections({
        allOf: [
          { allOf: [closed({ a: string }), closed({ b: number })] },
          closed({ c: string }),
        ],
      }),
    ).toEqual(closed({ a: string, b: number, c: string }));
  });

  it("merges intersections wherever a subschema can be", () => {
    const intersection = {
      allOf: [closed({ a: string }), closed({ b: number })],
    };
    const merged = closed({ a: string, b: number });

    expect(
      mergeObjectIntersections({
        $defs: { Pair: intersection },
        anyOf: [intersection, { type: "null" }],
        properties: {
          list: { items: intersection, type: "array" },
          map: { additionalProperties: intersection, type: "object" },
          pair: intersection,
        },
        type: "object",
      }),
    ).toEqual({
      $defs: { Pair: merged },
      anyOf: [merged, { type: "null" }],
      properties: {
        list: { items: merged, type: "array" },
        map: { additionalProperties: merged, type: "object" },
        pair: merged,
      },
      type: "object",
    });
  });

  it("leaves data that looks like a schema as written", () => {
    const first = {
      additionalProperties: false,
      properties: { a: { type: "string" } },
      type: "object",
    };
    const second = {
      additionalProperties: false,
      properties: { b: { type: "number" } },
      type: "object",
    };
    const data = { allOf: [first, second] };
    const schema: JsonSchema = {
      const: data,
      default: data,
      enum: [data],
      examples: [data],
    };

    expect(mergeObjectIntersections(schema)).toBe(schema);
  });
});
