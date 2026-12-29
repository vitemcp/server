/**
 * Regular expressions in a schema, as AJV compiles them.
 *
 * AJV compiles a schema's regular expressions with the `u` flag, as the MCP
 * SDK client does when it checks a tool's result against the output schema it
 * was listed with, and that flag refuses an escape that is not needed, as in
 * `^\d{2}\:\d{2}$`. Written so by hand, or by a library, as Zod 3 writes
 * `startsWith("https://")` as `^https\:\/\/`, such a pattern made the client
 * throw on every call to the tool (fastmcp#745, fastmcp#767).
 */

/** Keywords holding instance data rather than sub-schemas. */
const DATA_KEYWORDS = new Set([
  "const",
  "default",
  "enum",
  "example",
  "examples",
]);

/** Keywords holding a map of names to sub-schemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  "$defs",
  "definitions",
  "dependencies",
  "dependentSchemas",
  "patternProperties",
  "properties",
]);

/**
 * `pattern` as a regular expression AJV compiles: as written when it is one,
 * without its unneeded escapes when that makes it one, and otherwise
 * `undefined`, so that it is left out. One written for another language, such
 * as one starting with Python's `(?i)`, has no such form.
 */
export const toUnicodePattern = (pattern: string): string | undefined => {
  if (compilesAsUnicode(pattern)) {
    return pattern;
  }

  const unescaped = removeUnneededEscapes(pattern);

  return compilesAsUnicode(unescaped) ? unescaped : undefined;
};

/**
 * `patternProperties` with each key as AJV compiles it (see
 * `toUnicodePattern`), or as it was when every key already compiles.
 *
 * A key that has no such form could have matched any name, so it becomes
 * `.*` with no rule of its own: left out, the names it was there to admit were
 * refused by an `additionalProperties: false` beside it. Two keys that become
 * one keep both their rules.
 */
export const toUnicodePatternProperties = (
  patternProperties: Record<string, unknown>,
): Record<string, unknown> => {
  const keys = Object.keys(patternProperties);

  if (keys.every((key) => compilesAsUnicode(key))) {
    return patternProperties;
  }

  const rules = new Map<string, unknown>();

  for (const [key, rule] of Object.entries(patternProperties)) {
    const unicodeKey = toUnicodePattern(key);
    const name = unicodeKey ?? ".*";
    const kept = unicodeKey === undefined ? {} : rule;

    rules.set(
      name,
      rules.has(name) ? { allOf: [rules.get(name), kept] } : kept,
    );
  }

  return Object.fromEntries(rules);
};

/**
 * `schema` with the regular expressions in it and in every schema it holds as
 * AJV compiles them (see `toUnicodePattern` and `toUnicodePatternProperties`).
 * What is unchanged is returned as it was.
 *
 * What instance data holds, under `const`, `default`, `enum` or an example, is
 * not a schema, and is left alone.
 */
export const withUnicodePatterns = <T>(schema: T): T =>
  rewritePatterns(schema, false) as T;

const rewritePatterns = (value: unknown, isSchemaMap: boolean): unknown => {
  if (Array.isArray(value)) {
    const entries = value.map((entry) => rewritePatterns(entry, false));

    return entries.some((entry, index) => entry !== value[index])
      ? entries
      : value;
  }

  if (!value || typeof value !== "object") {
    return value;
  }

  let changed = false;

  const entries = Object.entries(value).map(([key, entry]) => {
    const rewritten = isSchemaMap
      ? rewritePatterns(entry, false)
      : DATA_KEYWORDS.has(key)
        ? entry
        : rewritePatterns(entry, SCHEMA_MAP_KEYWORDS.has(key));

    changed ||= rewritten !== entry;

    return [key, rewritten] as const;
  });

  const node = (changed ? Object.fromEntries(entries) : value) as Record<
    string,
    unknown
  >;

  return isSchemaMap ? node : withUnicodePattern(node);
};

/** One schema, with its own `pattern` and `patternProperties` keys rewritten. */
const withUnicodePattern = (
  schema: Record<string, unknown>,
): Record<string, unknown> => {
  let result = schema;

  if (typeof schema.pattern === "string") {
    const pattern = toUnicodePattern(schema.pattern);

    if (pattern !== schema.pattern) {
      result = { ...result };

      if (pattern === undefined) {
        delete result.pattern;
      } else {
        result.pattern = pattern;
      }
    }
  }

  const { patternProperties } = result;

  if (
    patternProperties &&
    typeof patternProperties === "object" &&
    !Array.isArray(patternProperties)
  ) {
    const rewritten = toUnicodePatternProperties(
      patternProperties as Record<string, unknown>,
    );

    if (rewritten !== patternProperties) {
      result = { ...result, patternProperties: rewritten };
    }
  }

  return result;
};

const compilesAsUnicode = (pattern: string): boolean => {
  try {
    new RegExp(pattern, "u");

    return true;
  } catch {
    return false;
  }
};

/**
 * Removes the backslash from punctuation that means nothing special, which
 * does not change what the pattern matches. Letters and digits keep theirs:
 * they are classes such as `\d`, back-references, or another language's
 * syntax, such as Python's `\Z`. A hyphen keeps its backslash inside a class,
 * where it could otherwise form a range.
 */
const removeUnneededEscapes = (pattern: string): string => {
  let inClass = false;

  return pattern.replace(/\\(.)|[[\]]/gsu, (token, escaped?: string) => {
    if (escaped === undefined) {
      inClass = token === "[";

      return token;
    }

    const isNeeded =
      /[\dA-Za-z^$\\.*+?()[\]{}|/]/u.test(escaped) ||
      (inClass && escaped === "-");

    return isNeeded ? token : escaped;
  });
};
