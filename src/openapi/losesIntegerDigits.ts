/**
 * Whether parsing `json` and writing it back would spell one of its integers
 * differently, as it would most 64-bit IDs. A JavaScript number holds an
 * integer exactly only up to 2^53, so `1234567890123456789` comes back as
 * `1234567890123456800`, which names another record or none.
 *
 * `json` is valid JSON, having been parsed already. Digits inside a string do
 * not count, and a number written with a fraction or an exponent is not
 * checked.
 */
export const losesIntegerDigits = (json: string): boolean => {
  // 2^53 has 16 digits, so an integer with fewer is always exact.
  if (!/\d{16}/.test(json)) {
    return false;
  }

  let inString = false;

  // An escape is matched whole, so an escaped quote does not end its string.
  for (const [token] of json.matchAll(
    /\\.|"|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?/gi,
  )) {
    if (token === '"') {
      inString = !inString;
    } else if (
      !inString &&
      /^-?\d{16,}$/.test(token) &&
      String(Number(token)) !== token
    ) {
      return true;
    }
  }

  return false;
};
