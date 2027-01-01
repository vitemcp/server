/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from "vitest";

import { OAuthProxy } from "./OAuthProxy.js";
import { PKCEUtils } from "./utils/pkce.js";

/**
 * A refresh request the proxy will send upstream, in either mode: a code
 * exchange hands the client its refresh token, and binds it to the client.
 * That is `refreshToken` itself in passthrough mode, and a token of the
 * proxy's own in swap mode, where `refreshToken` stays with the proxy. No
 * upstream call is made, so `fetch` can be mocked to fail first.
 */
const issueRefreshRequest = async (proxy: OAuthProxy, refreshToken: string) => {
  const redirectUri = "http://localhost:3000/callback";
  const dcr = await proxy.registerClient({ redirect_uris: [redirectUri] });
  const pkce = PKCEUtils.generatePair("S256");
  const transaction = await (proxy as any).createTransaction({
    client_id: dcr.client_id,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    redirect_uri: redirectUri,
    response_type: "code",
  });
  const code = await (proxy as any).generateAuthorizationCode(transaction, {
    accessToken: "upstream-access-token",
    expiresIn: 3600,
    issuedAt: new Date(),
    refreshToken,
    scope: [],
    tokenType: "Bearer",
  });

  const tokens = await proxy.exchangeAuthorizationCode({
    client_id: dcr.client_id,
    client_secret: dcr.client_secret,
    code,
    code_verifier: pkce.verifier,
    grant_type: "authorization_code",
    redirect_uri: redirectUri,
  });

  return {
    client_id: dcr.client_id,
    client_secret: dcr.client_secret,
    grant_type: "refresh_token" as const,
    refresh_token: tokens.refresh_token!,
  };
};

/**
 * The request a provider sends the user back to the proxy with, for an
 * authorization started there. Handling it exchanges the code upstream.
 */
const upstreamCallback = async (proxy: OAuthProxy): Promise<Request> => {
  const dcr = await proxy.registerClient({
    redirect_uris: ["http://localhost:3000/callback"],
  });
  const authorization = await proxy.authorize({
    client_id: dcr.client_id,
    redirect_uri: "http://localhost:3000/callback",
    response_type: "code",
    state: "client-state",
  });
  const state = new URL(
    authorization.headers.get("Location")!,
  ).searchParams.get("state")!;

  return new Request(
    `https://proxy.example.com/oauth/callback?code=upstream-code&state=${encodeURIComponent(state)}`,
  );
};

