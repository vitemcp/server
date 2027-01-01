import { setTimeout as delay } from "timers/promises";
import { expect, test } from "vitest";

import { intervalDelay, timerDelay } from "./timerDelay.js";

test.each([
  { expected: 50, ms: 50 },
  { expected: 2 ** 31 - 1, ms: 2 ** 31 - 1 },
  { expected: 2 ** 31 - 1, ms: 2 ** 31 },
  { expected: 2 ** 31 - 1, ms: 2 ** 32 },
  { expected: 2 ** 31 - 1, ms: Infinity },
  { expected: 301, ms: (0.1 + 0.2) * 1000 },
  { expected: 0, ms: -1 },
  { expected: 0, ms: -0.5 },
  { expected: 0, ms: -Infinity },
  { expected: 0, ms: Number.NaN },
])("takes $ms ms as $expected ms", ({ expected, ms }) => {
  expect(timerDelay(ms)).toBe(expected);
});

test("takes NaN ms as the fallback it is given", () => {
  expect(timerDelay(Number.NaN, 5000)).toBe(5000);
  expect(timerDelay(1500, 5000)).toBe(1500);
});

// `AbortSignal.timeout()` throws for each of these as they are (fastmcp#830).
test.each([-1, -0.5, -Infinity, Number.NaN])(
  "gives AbortSignal.timeout() a delay it takes for %s ms",
  (ms) => {
    expect(() => AbortSignal.timeout(timerDelay(ms, 100))).not.toThrow();
  },
);

// Left as they are, each of these fires a timer after 1 ms or has
// `AbortSignal.timeout()` throw.
test.each([Infinity, 2 ** 31, 2 ** 32, (0.1 + 0.2) * 1000])(
  "keeps a timer for %s ms from firing early",
  async (ms) => {
    let fired = false;
    const timer = setTimeout(() => {
      fired = true;
    }, timerDelay(ms));
    const signal = AbortSignal.timeout(timerDelay(ms));

    await delay(50);

    clearTimeout(timer);
    expect(fired).toBe(false);
    expect(signal.aborted).toBe(false);
  },
);

test.each([
  { expected: 50, ms: 50 },
  { expected: 1, ms: 0.5 },
  { expected: 2 ** 31 - 1, ms: Infinity },
  { expected: 60_000, ms: undefined },
  { expected: 60_000, ms: 0 },
  { expected: 60_000, ms: -1 },
  { expected: 60_000, ms: Number.NaN },
])("takes an interval of $ms ms as $expected ms", ({ expected, ms }) => {
  expect(intervalDelay(ms, 60_000)).toBe(expected);
});
