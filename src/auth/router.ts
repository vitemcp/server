/** OAuth proxy HTTP routes, as a Hono router. */
import { Hono } from "hono";

import type { OAuthProxy } from "./OAuthProxy.js";

/** Bodies larger than this are rejected before parsing (DoS guard). */
export const OAUTH_PROXY_MAX_BODY_SIZE = 1024 * 1024;

type OAuthErrorish = {
  statusCode?: number;
  toJSON?: () => unknown;
};

/**
 * The answer to an error: an OAuth error the proxy raised as its JSON and
 * status, and anything else as the bare `fallback` code.
 */
const errorResponse = (error: unknown, fallback = "invalid_request") => {
  const err = error as OAuthErrorish;
  return {
    body: err.toJSON?.() ?? { error: fallback },
    status: (err.statusCode ?? 400) as 400,
  };
};

/**
 * The answer to an error from `callback` or `consent`, the routes the user's
 * browser lands on. An OAuth error the proxy raised — an expired state, a code
 * the provider refused — is sent as its JSON and status, where it used to
 * become a bare 500. Anything else is rethrown, to be logged and answered as
 * the failure of the server it is rather than as a fault in the request.
 */
const browserErrorResponse = (error: unknown) => {
  if (typeof (error as null | OAuthErrorish)?.toJSON !== "function") {
    throw error;
  }

  return errorResponse(error);
};

/**
 * Reads a body under a hard cap, enforced *while* reading — measuring after
 * buffering would let a client push arbitrary bytes into memory.
 *
 * Returns `null` when the body is too large, aborted, or unreadable.
 */
const readCappedBody = async (request: Request): Promise<null | string> => {
  const declared = request.headers.get("content-length");

  if (declared && Number(declared) > OAUTH_PROXY_MAX_BODY_SIZE) {
    return null;
  }

  if (!request.body) {
    try {
      const text = await request.text();
      return text.length > OAUTH_PROXY_MAX_BODY_SIZE ? null : text;
    } catch {
      return null;
    }
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();

      if (done) {
        break;
      }

      size += value.byteLength;

      if (size > OAUTH_PROXY_MAX_BODY_SIZE) {
        await reader.cancel().catch(() => {});
        return null;
      }

      chunks.push(value);
    }
  } catch {
    // Aborted or errored mid-body: settle rather than leaving it pending.
    return null;
  }

  return Buffer.concat(chunks).toString("utf8");
};

const readJsonBody = async (request: Request): Promise<null | unknown> => {
  const text = await readCappedBody(request);

  if (text === null) {
    return null;
  }

  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

const tooLarge = {
  error: "invalid_request",
  error_description: `Request body exceeds ${OAUTH_PROXY_MAX_BODY_SIZE / (1024 * 1024)} MiB`,
};

/**
 * RFC 6749 §5.1 mandates these on token endpoint responses, and RFC 7591
 * §3.2.1 on a registration response carrying `client_secret`: without them a
 * CDN, a forward proxy or the browser is free to retain the credential.
 *
 * Applied to every response from those two endpoints, error paths included —
 * an error is exactly the response an intermediary is most likely to consider
 * cacheable, and the endpoint should not vary in cacheability by outcome.
 * `authorize`, `callback` and `consent` are left alone: they redirect, and
 * carry no credential in the body.
 */
const noStore = {
  "Cache-Control": "no-store",
  Pragma: "no-cache",
};

/**
 * RFC 6749 §5.2: a client authentication failure is a 401 when the client
 * tried the Authorization header, and RFC 9110 §15.5.2 requires every 401 to
 * carry a challenge. Sent for every `invalid_client` from the token endpoint,
 * which the spec allows, so the status does not depend on where the
 * credentials were.
 */
const invalidClientHeaders = {
  ...noStore,
  "WWW-Authenticate": 'Basic realm="oauth", charset="UTF-8"',
};

/**
 * RFC 6749 §2.3.1: `client_id:client_secret`, each form-urlencoded, then
 * base64. Returns `null` for a header that does not decode to that shape.
 */
const parseBasicCredentials = (
  authorization: string,
): { clientId: string; clientSecret: string } | null => {
  const decoded = Buffer.from(authorization.slice(6).trim(), "base64").toString(
    "utf8",
  );
  const separator = decoded.indexOf(":");

  if (separator <= 0) {
    return null;
  }

  try {
    return {
      clientId: decodeURIComponent(decoded.slice(0, separator)),
      clientSecret: decodeURIComponent(decoded.slice(separator + 1)),
    };
  } catch {
    return null;
  }
};

/**
 * RFC 8414 / 9728 metadata is snake_case on the wire; config is camelCase.
 * Top-level keys only — nested values are caller-defined payloads.
 */
const toSnakeCase = (value: unknown): unknown => {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return value;
  }

  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>).map(([k, v]) => [
      k.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase(),
      v,
    ]),
  );
};

export type OAuthRouterOptions = {
  authorizationServer?: unknown;
  /** Path prefix the server is mounted under, e.g. "/issuer1". */
  basePath?: string;
  /** MCP endpoint path, e.g. "/mcp". */
  endpoint?: string;
  protectedResource?: unknown;
  /** Optional: discovery metadata can be served without a proxy. */
  proxy?: OAuthProxy;
};

