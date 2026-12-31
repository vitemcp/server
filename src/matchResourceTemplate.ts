import { UriTemplate, type Variables } from "@modelcontextprotocol/server";

/** A query expression of a template, such as `{?status,limit}` or `{&page}`. */
const QUERY_EXPRESSION = /\{[?&]([^{}]*)\}/g;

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
 * Only a template that ends in its query expressions is matched so, and only
 * a URI without a fragment. Any other is matched by the SDK's rules.
 */
export const matchResourceTemplate = (
  template: {
    arguments?: ReadonlyArray<{ name: string; required?: boolean }>;
    uriTemplate: string;
  },
  uri: string,
): { missing?: string; variables: Variables } | null => {
  const query = splitQuery(template.uriTemplate);

  if (!query || uri.includes("#")) {
    const variables = new UriTemplate(template.uriTemplate).match(uri);

    return variables && { variables };
  }

  const separator = uri.indexOf("?");
  const variables = new UriTemplate(query.path).match(
    separator === -1 ? uri : uri.slice(0, separator),
  );

  if (!variables) {
    return null;
  }

  if (separator !== -1) {
    for (const parameter of uri.slice(separator + 1).split("&")) {
      const equals = parameter.indexOf("=");
      const name = equals === -1 ? parameter : parameter.slice(0, equals);

      if (query.names.includes(name) && !Object.hasOwn(variables, name)) {
        variables[name] = equals === -1 ? "" : parameter.slice(equals + 1);
      }
    }
  }

  // Only a query expression's variable can be left out, so an argument the
  // template has no such variable for is never missing.
  const missing = template.arguments?.find(
    (argument) =>
      argument.required &&
      query.names.includes(argument.name) &&
      !Object.hasOwn(variables, argument.name),
  );

  return { missing: missing?.name, variables };
};

/**
 * A template up to the query expressions it ends in, and the variables those
 * name: `pets://list{?status,limit}` is `pets://list`, with `status` and
 * `limit`. Nothing for one with none, with a query of its own ahead of them,
 * with anything after them, or whose variables carry a modifier, such as
 * `{?list*}` or `{?q:3}`: the SDK's rules match those.
 */
const splitQuery = (
  template: string,
): { names: string[]; path: string } | undefined => {
  const start = template.search(/\{[?&]/);

  if (start === -1) {
    return undefined;
  }

  const path = template.slice(0, start);
  const expressions = template.slice(start);
  const names = [...expressions.matchAll(QUERY_EXPRESSION)].flatMap(
    ([, list]) => list.split(",").map((name) => name.trim()),
  );

  return path.includes("?") ||
    expressions.replaceAll(QUERY_EXPRESSION, "") !== "" ||
    !names.every((name) => /^[\w.%]+$/.test(name))
    ? undefined
    : { names, path };
};
