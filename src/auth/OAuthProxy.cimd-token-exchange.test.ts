/**
 * Regression tests: a Client ID Metadata Document client must be resolvable on
 * every leg of the flow, not just at `authorize()`.
 *
 * The pre-patch behaviour was:
 *   - `authorize()` resolved a URL-formatted `client_id` through CIMD.
 *   - `exchangeAuthorizationCode()` looked the same `client_id` up with
 *     `getRegisteredClientByClientId()`, which only knows DCR-issued rows, and
 *     threw `invalid_client / Unknown client_id` for every CIMD client.
 *
 * The two legs therefore disagreed: consent succeeded and the exchange that
 * immediately followed could never complete. CIMD is enabled by default, so
 * this affected any native client using it — Claude Code among them, whose
 * document declares the portless loopback URIs RFC 8252 §7.3 describes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthorizationParams } from "./types.js";

import { OAuthProxy } from "./OAuthProxy.js";
import { issuerNamespace } from "./OAuthProxyStateStore.js";
import { PKCEUtils } from "./utils/pkce.js";
import { MemoryTokenStorage } from "./utils/tokenStore.js";

// `vi.mock` is hoisted above module initialisation, so the document the factory
// serves has to be hoisted with it.
const { CIMD_DOCUMENT, CLIENT_ID, served } = vi.hoisted(() => {
  const clientId = "https://client.example.com/metadata.json";

  return {
    CIMD_DOCUMENT: {
      client_id: clientId,
      client_name: "Test Native Client",
      grant_types: ["authorization_code", "refresh_token"],
      // Mirrors Claude Code's published document: portless loopback redirects.
      redirect_uris: ["http://localhost/callback", "http://127.0.0.1/callback"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    },
    CLIENT_ID: clientId,
    // Overrides for tests that need the document to change under the proxy.
    served: {
      cacheControl: undefined as string | undefined,
      document: undefined as Record<string, unknown> | undefined,
      // How the host fails to serve the document, when it does.
      failure: undefined as
        | { breaksOff: true }
        | { error: Error }
        | { statusCode: number }
        | undefined,
    },
  };
});

// The resolver fetches through undici's `request` with an SSRF-safe dispatcher
// (a real server is not reachable from a test: the guard refuses loopback), so
// the document is served at that boundary.
vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();

  return {
    ...actual,
    request: vi.fn(async (url: unknown) => {
      if (String(url) !== CLIENT_ID) {
        throw new Error(`unexpected request: ${String(url)}`);
      }

      const { failure } = served;

      if (failure && "error" in failure) {
        throw failure.error;
      }

      const { Readable } = await import("node:stream");
      const document = Buffer.from(
        JSON.stringify(served.document ?? CIMD_DOCUMENT),
      );

      return {
        body:
          failure && "breaksOff" in failure
            ? Readable.from(
                (async function* () {
                  yield document.subarray(0, 10);
                  throw new Error("other side closed");
                })(),
              )
            : Readable.from([document]),
        headers: {
          ...(served.cacheControl
            ? { "cache-control": served.cacheControl }
            : {}),
          "content-type": "application/json",
        },
        statusCode:
          failure && "statusCode" in failure ? failure.statusCode : 200,
      };
    }),
  };
});

/** The ephemeral port a native client binds at run time. */
const EPHEMERAL_REDIRECT = "http://localhost:52430/callback";

const baseConfig = {
  baseUrl: "http://localhost:4200",
  consentRequired: false,
  redirectPath: "/oauth/callback",
  upstreamAuthorizationEndpoint: "https://provider.com/oauth/authorize",
  upstreamClientId: "upstream-id",
  upstreamClientSecret: "upstream-secret",
  upstreamTokenEndpoint: "https://provider.com/oauth/token",
};

const buildAuthParams = (redirectUri: string): AuthorizationParams => ({
  client_id: CLIENT_ID,
  code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  code_challenge_method: "S256",
  redirect_uri: redirectUri,
  response_type: "code",
  scope: "openid",
  state: "state-123",
});