export const createOAuthRouter = (options: OAuthRouterOptions): Hono => {
  const app = new Hono();
  const { proxy } = options;

  const basePath = options.basePath ?? "";
  const endpoint = options.endpoint ?? "";

  // RFC 8414 §3 / 9728 §3: exact routes, not wildcards — an unrelated suffix
  // must 404 rather than serve metadata.
  const serve = (path: string, body: unknown) =>
    app.get(path, (c) => c.json(body as never));

  if (options.authorizationServer) {
    // Issuer-scoped: under a base path, the bare root is not valid.
    serve(
      `/.well-known/oauth-authorization-server${basePath}`,
      toSnakeCase(options.authorizationServer),
    );
  }

  if (options.protectedResource) {
    const body = toSnakeCase(options.protectedResource);
    const scoped = `/.well-known/oauth-protected-resource${basePath}${endpoint}`;

    // Sub-path takes priority; root stays as the documented fallback.
    serve(scoped, body);

    if (scoped !== "/.well-known/oauth-protected-resource") {
      serve("/.well-known/oauth-protected-resource", body);
    }
  }

  if (!proxy) {
    return app;
  }

  // RFC 7591 Dynamic Client Registration.
  app.post(`${basePath}/oauth/register`, async (c) => {
    const body = await readJsonBody(c.req.raw);

    if (body === null) {
      return c.json(tooLarge, 400, noStore);
    }

    try {
      return c.json(await proxy.registerClient(body as never), 201, noStore);
    } catch (error) {
      const { body: errBody, status } = errorResponse(error);
      return c.json(errBody as never, status, noStore);
    }
  });

  app.get(`${basePath}/oauth/authorize`, async (c) => {
    try {
      const params = Object.fromEntries(
        new URL(c.req.url).searchParams.entries(),
      );
      // The request goes too: it carries the consent cookie this browser
      // already holds, if any.
      return await proxy.authorize(params as never, c.req.raw);
    } catch (error) {
      const { body, status } = errorResponse(error);
      return c.json(body as never, status);
    }
  });

  app.post(`${basePath}/oauth/token`, async (c) => {
    const raw = c.req.raw;
    const text = await readCappedBody(raw);

    if (text === null) {
      return c.json(tooLarge, 400, noStore);
    }

    try {
      const params = Object.fromEntries(new URLSearchParams(text).entries());

      // RFC 6749 §2.3.1: credentials may arrive via HTTP Basic instead of the
      // body. The proxy verifies whichever was sent.
      const authHeader = raw.headers.get("authorization");

      if (authHeader?.toLowerCase().startsWith("basic ")) {
        const credentials = parseBasicCredentials(authHeader);

        if (!credentials) {
          return c.json(
            {
              error: "invalid_client",
              error_description: "Malformed Basic Authorization header",
            },
            401,
            invalidClientHeaders,
          );
        }

        // RFC 6749 §2.3: one authentication method per request. Merging the
        // two used to let the body supply a client_id the header's secret
        // was then tried against.
        if (params.client_secret !== undefined) {
          return c.json(
            {
              error: "invalid_request",
              error_description:
                "Send client credentials in the Authorization header or the request body, not both",
            },
            400,
            noStore,
          );
        }

        if (
          params.client_id !== undefined &&
          params.client_id !== credentials.clientId
        ) {
          return c.json(
            {
              error: "invalid_request",
              error_description:
                "client_id in the request body does not match the Authorization header",
            },
            400,
            noStore,
          );
        }

        params.client_id = credentials.clientId;
        params.client_secret = credentials.clientSecret;
      }

      const result =
        params.grant_type === "refresh_token"
          ? await proxy.exchangeRefreshToken(params as never)
          : await proxy.exchangeAuthorizationCode(params as never);

      return c.json(result as never, 200, noStore);
    } catch (error) {
      // Whatever is wrong with the request is thrown as an OAuth error.
      // Anything else, such as an upstream that cannot be reached or answers
      // with a page that is not JSON, is not the client's doing, which
      // `invalid_request` told it it was (fastmcp#778).
      const { body, status } = errorResponse(error, "server_error");

      if ((body as { error?: unknown }).error === "invalid_client") {
        return c.json(body as never, 401, invalidClientHeaders);
      }

      return c.json(body as never, status, noStore);
    }
  });

  // Where the provider sends the user back: the path the proxy hands it as the
  // `redirect_uri`, which is `/oauth/callback` unless `redirectPath` says
  // otherwise. A fixed route here 404ed any other path the proxy was set to use.
  app.get(`${basePath}${proxy.getRedirectPath()}`, async (c) => {
    try {
      return await proxy.handleCallback(c.req.raw);
    } catch (error) {
      const { body, status } = browserErrorResponse(error);
      return c.json(body as never, status);
    }
  });

  app.all(`${basePath}/oauth/consent`, async (c) => {
    try {
      return await proxy.handleConsent(c.req.raw);
    } catch (error) {
      const { body, status } = browserErrorResponse(error);
      return c.json(body as never, status);
    }
  });

  return app;
};
