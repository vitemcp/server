import { afterEach, describe, expect, it } from "vitest";

import type { FakeAuthorizationServer } from "./fakeAuthorizationServer.js";
import type { TokenVerificationResult } from "./types.js";

import { startFakeAuthorizationServer } from "./fakeAuthorizationServer.js";
import { OAuthProxy } from "./OAuthProxy.js";
import { PKCEUtils } from "./utils/pkce.js";

/**
 * `tokenVerifier` against a real authorization server: every access token the
 * upstream issues — on the code exchange, and on each refresh — goes through
 * it before the proxy stores it or a client sees it.
 *
 * The option used to be accepted and never called, so a server that set it to
 * refuse a token issued that token anyway.
 */
describe("OAuthProxy tokenVerifier", () => {
  const CALLBACK = "https://client.example.com/callback";

  let upstream: FakeAuthorizationServer | undefined;
  let proxy: OAuthProxy | undefined;

  afterEach(async () => {
    proxy?.destroy();
    proxy = undefined;
    await upstream?.close();
    upstream = undefined;
  });

  /** A verifier that accepts what `accept` does, recording every token. */
  const verifier = (
    accept: (index: number) => boolean,
    rejection: Omit<TokenVerificationResult, "valid"> = {},
  ) => {
    const seen: string[] = [];

    return {
      seen,
      verify: async (token: string): Promise<TokenVerificationResult> => {
        seen.push(token);

        return accept(seen.length - 1)
          ? { valid: true }
          : { ...rejection, valid: false };
      },
    };
  };

  const start = async (overrides: Record<string, unknown>) => {
    upstream = await startFakeAuthorizationServer();
    proxy = new OAuthProxy({
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      baseUrl: "http://localhost:4200",
      consentRequired: false,
      upstreamAuthorizationEndpoint: upstream.authorizationEndpoint,
      upstreamClientId: "proxy-client-id",
      upstreamClientSecret: "proxy-client-secret",
      upstreamIssuer: upstream.issuer,
      upstreamTokenEndpoint: upstream.tokenEndpoint,
      ...overrides,
    });

    return proxy;
  };

  /** Walks authorize -> upstream -> callback. */
  const authorize = async (proxy: OAuthProxy) => {
    const pkce = PKCEUtils.generatePair("S256");
    const client = await proxy.registerClient({ redirect_uris: [CALLBACK] });
    const authorization = await proxy.authorize({
      client_id: client.client_id,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      response_type: "code",
      scope: "read",
    });
    const atUpstream = await fetch(authorization.headers.get("Location")!, {
      redirect: "manual",
    });
    const callback = await proxy.handleCallback(
      new Request(atUpstream.headers.get("location")!),
    );

    return { callback, client, pkce };
  };

  /** Walks authorize -> upstream -> callback, and redeems the code. */
  const signIn = async (proxy: OAuthProxy) => {
    const { callback, client, pkce } = await authorize(proxy);
    const tokens = await proxy.exchangeAuthorizationCode({
      client_id: client.client_id,
      client_secret: client.client_secret,
      code: new URL(callback.headers.get("Location")!).searchParams.get(
        "code",
      )!,
      code_verifier: pkce.verifier,
      grant_type: "authorization_code",
      redirect_uri: CALLBACK,
    });

    return { client, tokens };
  };

  const refresh = (
    proxy: OAuthProxy,
    { client, tokens }: Awaited<ReturnType<typeof signIn>>,
  ) =>
    proxy.exchangeRefreshToken({
      client_id: client.client_id,
      client_secret: client.client_secret,
      grant_type: "refresh_token",
      refresh_token: tokens.refresh_token!,
    });

  it.each([
    ["swap", true],
    ["passthrough", false],
  ])(
    "verifies the upstream's access token on sign-in and on refresh, in %s mode",
    async (_, enableTokenSwap) => {
      const tokenVerifier = verifier(() => true);
      const proxy = await start({ enableTokenSwap, tokenVerifier });

      await refresh(proxy, await signIn(proxy));

      // The fake server's own tokens, one per grant — not the proxy's.
      expect(tokenVerifier.seen).toHaveLength(2);
      expect(new Set(tokenVerifier.seen).size).toBe(2);
      expect(tokenVerifier.seen).toEqual([
        expect.stringMatching(/^access-/),
        expect.stringMatching(/^access-/),
      ]);
    },
  );

  it("refuses the sign-in when the verifier rejects the token", async () => {
    const proxy = await start({
      tokenVerifier: verifier(() => false, { error: "aud is not this-api" }),
    });

    const { callback } = await authorize(proxy);
    const location = new URL(callback.headers.get("Location")!);

    // RFC 6749 §4.1.2.1: an authorization response refuses with
    // `access_denied`, and reaches the client as its code would have; in the
    // browser, it left the client waiting (fastmcp#701). The verifier's reason
    // stays on the server.
    expect(callback.status).toBe(302);
    expect(location.origin + location.pathname).toBe(CALLBACK);
    expect(location.searchParams.has("code")).toBe(false);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("error_description")).toBe(
      "Upstream access token failed verification",
    );
  });

  it.each([
    ["swap", true],
    ["passthrough", false],
  ])(
    "refuses a refresh whose new token the verifier rejects, in %s mode",
    async (_, enableTokenSwap) => {
      const proxy = await start({
        enableTokenSwap,
        tokenVerifier: verifier((index) => index === 0),
      });

      // RFC 6749 §5.2: a token response refuses with `invalid_grant`.
      await expect(refresh(proxy, await signIn(proxy))).rejects.toMatchObject({
        code: "invalid_grant",
        description: "Upstream access token failed verification",
      });
    },
  );
});