describe("OAuthProxy CIMD client resolution across legs", () => {
  let proxy: OAuthProxy;

  beforeEach(() => {
    served.cacheControl = undefined;
    served.document = undefined;
    proxy = new OAuthProxy({ ...baseConfig, encryptionKey: false });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    proxy.destroy();
  });

  it("authorizes a portless CIMD declaration against an ephemeral port (RFC 8252 §7.3)", async () => {
    await expect(
      proxy.authorize(buildAuthParams(EPHEMERAL_REDIRECT)),
    ).resolves.toBeDefined();
  });

  it("still rejects a redirect_uri the document does not declare", async () => {
    await expect(
      proxy.authorize(buildAuthParams("http://evil.attacker.com/steal")),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("does not reject a CIMD client at the token endpoint as an unknown client", async () => {
    await proxy.authorize(buildAuthParams(EPHEMERAL_REDIRECT));

    // A bogus code: the exchange must fail on the CODE, not on the client.
    // Before the fix this threw invalid_client / "Unknown client_id", so the
    // exchange could never be reached at all.
    await expect(
      proxy.exchangeAuthorizationCode({
        client_id: CLIENT_ID,
        code: "not-a-real-code",
        code_verifier: "a".repeat(64),
        grant_type: "authorization_code",
        redirect_uri: EPHEMERAL_REDIRECT,
      }),
    ).rejects.toMatchObject({ code: "invalid_grant" });
  });

  it('advertises "none" as a token endpoint auth method when CIMD is enabled', () => {
    expect(
      proxy.getAuthorizationServerMetadata().tokenEndpointAuthMethodsSupported,
    ).toContain("none");
  });

  it('still advertises "none" when CIMD is disabled, for public DCR clients', () => {
    // A DCR client may register with token_endpoint_auth_method "none": it is
    // issued no secret and authenticates the exchange with S256 PKCE.
    const dcrOnly = new OAuthProxy({
      ...baseConfig,
      clientIdMetadata: { enabled: false },
      encryptionKey: false,
    });

    try {
      expect(
        dcrOnly.getAuthorizationServerMetadata()
          .tokenEndpointAuthMethodsSupported,
      ).toContain("none");
    } finally {
      dcrOnly.destroy();
    }
  });

  it("keeps rejecting a genuinely unknown client_id at the token endpoint", async () => {
    await expect(
      proxy.exchangeAuthorizationCode({
        client_id: "never-registered",
        code: "not-a-real-code",
        code_verifier: "a".repeat(64),
        grant_type: "authorization_code",
        redirect_uri: EPHEMERAL_REDIRECT,
      }),
    ).rejects.toMatchObject({ code: "invalid_client" });
  });

  /**
   * The proxy serves a metadata document client with no secret, so it cannot
   * authenticate one whose document asks for `private_key_jwt`. Let through,
   * that client would go without the authentication it asked for, so both
   * legs refuse it (CIMD draft §5).
   */
  it("refuses a client whose document rules out auth method none, on both legs", async () => {
    served.document = {
      ...CIMD_DOCUMENT,
      jwks_uri: "https://client.example.com/jwks.json",
      token_endpoint_auth_method: "private_key_jwt",
    };

    await expect(
      proxy.authorize(buildAuthParams(EPHEMERAL_REDIRECT)),
    ).rejects.toMatchObject({ code: "invalid_client" });
    await expect(
      proxy.exchangeAuthorizationCode({
        client_id: CLIENT_ID,
        code: "not-a-real-code",
        code_verifier: "a".repeat(64),
        grant_type: "authorization_code",
        redirect_uri: EPHEMERAL_REDIRECT,
      }),
    ).rejects.toMatchObject({ code: "invalid_client" });
  });

  /**
   * Drive a whole authorization: authorize, then hand the upstream callback
   * back. The upstream token endpoint is stubbed, so this exercises the
   * callback leg — where the transaction's concrete callback URL is checked
   * against what the client declares — rather than stopping at authorize().
   */
  const roundTrip = async (redirectUri: string): Promise<Response> => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              access_token: "upstream-access-token",
              expires_in: 3600,
              refresh_token: "upstream-refresh-token",
              scope: "openid",
              token_type: "Bearer",
            }),
            {
              headers: { "content-type": "application/json" },
              status: 200,
            },
          ),
      ),
    );

    const authorizeResponse = await proxy.authorize(
      buildAuthParams(redirectUri),
    );
    const upstreamUrl = new URL(
      authorizeResponse.headers.get("location") as string,
    );
    const state = upstreamUrl.searchParams.get("state") as string;

    return await proxy.handleCallback(
      new Request(
        `${baseConfig.baseUrl}${baseConfig.redirectPath}?code=upstream-code&state=${state}`,
      ),
    );
  };

  it("completes the round trip to the ephemeral port the client bound", async () => {
    const callback = await roundTrip(EPHEMERAL_REDIRECT);
    const location = new URL(callback.headers.get("location") as string);

    expect(location.origin).toBe("http://localhost:52430");
    expect(location.pathname).toBe("/callback");
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  /**
   * A native client binds a fresh ephemeral port on every run, so the second
   * login of the same client presents a port the first one never used. Both
   * legs have to agree about it: resolving the document once and remembering
   * the first port makes authorize() pass and the callback fail.
   */
  it("completes the round trip again on a different ephemeral port", async () => {
    await roundTrip(EPHEMERAL_REDIRECT);

    const callback = await roundTrip("http://localhost:61234/callback");
    const location = new URL(callback.headers.get("location") as string);

    expect(location.origin).toBe("http://localhost:61234");
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  /**
   * RFC 8252 §7.3 makes no exception for a declared port. GitHub Copilot CLI
   * declares 33418, the port it prefers, and signs in on another when that one
   * is taken; matching a declared port exactly refused it at authorize().
   */
  it("completes the round trip on a port other than the one declared", async () => {
    served.document = {
      ...CIMD_DOCUMENT,
      redirect_uris: ["http://127.0.0.1:33418/"],
    };

    const callback = await roundTrip("http://127.0.0.1:60692/");
    const location = new URL(callback.headers.get("location") as string);

    expect(location.origin).toBe("http://127.0.0.1:60692");
    expect(location.searchParams.get("code")).toBeTruthy();
  });

  /**
   * Removing a redirect URI from the document is how a CIMD client revokes it.
   * That only works if the document is read again rather than frozen into the
   * registered-client store on first resolve.
   */
  it("stops accepting a redirect URI the document no longer declares", async () => {
    // `no-store` so the resolver's cache does not stand in for the store.
    served.cacheControl = "no-store";

    await expect(
      proxy.authorize(buildAuthParams(EPHEMERAL_REDIRECT)),
    ).resolves.toBeDefined();

    // The loopback callback is withdrawn; the document itself stays valid, so
    // the rejection has to come from the redirect_uri check.
    served.document = {
      ...CIMD_DOCUMENT,
      redirect_uris: ["http://localhost/other"],
    };

    await expect(
      proxy.authorize(buildAuthParams(EPHEMERAL_REDIRECT)),
    ).rejects.toMatchObject({ code: "invalid_request" });
  });
});

/**
 * A document that could not be read for now says nothing of the client. It was
 * answered `invalid_client`, on which a client drops its tokens and sends its
 * user through sign-in again, over a blip at a host neither it nor the proxy
 * runs (fastmcp#775).
 */
describe("OAuthProxy with a CIMD document that cannot be read for now", () => {
  let proxy: OAuthProxy;

  beforeEach(() => {
    // Read on every leg, so that a failure is not hidden by the cache.
    served.cacheControl = "no-store";
    served.document = undefined;
    served.failure = undefined;
    vi.stubGlobal("fetch", async () =>
      Response.json({
        access_token: "upstream-access-token",
        expires_in: 3600,
        refresh_token: "upstream-refresh-token",
        token_type: "Bearer",
      }),
    );
    proxy = new OAuthProxy({ ...baseConfig, encryptionKey: false });
  });

  afterEach(() => {
    served.cacheControl = undefined;
    served.failure = undefined;
    vi.unstubAllGlobals();
    proxy.destroy();
  });

  /** The callback that ends an authorization the client started. */
  const authorize = async (pkce: { challenge: string }) => {
    const authorization = await proxy.authorize({
      ...buildAuthParams(EPHEMERAL_REDIRECT),
      code_challenge: pkce.challenge,
    });
    const state = new URL(
      authorization.headers.get("location")!,
    ).searchParams.get("state")!;

    return new Request(
      `${baseConfig.baseUrl}${baseConfig.redirectPath}?code=upstream-code&state=${state}`,
    );
  };

  /** Signs the client in, and returns a refresh of the tokens it got. */
  const signIn = async () => {
    const pkce = PKCEUtils.generatePair("S256");
    const callback = await proxy.handleCallback(await authorize(pkce));
    const tokens = await proxy.exchangeAuthorizationCode({
      client_id: CLIENT_ID,
      code: new URL(callback.headers.get("location")!).searchParams.get(
        "code",
      )!,
      code_verifier: pkce.verifier,
      grant_type: "authorization_code",
      redirect_uri: EPHEMERAL_REDIRECT,
    });

    return () =>
      proxy.exchangeRefreshToken({
        client_id: CLIENT_ID,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
      });
  };

  const unavailable = {
    code: "server_error",
    description: "Client metadata document could not be fetched",
  };

  it.each([
    ["cannot be reached", { error: new Error("connect ECONNREFUSED") }],
    [
      "takes too long",
      { error: new DOMException("The operation timed out.", "TimeoutError") },
    ],
    ["breaks off its answer", { breaksOff: true as const }],
    ["answers 408", { statusCode: 408 }],
    ["answers 429", { statusCode: 429 }],
    ["answers 503", { statusCode: 503 }],
  ])(
    "answers a refresh with server_error while the host %s, and refreshes once it is back",
    async (_, failure) => {
      const refresh = await signIn();

      served.failure = failure;
      await expect(refresh()).rejects.toMatchObject(unavailable);

      served.failure = undefined;
      await expect(refresh()).resolves.toMatchObject({
        access_token: expect.any(String),
      });
    },
  );

  it.each([
    ["answers 404", { statusCode: 404 }],
    ["redirects", { statusCode: 302 }],
  ])("still answers invalid_client when the host %s", async (_, failure) => {
    const refresh = await signIn();

    served.failure = failure;
    await expect(refresh()).rejects.toMatchObject({ code: "invalid_client" });
  });

  it("answers server_error at authorize() and at the callback while the host cannot be reached", async () => {
    const callback = await authorize(PKCEUtils.generatePair("S256"));

    served.failure = { error: new Error("connect ECONNREFUSED") };

    await expect(
      proxy.authorize(buildAuthParams(EPHEMERAL_REDIRECT)),
    ).rejects.toMatchObject(unavailable);
    // Not "Transaction callback URL is not registered".
    await expect(proxy.handleCallback(callback)).rejects.toMatchObject(
      unavailable,
    );
  });
});

/**
 * A CIMD client is a public client: it holds no secret, and its identity is a
 * URL anyone can name. PKCE is then the only thing binding an authorization
 * code to whoever asked for it — so a flow that carried none, which the proxy
 * used to complete, handed tokens to anyone holding the code and the public
 * `client_id`.
 */
describe("OAuthProxy requires S256 PKCE of CIMD clients", () => {
  let proxy: OAuthProxy;

  beforeEach(() => {
    served.cacheControl = undefined;
    served.document = undefined;
    proxy = new OAuthProxy({ ...baseConfig, encryptionKey: false });
  });

  afterEach(() => {
    proxy.destroy();
  });

  it("refuses an authorization request that carries no code_challenge", async () => {
    await expect(
      proxy.authorize({
        ...buildAuthParams(EPHEMERAL_REDIRECT),
        code_challenge: undefined,
        code_challenge_method: undefined,
      }),
    ).rejects.toMatchObject({
      code: "invalid_request",
      description: expect.stringContaining("code_challenge is required"),
    });
  });

  it("refuses `plain` even where allowPlainPkce permits it", async () => {
    // The stricter rule has to come from the client being CIMD, not from the
    // configuration: `allowPlainPkce` exists for clients that cannot hash,
    // and one that publishes a metadata document is not among them.
    const lenient = new OAuthProxy({
      ...baseConfig,
      allowPlainPkce: true,
      encryptionKey: false,
    });

    try {
      await expect(
        lenient.authorize({
          ...buildAuthParams(EPHEMERAL_REDIRECT),
          code_challenge: "a-verifier-doubling-as-its-own-challenge",
          code_challenge_method: "plain",
        }),
      ).rejects.toMatchObject({
        code: "invalid_request",
        description: expect.stringContaining("must be S256"),
      });
    } finally {
      lenient.destroy();
    }
  });

  it("still lets a DCR client authorize without PKCE", async () => {
    const redirectUri = "http://localhost:3000/callback";
    const registration = await proxy.registerClient({
      redirect_uris: [redirectUri],
    });

    await expect(
      proxy.authorize({
        client_id: registration.client_id,
        redirect_uri: redirectUri,
        response_type: "code",
        state: "state-123",
      }),
    ).resolves.toBeDefined();
  });

  it("refuses to redeem a code issued to a CIMD client without PKCE", async () => {
    // Codes are persisted, so one can outlive the rules it was issued under:
    // minted before an upgrade, or by an instance sharing this storage that
    // has not been upgraded yet.
    const tokenStorage = new MemoryTokenStorage();
    const sharing = new OAuthProxy({
      ...baseConfig,
      encryptionKey: false,
      tokenStorage,
    });

    try {
      await tokenStorage.save(
        `code:${issuerNamespace("https://provider.com")}:unbound-code`,
        {
          clientId: CLIENT_ID,
          code: "unbound-code",
          codeChallenge: "",
          codeChallengeMethod: "",
          createdAt: new Date(),
          expiresAt: new Date(Date.now() + 60_000),
          transactionId: "transaction",
          upstreamTokens: {
            accessToken: "upstream-access-token",
            expiresIn: 3600,
            issuedAt: new Date(),
            scope: ["openid"],
            tokenType: "Bearer",
          },
        },
        60,
      );

      await expect(
        sharing.exchangeAuthorizationCode({
          client_id: CLIENT_ID,
          code: "unbound-code",
          grant_type: "authorization_code",
          redirect_uri: EPHEMERAL_REDIRECT,
        }),
      ).rejects.toMatchObject({
        code: "invalid_grant",
        description: expect.stringContaining("PKCE is required"),
      });
    } finally {
      sharing.destroy();
      tokenStorage.destroy();
    }
  });
});