describe("OAuthProxy - Token Response Parsing", () => {
  const baseConfig = {
    baseUrl: "https://proxy.example.com",
    consentRequired: false,
    upstreamAuthorizationEndpoint: "https://provider.com/oauth/authorize",
    upstreamClientId: "upstream-client-id",
    upstreamClientSecret: "upstream-client-secret",
    upstreamTokenEndpoint: "https://provider.com/oauth/token",
  };

  describe("parseTokenResponse", () => {
    it("should parse JSON token response (standard OAuth providers)", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "test_access_token",
          expires_in: 3600,
          id_token: "test_id_token",
          refresh_token: "test_refresh_token",
          scope: "read write",
          token_type: "Bearer",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("test_access_token");
      expect(tokens.expires_in).toBe(3600);
      expect(tokens.id_token).toBe("test_id_token");
      expect(tokens.refresh_token).toBe("test_refresh_token");
      expect(tokens.scope).toBe("read write");
      expect(tokens.token_type).toBe("Bearer");

      proxy.destroy();
    });

    it("should parse URL-encoded token response (GitHub Apps format)", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=ghu_redacted&expires_in=28800&refresh_token=ghr_redacted&refresh_token_expires_in=15724800&scope=&token_type=bearer",
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("ghu_redacted");
      expect(tokens.expires_in).toBe(28800);
      expect(tokens.refresh_token).toBe("ghr_redacted");
      expect(tokens.scope).toBeUndefined(); // Empty string is treated as undefined
      expect(tokens.token_type).toBe("bearer");

      proxy.destroy();
    });

    it.each([
      {
        body: (scope: string) =>
          JSON.stringify({
            access_token: "gho_x",
            scope,
            token_type: "bearer",
          }),
        contentType: "application/json",
      },
      {
        body: (scope: string) =>
          new URLSearchParams({
            access_token: "gho_x",
            scope,
            token_type: "bearer",
          }).toString(),
        contentType: "application/x-www-form-urlencoded",
      },
    ])(
      "should split the comma-separated scopes of a GitHub $contentType token response",
      async ({ body, contentType }) => {
        const proxy = new OAuthProxy({
          ...baseConfig,
          upstreamTokenEndpoint: "https://github.com/login/oauth/access_token",
        });

        for (const scope of ["read:user,user:email", "read:user, user:email"]) {
          const tokens = await (proxy as any).parseTokenResponse(
            new Response(body(scope), {
              headers: { "Content-Type": contentType },
            }),
          );

          expect(tokens.scope).toBe("read:user user:email");
        }

        proxy.destroy();
      },
    );

    // GitHub Enterprise Server and a `ghe.com` subdomain have the endpoint on a
    // host of their own, and list the scopes they grant as github.com does.
    it.each([
      "https://github.example.com/login/oauth/access_token",
      "https://octocorp.ghe.com/login/oauth/access_token",
    ])(
      "should split the comma-separated scopes of GitHub Enterprise at %s",
      async (upstreamTokenEndpoint) => {
        const proxy = new OAuthProxy({ ...baseConfig, upstreamTokenEndpoint });

        const tokens = await (proxy as any).parseTokenResponse(
          new Response(
            JSON.stringify({
              access_token: "gho_x",
              scope: "read:user,user:email",
              token_type: "bearer",
            }),
            { headers: { "Content-Type": "application/json" } },
          ),
        );

        expect(tokens.scope).toBe("read:user user:email");

        proxy.destroy();
      },
    );

    it("should keep a comma inside a scope from a provider other than GitHub", async () => {
      // RFC 6749 §3.3 allows one; only GitHub uses it as a separator.
      const proxy = new OAuthProxy(baseConfig);

      const tokens = await (proxy as any).parseTokenResponse(
        new Response("access_token=x&scope=literal%2Cscope&token_type=bearer", {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
        }),
      );

      expect(tokens.scope).toBe("literal,scope");

      proxy.destroy();
    });

    // GitHub's name for what Keycloak sends as `refresh_expires_in`, the one
    // the rest of the proxy reads.
    it.each([
      {
        body: JSON.stringify({
          access_token: "ghu_x",
          refresh_token: "ghr_x",
          refresh_token_expires_in: 15724800,
          token_type: "bearer",
        }),
        contentType: "application/json",
      },
      {
        body: new URLSearchParams({
          access_token: "ghu_x",
          refresh_token: "ghr_x",
          refresh_token_expires_in: "15724800",
          token_type: "bearer",
        }).toString(),
        contentType: "application/x-www-form-urlencoded",
      },
    ])(
      "should read how long the refresh token lasts from a GitHub $contentType token response",
      async ({ body, contentType }) => {
        const proxy = new OAuthProxy(baseConfig);

        const tokens = await (proxy as any).parseTokenResponse(
          new Response(body, { headers: { "Content-Type": contentType } }),
        );

        expect(tokens.refresh_expires_in).toBe(15724800);
        expect(tokens).not.toHaveProperty("refresh_token_expires_in");

        proxy.destroy();
      },
    );

    it("should prefer refresh_expires_in when a token response sends both names", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const tokens = await (proxy as any).parseTokenResponse(
        new Response(
          JSON.stringify({
            access_token: "x",
            refresh_expires_in: 1800,
            refresh_token_expires_in: 15724800,
          }),
          { headers: { "Content-Type": "application/json" } },
        ),
      );

      expect(tokens.refresh_expires_in).toBe(1800);

      proxy.destroy();
    });

    // Keycloak sends 0 for an offline token, which lasts until it goes unused
    // for the realm's idle timeout rather than for a set time.
    it.each([
      [
        "a JSON number",
        JSON.stringify({ access_token: "x", refresh_expires_in: 0 }),
        "application/json",
      ],
      [
        "a JSON string",
        JSON.stringify({ access_token: "x", refresh_expires_in: "0" }),
        "application/json",
      ],
      [
        "a form value",
        "access_token=x&refresh_expires_in=0",
        "application/x-www-form-urlencoded",
      ],
    ])(
      "should read a refresh_expires_in of 0 as %s, as Keycloak sends for an offline token, as no lifetime given",
      async (_label, body, contentType) => {
        const proxy = new OAuthProxy(baseConfig);

        const tokens = await (proxy as any).parseTokenResponse(
          new Response(body, { headers: { "Content-Type": contentType } }),
        );

        expect(tokens.access_token).toBe("x");
        expect(tokens.refresh_expires_in).toBeUndefined();

        proxy.destroy();
      },
    );

    it("should still refuse a negative refresh_expires_in", async () => {
      const proxy = new OAuthProxy(baseConfig);

      await expect(
        (proxy as any).parseTokenResponse(
          new Response(
            JSON.stringify({ access_token: "x", refresh_expires_in: -1 }),
            { headers: { "Content-Type": "application/json" } },
          ),
        ),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should handle URL-encoded response without optional fields", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=ghu_test&token_type=bearer",
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("ghu_test");
      expect(tokens.token_type).toBe("bearer");
      expect(tokens.expires_in).toBeUndefined();
      expect(tokens.refresh_token).toBeUndefined();
      expect(tokens.scope).toBeUndefined();
      expect(tokens.id_token).toBeUndefined();

      proxy.destroy();
    });

    it("should fallback to JSON when Content-Type is missing", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "test_token",
          expires_in: 3600,
          token_type: "Bearer",
        }),
        {
          status: 200,
          // No Content-Type header
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("test_token");
      expect(tokens.expires_in).toBe(3600);
      expect(tokens.token_type).toBe("Bearer");

      proxy.destroy();
    });

    it("should handle Content-Type with charset parameter", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=test&expires_in=3600&token_type=bearer",
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
          },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("test");
      expect(tokens.expires_in).toBe(3600);
      expect(tokens.token_type).toBe("bearer");

      proxy.destroy();
    });

    it("should parse expires_in as number from URL-encoded format", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=test&expires_in=28800&token_type=bearer",
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.expires_in).toBe(28800);
      expect(typeof tokens.expires_in).toBe("number");

      proxy.destroy();
    });

    it("should handle URL-encoded response with empty scope", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=test&scope=&token_type=bearer",
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("test");
      expect(tokens.scope).toBeUndefined(); // Empty string is treated as undefined
      expect(tokens.token_type).toBe("bearer");

      proxy.destroy();
    });

    it("should handle JSON response with all optional fields present", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "access_123",
          expires_in: 7200,
          id_token: "id_token_xyz",
          refresh_token: "refresh_456",
          scope: "openid profile email",
          token_type: "Bearer",
        }),
        {
          headers: { "Content-Type": "application/json; charset=utf-8" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("access_123");
      expect(tokens.expires_in).toBe(7200);
      expect(tokens.id_token).toBe("id_token_xyz");
      expect(tokens.refresh_token).toBe("refresh_456");
      expect(tokens.scope).toBe("openid profile email");
      expect(tokens.token_type).toBe("Bearer");

      proxy.destroy();
    });

    it("should throw validation error for missing access_token in JSON", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          expires_in: 3600,
          token_type: "Bearer",
          // missing access_token
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should throw validation error for invalid expires_in type in URL-encoded", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=test&expires_in=invalid&token_type=bearer",
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          status: 200,
        },
      );

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should throw validation error for negative expires_in", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "test",
          expires_in: -100,
          token_type: "Bearer",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should throw validation error for missing access_token in URL-encoded", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response("expires_in=3600&token_type=bearer", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        status: 200,
      });

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should throw validation error for non-integer expires_in", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "test",
          expires_in: 3600.5, // float instead of integer
          token_type: "Bearer",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should throw validation error for zero expires_in", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "test",
          expires_in: 0, // zero is not positive
          token_type: "Bearer",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should handle URL-encoded response with id_token", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=test&id_token=eyJhbGc&expires_in=3600&token_type=bearer",
        {
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("test");
      expect(tokens.id_token).toBe("eyJhbGc");
      expect(tokens.expires_in).toBe(3600);
      expect(tokens.token_type).toBe("bearer");

      proxy.destroy();
    });

    it("should handle JSON response with only required field", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: "minimal_token",
          // all other fields optional
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("minimal_token");
      expect(tokens.expires_in).toBeUndefined();
      expect(tokens.id_token).toBeUndefined();
      expect(tokens.refresh_token).toBeUndefined();
      expect(tokens.scope).toBeUndefined();
      expect(tokens.token_type).toBeUndefined();

      proxy.destroy();
    });

    it("should throw validation error for wrong type of access_token", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({
          access_token: 12345, // number instead of string
          token_type: "Bearer",
        }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      await expect(
        (proxy as any).parseTokenResponse(mockResponse),
      ).rejects.toThrow();

      proxy.destroy();
    });

    it("should handle mixed case Content-Type header", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        "access_token=test&expires_in=3600&token_type=bearer",
        {
          headers: {
            "Content-Type": "Application/X-Www-Form-Urlencoded",
          },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("test");
      expect(tokens.expires_in).toBe(3600);

      proxy.destroy();
    });

    it("should throw the error a URL-encoded 200 response reports, instead of reading it as a token", async () => {
      const proxy = new OAuthProxy(baseConfig);

      // GitHub refuses a token request this way, with a 200.
      const mockResponse = new Response(
        "error=bad_verification_code&error_description=The+code+passed+is+incorrect+or+expired.&error_uri=https%3A%2F%2Fdocs.github.com",
        {
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
          },
          status: 200,
        },
      );

      const err = await (proxy as any)
        .parseTokenResponse(mockResponse)
        .catch((e: any) => e);

      expect(err.name).toBe("OAuthProxyError");
      expect(err.code).toBe("bad_verification_code");
      expect(err.description).toBe("The code passed is incorrect or expired.");

      proxy.destroy();
    });

    it("should throw the error a JSON 200 response reports, with no description", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({ error: "invalid_client" }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      const err = await (proxy as any)
        .parseTokenResponse(mockResponse)
        .catch((e: any) => e);

      expect(err.name).toBe("OAuthProxyError");
      expect(err.code).toBe("invalid_client");
      expect(err.description).toBeUndefined();

      proxy.destroy();
    });

    it("should read a token whose response carries a null error", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const mockResponse = new Response(
        JSON.stringify({ access_token: "token", error: null }),
        {
          headers: { "Content-Type": "application/json" },
          status: 200,
        },
      );

      const tokens = await (proxy as any).parseTokenResponse(mockResponse);

      expect(tokens.access_token).toBe("token");

      proxy.destroy();
    });

    // RFC 6749 has a provider leave out a field it has no value for; Notion
    // sends `"refresh_token": null` instead. Parsed as sent, the null failed
    // the whole response, and the sign-in or refresh that asked for it.
    it("should read a field sent as null as one left out", async () => {
      const proxy = new OAuthProxy(baseConfig);

      const tokens = await (proxy as any).parseTokenResponse(
        Response.json({
          access_token: "token",
          expires_in: null,
          id_token: null,
          refresh_expires_in: null,
          refresh_token: null,
          refresh_token_expires_in: null,
          scope: null,
          token_type: null,
        }),
      );

      expect(tokens).toEqual({ access_token: "token" });

      proxy.destroy();
    });

    it("should still refuse a null access_token", async () => {
      const proxy = new OAuthProxy(baseConfig);

      await expect(
        (proxy as any).parseTokenResponse(
          Response.json({ access_token: null, token_type: "bearer" }),
        ),
      ).rejects.toThrow();

      proxy.destroy();
    });
  });

  it("signs the client in when the provider sends null for what it has no value for", async () => {
    const proxy = new OAuthProxy(baseConfig);
    const redirectUri = "http://localhost:3000/callback";
    const dcr = await proxy.registerClient({ redirect_uris: [redirectUri] });
    const pkce = PKCEUtils.generatePair("S256");
    const authorization = await proxy.authorize({
      client_id: dcr.client_id,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
    });
    const state = new URL(
      authorization.headers.get("Location")!,
    ).searchParams.get("state")!;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        access_token: "upstream-access-token",
        expires_in: null,
        id_token: null,
        refresh_token: null,
        scope: null,
        token_type: "bearer",
      });

    try {
      const callback = await proxy.handleCallback(
        new Request(
          `https://proxy.example.com/oauth/callback?code=upstream-code&state=${encodeURIComponent(state)}`,
        ),
      );
      const location = new URL(callback.headers.get("Location")!);

      expect(location.searchParams.get("error")).toBeNull();

      const tokens = await proxy.exchangeAuthorizationCode({
        client_id: dcr.client_id,
        client_secret: dcr.client_secret,
        code: location.searchParams.get("code")!,
        code_verifier: pkce.verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      });

      expect(tokens.access_token).toBeTruthy();
      expect(tokens.refresh_token).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
      proxy.destroy();
    }
  });

  // Twitch sends a list where RFC 6749 has a space-delimited string, and was
  // refused (fastmcp#769).
  it("signs the client in and refreshes when the provider sends scope as an array", async () => {
    const proxy = new OAuthProxy(baseConfig);
    const redirectUri = "http://localhost:3000/callback";
    const dcr = await proxy.registerClient({ redirect_uris: [redirectUri] });
    const pkce = PKCEUtils.generatePair("S256");
    const authorization = await proxy.authorize({
      client_id: dcr.client_id,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
    });
    const state = new URL(
      authorization.headers.get("Location")!,
    ).searchParams.get("state")!;

    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () =>
      Response.json({
        access_token: "upstream-access-token",
        expires_in: 14124,
        refresh_token: "upstream-refresh-token",
        scope: ["chat:edit", "chat:read"],
        token_type: "bearer",
      });

    try {
      const callback = await proxy.handleCallback(
        new Request(
          `https://proxy.example.com/oauth/callback?code=upstream-code&state=${encodeURIComponent(state)}`,
        ),
      );
      const location = new URL(callback.headers.get("Location")!);

      expect(location.searchParams.get("error")).toBeNull();

      const credentials = {
        client_id: dcr.client_id,
        client_secret: dcr.client_secret,
      };
      const tokens = await proxy.exchangeAuthorizationCode({
        ...credentials,
        code: location.searchParams.get("code")!,
        code_verifier: pkce.verifier,
        grant_type: "authorization_code",
        redirect_uri: redirectUri,
      });
      const refreshed = await proxy.exchangeRefreshToken({
        ...credentials,
        grant_type: "refresh_token",
        refresh_token: tokens.refresh_token!,
      });

      for (const { access_token, scope } of [tokens, refreshed]) {
        expect(scope).toBe("chat:edit chat:read");
        expect(await proxy.loadUpstreamTokens(access_token)).toMatchObject({
          scope: ["chat:edit", "chat:read"],
        });
      }
    } finally {
      globalThis.fetch = originalFetch;
      proxy.destroy();
    }
  });

  describe("upstream error response handling", () => {
    it("should pass on the error a provider reports with a 200 when exchanging the code", async () => {
      const proxy = new OAuthProxy({
        ...baseConfig,
        enableTokenSwap: false,
      });

      const callback = await upstreamCallback(proxy);

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(
          "error=bad_verification_code&error_description=The+code+passed+is+incorrect+or+expired.",
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            status: 200,
          },
        );

      try {
        const location = new URL(
          (await proxy.handleCallback(callback)).headers.get("Location")!,
        );

        // To the client, by redirect, the code kept in the description
        // (fastmcp#701).
        expect(location.searchParams.get("error")).toBe("server_error");
        expect(location.searchParams.get("error_description")).toBe(
          "bad_verification_code: The code passed is incorrect or expired.",
        );
      } finally {
        globalThis.fetch = originalFetch;
        proxy.destroy();
      }
    });

    it("should pass on the error a provider reports with a 200 when refreshing", async () => {
      const proxy = new OAuthProxy({
        ...baseConfig,
        enableTokenSwap: false,
      });

      const request = await issueRefreshRequest(proxy, "revoked-token");

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(
          "error=bad_refresh_token&error_description=The+refresh+token+passed+is+incorrect+or+expired.",
          {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
            status: 200,
          },
        );

      try {
        const err = await proxy
          .exchangeRefreshToken(request)
          .catch((e: any) => e);

        expect(err.name).toBe("OAuthProxyError");
        expect(err.code).toBe("bad_refresh_token");
        expect(err.description).toBe(
          "The refresh token passed is incorrect or expired.",
        );
      } finally {
        globalThis.fetch = originalFetch;
        proxy.destroy();
      }
    });

    it("should handle non-JSON error from upstream token endpoint without crashing", async () => {
      // Disable token swap so exchangeRefreshToken goes through handlePassthroughRefresh
      const proxy = new OAuthProxy({
        ...baseConfig,
        enableTokenSwap: false,
      });

      const request = await issueRefreshRequest(proxy, "test-refresh-token");

      // Mock global fetch to return an HTML error page (e.g. load balancer 502)
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response("<html><body>502 Bad Gateway</body></html>", {
          headers: { "Content-Type": "text/html" },
          status: 502,
          statusText: "Bad Gateway",
        });

      try {
        // For HTTP-level errors (non-OAuth), description contains the HTTP status.
        const err = await proxy
          .exchangeRefreshToken(request)
          .catch((e: any) => e);

        expect(err.name).toBe("OAuthProxyError");
        expect(err.description).toMatch(/Upstream returned HTTP 502/);
      } finally {
        globalThis.fetch = originalFetch;
        proxy.destroy();
      }
    });

    // A 5xx or a 429 says nothing of the grant, and invalid_grant had the
    // client drop a refresh token that was still good (fastmcp#777).
    it.each([
      { code: "server_error", enableTokenSwap: true, status: 503 },
      { code: "server_error", enableTokenSwap: false, status: 503 },
      { code: "server_error", enableTokenSwap: true, status: 429 },
      { code: "server_error", enableTokenSwap: false, status: 429 },
      { code: "invalid_grant", enableTokenSwap: true, status: 400 },
      { code: "invalid_grant", enableTokenSwap: false, status: 400 },
    ])(
      "should answer a refresh with $code when the upstream sends HTTP $status and no error code (token swap: $enableTokenSwap)",
      async ({ code, enableTokenSwap, status }) => {
        const proxy = new OAuthProxy({ ...baseConfig, enableTokenSwap });
        const request = await issueRefreshRequest(proxy, "refresh-token");
        const originalFetch = globalThis.fetch;

        try {
          for (const body of [
            Response.json({ message: "Try again later" }, { status }),
            new Response("<html><body>Try again later</body></html>", {
              headers: { "Content-Type": "text/html" },
              status,
            }),
          ]) {
            globalThis.fetch = async () => body;

            await expect(
              proxy.exchangeRefreshToken(request),
            ).rejects.toMatchObject({ code, name: "OAuthProxyError" });
          }
        } finally {
          globalThis.fetch = originalFetch;
          proxy.destroy();
        }
      },
    );

    // Facebook refuses with the error object of its own API, which went on
    // where a code goes (fastmcp#779).
    it.each([
      { contentType: "application/json", enableTokenSwap: true },
      { contentType: "application/json", enableTokenSwap: false },
      {
        contentType: "application/x-www-form-urlencoded",
        enableTokenSwap: true,
      },
    ])(
      "should answer a refresh refused with an error object by its message ($contentType, token swap: $enableTokenSwap)",
      async ({ contentType, enableTokenSwap }) => {
        const proxy = new OAuthProxy({ ...baseConfig, enableTokenSwap });
        const request = await issueRefreshRequest(proxy, "expired-token");
        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () =>
          new Response(
            JSON.stringify({
              error: {
                code: 190,
                message: "Session has expired.",
                type: "OAuthException",
              },
            }),
            { headers: { "Content-Type": contentType }, status: 400 },
          );

        try {
          const error = await proxy
            .exchangeRefreshToken(request)
            .catch((e: any) => e);

          expect(error.toJSON()).toEqual({
            error: "invalid_grant",
            error_description: "Session has expired.",
          });
        } finally {
          globalThis.fetch = originalFetch;
          proxy.destroy();
        }
      },
    );

    it("should still parse JSON error bodies from upstream when available", async () => {
      const proxy = new OAuthProxy({
        ...baseConfig,
        enableTokenSwap: false,
      });

      const request = await issueRefreshRequest(proxy, "expired-token");

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () =>
        new Response(
          JSON.stringify({
            error: "invalid_grant",
            error_description: "Refresh token expired",
          }),
          {
            headers: { "Content-Type": "application/json" },
            status: 400,
            statusText: "Bad Request",
          },
        );

      try {
        const err = await proxy
          .exchangeRefreshToken(request)
          .catch((e: any) => e);

        expect(err.name).toBe("OAuthProxyError");
        expect(err.code).toBe("invalid_grant");
        expect(err.description).toBe("Refresh token expired");
      } finally {
        globalThis.fetch = originalFetch;
        proxy.destroy();
      }
    });

    describe("an error sent as a form", () => {
      const paths = ["passthrough refresh", "token-swap refresh"] as const;

      /**
       * What the proxy throws when the upstream's token endpoint answers
       * `response` to the refresh `path` makes of it.
       */
      const refusedWith = async (
        path: (typeof paths)[number],
        response: Response,
      ): Promise<any> => {
        const proxy = new OAuthProxy({
          ...baseConfig,
          enableTokenSwap: path === "token-swap refresh",
        });
        const request = await issueRefreshRequest(proxy, "upstream-refresh");

        const originalFetch = globalThis.fetch;
        globalThis.fetch = async () => response;

        try {
          return await proxy
            .exchangeRefreshToken(request)
            .catch((error: unknown) => error);
        } finally {
          globalThis.fetch = originalFetch;
          proxy.destroy();
        }
      };

      // The client hears of it by redirect, the code kept in the description
      // of a `server_error` (fastmcp#701).
      it("reaches the client the same as JSON during the authorization-code exchange", async () => {
        const redirectedWith = async (response: Response) => {
          const proxy = new OAuthProxy({
            ...baseConfig,
            enableTokenSwap: false,
          });
          const callback = await upstreamCallback(proxy);

          const originalFetch = globalThis.fetch;
          globalThis.fetch = async () => response;

          try {
            const location = new URL(
              (await proxy.handleCallback(callback)).headers.get("Location")!,
            );

            return Object.fromEntries(location.searchParams);
          } finally {
            globalThis.fetch = originalFetch;
            proxy.destroy();
          }
        };
        const fields = {
          error: "bad_verification_code",
          error_description: "Grant rejected + expired.",
        };

        const asJson = await redirectedWith(
          Response.json(fields, { status: 400 }),
        );
        const asForm = await redirectedWith(
          new Response(new URLSearchParams(fields), { status: 400 }),
        );

        expect(asJson).toMatchObject({
          error: "server_error",
          error_description: "bad_verification_code: Grant rejected + expired.",
          state: "client-state",
        });
        expect(asForm).toEqual(asJson);
      });

      describe.each(paths)("during the %s", (path) => {
        it.each<{ fields: Record<string, string>; label: string }>([
          {
            fields: {
              error: "bad_verification_code",
              error_description: "Grant rejected + expired.",
            },
            label: "with a description",
          },
          { fields: { error: "access_denied" }, label: "without one" },
        ])(
          "is passed on as it is when sent as JSON, $label",
          async ({ fields }) => {
            const asJson = await refusedWith(
              path,
              Response.json(fields, { status: 400 }),
            );
            const asForm = await refusedWith(
              path,
              new Response(new URLSearchParams(fields), { status: 400 }),
            );

            expect(asJson.code).toBe(fields.error);
            expect(asForm.name).toBe("OAuthProxyError");
            expect(asForm.code).toBe(asJson.code);
            expect(asForm.description).toBe(asJson.description);
          },
        );
      });

      it.each([
        "application/x-www-form-urlencoded",
        "Application/X-WWW-Form-Urlencoded ; charset=utf-8",
      ])("is read when the response declares %s", async (type) => {
        const refusal = await refusedWith(
          "passthrough refresh",
          new Response("error=invalid_scope&error_description=Too+wide", {
            headers: { "Content-Type": type },
            status: 400,
          }),
        );

        expect(refusal.code).toBe("invalid_scope");
        expect(refusal.description).toBe("Too wide");
      });

      it("leaves JSON that a response declares as a form to be read as JSON", async () => {
        const refusal = await refusedWith(
          "passthrough refresh",
          new Response(
            JSON.stringify({
              error: "invalid_scope",
              error_description: "Too wide",
            }),
            {
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              status: 400,
            },
          ),
        );

        expect(refusal.code).toBe("invalid_scope");
        expect(refusal.description).toBe("Too wide");
      });

      it.each([
        {
          body: '<a href="/help?status=502&error=busy&retry=1">Bad Gateway</a>',
          label: "a page that names the form type in a parameter",
          type: 'text/html; profile="application/x-www-form-urlencoded"',
        },
        {
          body: "status=502&detail=down",
          label: "a form that reports no error",
          type: "application/x-www-form-urlencoded",
        },
      ])("falls back to the HTTP status for $label", async ({ body, type }) => {
        const refusal = await refusedWith(
          "passthrough refresh",
          new Response(body, {
            headers: { "Content-Type": type },
            status: 502,
            statusText: "Bad Gateway",
          }),
        );

        // A 502 says nothing of the grant (fastmcp#777).
        expect(refusal.code).toBe("server_error");
        expect(refusal.description).toBe(
          "Upstream returned HTTP 502 Bad Gateway",
        );
      });
    });
  });

  // Refused, Keycloak's `refresh_expires_in: 0` failed every sign-in that asked
  // for `offline_access`, and every refresh of such a token.
  describe("a Keycloak offline token, which has no lifetime of its own", () => {
    const keycloakTokens = () =>
      Response.json({
        access_token: "upstream-access-token",
        expires_in: 300,
        refresh_expires_in: 0,
        refresh_token: "upstream-offline-token",
        scope: "openid offline_access",
        token_type: "Bearer",
      });

    it("signs the client in, its refresh token lasting refreshTokenTtl", async () => {
      const proxy = new OAuthProxy({ ...baseConfig, refreshTokenTtl: 86_400 });
      const redirectUri = "http://localhost:3000/callback";
      const dcr = await proxy.registerClient({ redirect_uris: [redirectUri] });
      const pkce = PKCEUtils.generatePair("S256");
      const authorization = await proxy.authorize({
        client_id: dcr.client_id,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        redirect_uri: redirectUri,
        response_type: "code",
      });
      const state = new URL(
        authorization.headers.get("Location")!,
      ).searchParams.get("state")!;

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => keycloakTokens();

      try {
        const callback = await proxy.handleCallback(
          new Request(
            `https://proxy.example.com/oauth/callback?code=upstream-code&state=${encodeURIComponent(state)}`,
          ),
        );
        const tokens = await proxy.exchangeAuthorizationCode({
          client_id: dcr.client_id,
          client_secret: dcr.client_secret,
          code: new URL(callback.headers.get("Location")!).searchParams.get(
            "code",
          )!,
          code_verifier: pkce.verifier,
          grant_type: "authorization_code",
          redirect_uri: redirectUri,
        });
        const { exp, iat } = JSON.parse(
          Buffer.from(
            tokens.refresh_token!.split(".")[1],
            "base64url",
          ).toString(),
        );

        expect(exp - iat).toBe(86_400);
      } finally {
        globalThis.fetch = originalFetch;
        proxy.destroy();
      }
    });

    it.each([
      ["token swap", true],
      ["passthrough", false],
    ])("refreshes it (%s)", async (_mode, enableTokenSwap) => {
      const proxy = new OAuthProxy({ ...baseConfig, enableTokenSwap });
      const request = await issueRefreshRequest(
        proxy,
        "upstream-offline-token",
      );

      const originalFetch = globalThis.fetch;
      globalThis.fetch = async () => keycloakTokens();

      try {
        const tokens = await proxy.exchangeRefreshToken(request);

        expect(tokens.access_token).toBeTruthy();
        expect(tokens.refresh_token).toBeTruthy();
      } finally {
        globalThis.fetch = originalFetch;
        proxy.destroy();
      }
    });
  });
});
