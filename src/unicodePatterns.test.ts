import { describe, expect, it } from "vitest";

import { withUnicodePatterns } from "./unicodePatterns.js";

describe("withUnicodePatterns", () => {
  it("takes the backslash off punctuation that needs none, in a pattern and a patternProperties key", () => {
    expect(
      withUnicodePatterns({
        patternProperties: { "^x\\-": { pattern: "^\\d{2}\\:\\d{2}$" } },
        properties: {
          time: { pattern: "^\\d{2}\\:\\d{2}$", type: "string" },
        },
        type: "object",
      }),
    ).toEqual({
      patternProperties: { "^x-": { pattern: "^\\d{2}:\\d{2}$" } },
      properties: { time: { pattern: "^\\d{2}:\\d{2}$", type: "string" } },
      type: "object",
    });
  });

  // A key left out would leave the names it admitted to an
  // `additionalProperties: false` beside it.
  it("leaves out a pattern that no form of compiles, and admits any name for such a key", () => {
    expect(
      withUnicodePatterns({
        additionalProperties: false,
        patternProperties: {
          "(?i)^x-": { type: "string" },
          "^y": { type: "number" },
        },
        properties: { id: { pattern: "^[\\w-:]+$", type: "string" } },
        type: "object",
      }),
    ).toEqual({
      additionalProperties: false,
      patternProperties: { ".*": {}, "^y": { type: "number" } },
      properties: { id: { type: "string" } },
      type: "object",
    });
  });

  it("keeps both rules of two keys that become one", () => {
    expect(
      withUnicodePatterns({
        patternProperties: {
          "^x-": { maxLength: 9 },
          "^x\\-": { type: "string" },
        },
      }),
    ).toEqual({
      patternProperties: {
        "^x-": { allOf: [{ maxLength: 9 }, { type: "string" }] },
      },
    });
  });

  it("leaves instance data and the names in a schema map alone", () => {
    const schema = {
      default: { pattern: "a\\:b" },
      examples: [{ pattern: "a\\:b" }],
      properties: { pattern: { const: "a\\:b", pattern: "a\\:b" } },
    };

    expect(withUnicodePatterns(schema)).toEqual({
      default: { pattern: "a\\:b" },
      examples: [{ pattern: "a\\:b" }],
      properties: { pattern: { const: "a\\:b", pattern: "a:b" } },
    });
  });

  it("returns a schema it has nothing to change in as it was", () => {
    const schema = {
      items: [{ pattern: "^a$" }],
      patternProperties: { "^x-": { type: "string" } },
      properties: { a: { pattern: "^\\d+$" } },
    };

    expect(withUnicodePatterns(schema)).toBe(schema);
  });
});
