import { describe, expect, it } from "vitest";

import { losesIntegerDigits } from "./losesIntegerDigits.js";

describe("losesIntegerDigits", () => {
  it.each([
    '{"id":1234567890123456789}',
    '{"id":-1234567890123456789}',
    // 2^53 + 1, the first integer a number cannot hold.
    "[9007199254740993]",
    // Exact, but written back as `1e+21`.
    "[1000000000000000000000]",
    '{"note":"say \\"hi\\" \\\\","id":1234567890123456789}',
  ])("is true for %s", (json) => {
    expect(losesIntegerDigits(json)).toBe(true);
  });

  it.each([
    '{"id":42}',
    // 2^53 - 1, the largest integer a number holds exactly.
    "[9007199254740991]",
    "[-9007199254740991]",
    "[1234567890123456]",
    "[10000000000000000]",
    // Inside a string, as a key or a value, or after an escaped quote.
    '{"1234567890123456789":"1234567890123456789"}',
    '{"note":"\\"1234567890123456789"}',
    '{"note":"\\u00221234567890123456789"}',
    // A fraction or an exponent is not checked.
    "[1.2345678901234567, 0.10000000000000000, 12345678901234567e2]",
  ])("is false for %s", (json) => {
    expect(losesIntegerDigits(json)).toBe(false);
  });
});
