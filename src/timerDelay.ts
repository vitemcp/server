/** The longest delay a timer keeps: 2³¹ − 1 ms, a little under 25 days. */
const MAX_TIMER_DELAY_MS = 2_147_483_647;

/**
 * A timeout or interval as a timer can take it.
 *
 * Node fires a timer set for longer than 2³¹ − 1 ms after 1 ms instead —
 * `Infinity` included — with only a `TimeoutOverflowWarning` to show for it,
 * and `AbortSignal.timeout()` throws for a delay past 2³² − 1 or one that is
 * not a whole number. So a tool declared with `timeoutMs: Infinity` timed out
 * on every call, and a fetch given that timeout failed before it was sent.
 *
 * Capped, a longer delay is as good as the one asked for: nothing in a server
 * waits 25 days. Rounded up, a computed one such as `(0.1 + 0.2) * 1000` —
 * 300.00000000000006 — is taken rather than refused, and never fires before
 * it is due.
 */
export const timerDelay = (ms: number): number =>
  Math.min(Math.ceil(ms), MAX_TIMER_DELAY_MS);

/**
 * A period for `setInterval`: `ms` as `timerDelay` takes it, or `fallback` for
 * one that is not a positive number. Node runs an interval of 0, less, or `NaN`
 * every millisecond, so a token store given 0 swept everything it held a
 * thousand times a second.
 */
export const intervalDelay = (
  ms: number | undefined,
  fallback: number,
): number => timerDelay(ms !== undefined && ms > 0 ? ms : fallback);
