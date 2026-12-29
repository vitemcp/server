import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OAuthProxy } from "./OAuthProxy.js";
import { PKCEUtils } from "./utils/pkce.js";

/**
 * A provider can send its code and then refuse to redeem it, or the redemption
 * can fail on the way. By then the callback has spent the transaction, and the
 * error was answered in the browser: the MCP client, waiting on its own
 * redirect, never heard of it and waited for good (fastmcp#701). RFC 6749
 * §4.1.2.1 has the client told through its redirect URI, as it is told of an
 * error the provider sends in place of a code.
 */
describe("OAuthProxy - a code the callback cannot redeem", () => {
  const redirectUri = "https://client.example.com/callback";
  const baseUrl = "https://proxy.example.com";

  let proxy: OAuthProxy;

  beforeEach(() => {
    proxy = new OAuthProxy({
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      baseUrl,
      consentRequired: false,
      upstreamAuthorizationEndpoint: "https://provider.com/oauth/authorize",
      upstreamClientId: "upstream-client-id",
      upstreamClientSecret: "upstream-client-secret",
      upstreamTokenEndpoint: "https://provider.com/oauth/token",
    });
  });

  afterEach(() => {
    proxy.destroy();
    vi.restoreAllMocks();
  });

  /** The provider's callback for a fresh authorization request. */
  const callback = async () => {
    const client = await proxy.registerClient({
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
    });
    const authorization = await proxy.authorize({
      client_id: client.client_id,
      code_challenge: PKCEUtils.generatePair("S256").challenge,
      code_challenge_method: "S256",
      redirect_uri: redirectUri,
      response_type: "code",
      state: "client-state",
    });
    const state = new URL(
      authorization.headers.get("Location")!,
    ).searchParams.get("state")!;

    return new Request(
      `${baseUrl}/oauth/callback?code=upstream-code&state=${encodeURIComponent(state)}`,
    );
  };

  it.each([
    {
      description: "invalid_grant: Code expired",
      name: "a token endpoint error",
      upstream: async () =>
        Response.json(
          { error: "invalid_grant", error_description: "Code expired" },
          { status: 400 },
        ),
    },
    {
      description: "Upstream returned HTTP 503 Service Unavailable",
      name: "a response that is no OAuth error",
      upstream: async () =>
        new Response("down", {
          status: 503,
          statusText: "Service Unavailable",
        }),
    },
    {
      // Sent on where a code goes, it read `[object Object]` (fastmcp#779).
      description: "This authorization code has expired.",
      name: "an error object such as Facebook's",
      upstream: async () =>
        Response.json(
          {
            error: {
              code: 100,
              message: "This authorization code has expired.",
              type: "OAuthException",
            },
          },
          { status: 400 },
        ),
    },
    {
      description: "Upstream returned HTTP 503 Service Unavailable",
      name: "a null body",
      upstream: async () =>
        Response.json(null, {
          status: 503,
          statusText: "Service Unavailable",
        }),
    },
    {
      // Cleaned up as a provider's own error is, not passed on as it came.
      description: "invalid_grant: C digo expirado",
      name: "a description with characters RFC 6749 does not allow",
      upstream: async () =>
        Response.json(
          { error: "invalid_grant", error_description: "Código expirado" },
          { status: 400 },
        ),
    },
  ])(
    "sends the client server_error after $name",
    async ({ description, upstream }) => {
      const request = await callback();
      vi.spyOn(globalThis, "fetch").mockImplementation(upstream);

      const response = await proxy.handleCallback(request);
      const location = new URL(response.headers.get("Location")!);

      // `invalid_grant` is a token endpoint's error, and no authorization
      // response's; the code is kept in the description.
      expect(response.status).toBe(302);
      expect(location.origin + location.pathname).toBe(redirectUri);
      expect(Object.fromEntries(location.searchParams)).toEqual({
        error: "server_error",
        error_description: description,
        iss: baseUrl,
        state: "client-state",
      });
    },
  );

  it("keeps the reason for a failure of its own on the server", async () => {
    const request = await callback();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new TypeError("fetch failed"),
    );

    const response = await proxy.handleCallback(request);
    const location = new URL(response.headers.get("Location")!);

    expect(Object.fromEntries(location.searchParams)).toEqual({
      error: "server_error",
      iss: baseUrl,
      state: "client-state",
    });
    expect(logged).toHaveBeenCalledWith(
      expect.stringContaining("could not redeem the provider's code"),
      expect.objectContaining({ message: "fetch failed" }),
    );
  });

  it("spends the transaction all the same", async () => {
    const request = await callback();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ error: "invalid_grant" }, { status: 400 }),
    );

    await proxy.handleCallback(request);

    await expect(proxy.handleCallback(request)).rejects.toMatchObject({
      code: "invalid_request",
      description: "Invalid or expired state",
    });
  });
});
