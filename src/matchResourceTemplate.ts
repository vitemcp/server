import { UriTemplate, type Variables } from "@modelcontextprotocol/server";

/** A query expression of a template, such as `{?status,limit}` or `{&page}`. */
const QUERY_EXPRESSION = /\{[?&]([^{}]*)\}/g;

/** What a template's fragment is: an expression's variables, or literal text. */
type Fragment = { literal: string } | { names: string[] };

/**
 * A URI template whose `match` is the one given. The SDK reads a URI with the
 * first template whose `match` answers, so this decides which one that is.
 */
export class MatchedUriTemplate extends UriTemplate {
  readonly #match: (uri: string) => null | Variables;

  constructor(template: string, match: (uri: string) => null | Variables) {
    super(template);
    this.#match = match;
  }

  override match(uri: string): null | Variables {
    return this.#match(uri);
  }
}

/** Whether `uri` reaches `template` with every argument the template requires. */
export const fullyMatches = (
  template: Parameters<typeof matchResourceTemplate>[0],
  uri: string,
): boolean => {
  const found = matchResourceTemplate(template, uri);

  return found !== null && found.missing === undefined;
};

/**
 * What `uri` holds for a resource template: the variables it matches, and a
 * `required` argument of the template it leaves out, if any.
 *
 * Matched as RFC 6570 expands a template, which leaves an undefined variable
 * of a query expression out: each variable of `{?status,limit}` may be left
 * out of the URI, and they may come in any order, among parameters the
 * template does not name. The SDK's matcher wanted every one of them, in the
 * template's order and alone, so `pets://list?status=sold` found nothing
 * behind `pets://list{?status,limit}`. As in the SDK's, a value is the text the
 * URI holds, percent-encoding and all.
 *
 * So is a fragment expression the template ends in, as in
 * `docs://{id}{?q}{#section}`, whose variables may be left out too. The SDK's
 * matcher read the fragment into the variable before it, so `docs://x#intro`
 * gave `id` as `x#intr` and `section` as `o`, and wanted the query, so
 * `docs://x` found nothing (fastmcp#823). As is a literal fragment after the
 * query expressions, as in `docs://{id}{?q}#public`.
 *
 * Only a template that ends in such expressions is matched so, and a URI with
 * a fragment only when the template has one. Any other is matched by the
 * SDK's rules.
 */
export const matchResourceTemplate = (
  template: {
    arguments?: ReadonlyArray<{ name: string; required?: boolean }>;
    uriTemplate: string;
  },
  uri: string,
): { missing?: string; variables: Variables } | null => {
  const split = splitTemplate(template.uriTemplate);
  const hash = uri.indexOf("#");

  if (!split || (hash !== -1 && !split.fragment)) {
    const variables = new UriTemplate(template.uriTemplate).match(uri);

    return variables && { variables };
  }

  const fragment = hash === -1 ? undefined : uri.slice(hash + 1);

  if (
    split.fragment &&
    "literal" in split.fragment &&
    fragment !== split.fragment.literal
  ) {
    return null;
  }

  const beforeFragment = hash === -1 ? uri : uri.slice(0, hash);
  // Without a query expression, a `?` is the path's to match.
  const separator = split.names.length > 0 ? beforeFragment.indexOf("?") : -1;
  const variables = new UriTemplate(split.path).match(
    separator === -1 ? beforeFragment : beforeFragment.slice(0, separator),
  );

  if (!variables) {
    return null;
  }

  if (separator !== -1) {
    for (const parameter of beforeFragment.slice(separator + 1).split("&")) {
      const equals = parameter.indexOf("=");
      const name = equals === -1 ? parameter : parameter.slice(0, equals);

      if (split.names.includes(name) && !Object.hasOwn(variables, name)) {
        variables[name] = equals === -1 ? "" : parameter.slice(equals + 1);
      }
    }
  }

  const fragmentNames =
    split.fragment && "names" in split.fragment ? split.fragment.names : [];

  if (fragment !== undefined && fragmentNames.length > 0) {
    // Values are joined with `,`, which a fragment's own text may hold too, so
    // the last variable takes what is left.
    const values = fragment.split(",");
    const last = fragmentNames.length - 1;

    for (const [index, name] of fragmentNames.entries()) {
      if (index < values.length && !Object.hasOwn(variables, name)) {
        variables[name] =
          index === last ? values.slice(index).join(",") : values[index];
      }
    }
  }

  // Only a query or fragment expression's variable can be left out, so an
  // argument the template has no such variable for is never missing.
  const optional = [...split.names, ...fragmentNames];
  const missing = template.arguments?.find(
    (argument) =>
      argument.required &&
      optional.includes(argument.name) &&
      !Object.hasOwn(variables, argument.name),
  );

  return { missing: missing?.name, variables };
};

/**
 * A template up to the query expressions it ends in, the variables those
 * name, and the fragment after them, if any: `pets://list{?status,limit}` is
 * `pets://list`, with `status` and `limit`; `docs://{id}{?q}{#section}` is
 * `docs://{id}`, with `q` and a fragment expression naming `section`; and
 * `docs://{id}{?q}#public` has the literal fragment `public`.
 *
 * Nothing for one with neither a query nor a fragment expression, with a query
 * or fragment of its own ahead of them, with anything else after them, or
 * whose variables carry a modifier, such as `{?list*}` or `{#q:3}`: the SDK's
 * rules match those.
 */
const splitTemplate = (
  template: string,
):
  | {
      fragment?: Fragment;
      names: string[];
      path: string;
    }
  | undefined => {
  const fragmentAt = template.search(/\{#[^{}]*\}$|#[^{}]*$/);
  const tail = fragmentAt === -1 ? "" : template.slice(fragmentAt);
  const fragment: Fragment | undefined = tail.startsWith("{#")
    ? {
        names: tail
          .slice(2, -1)
          .split(",")
          .map((name) => name.trim()),
      }
    : tail
      ? { literal: tail.slice(1) }
      : undefined;
  const rest = fragmentAt === -1 ? template : template.slice(0, fragmentAt);
  const start = rest.search(/\{[?&]/);

  // A literal fragment alone the SDK matches.
  if (start === -1 && !(fragment && "names" in fragment)) {
    return undefined;
  }

  const path = start === -1 ? rest : rest.slice(0, start);
  const expressions = start === -1 ? "" : rest.slice(start);
  const names = [...expressions.matchAll(QUERY_EXPRESSION)].flatMap(
    ([, list]) => list.split(",").map((name) => name.trim()),
  );
  const variables = [
    ...names,
    ...(fragment && "names" in fragment ? fragment.names : []),
  ];

  return /[?#]/.test(path) ||
    expressions.replaceAll(QUERY_EXPRESSION, "") !== "" ||
    !variables.every((name) => /^[\w.%]+$/.test(name))
    ? undefined
    : { fragment, names, path };
};
