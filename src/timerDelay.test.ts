import { setTimeout as delay } from "timers/promises";
import { expect, test } from "vitest";

import { timerDelay } from "./timerDelay.js";

test.each([
  { expected: 50, ms: 50 },
  { expected: 2 ** 31 - 1, ms: 2 ** 31 - 1 },
  { expected: 2 ** 31 - 1, ms: 2 ** 31 },
  { expected: 2 ** 31 - 1, ms: 2 ** 32 },
  { expected: 2 ** 31 - 1, ms: Infinity },
  { expected: 301, ms: (0.1 + 0.2) * 1000 },
])("takes $ms ms as $expected ms", ({ expected, ms }) => {
  expect(timerDelay(ms)).toBe(expected);
});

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
