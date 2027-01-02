import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { UpstreamTokenSet } from "../types.js";
import type {
  AuthProvider,
  AuthProviderConfig,
  OAuthSession,
} from "./AuthProvider.js";

import { requireScopes } from "../helpers.js";
import { PKCEUtils } from "../utils/pkce.js";
import { AzureProvider } from "./AzureProvider.js";
import { GitHubProvider } from "./GitHubProvider.js";
import { GoogleProvider } from "./GoogleProvider.js";
import { OAuthProvider } from "./OAuthProvider.js";

/**
 * Signs in through a provider whose upstream answers the code exchange with
 * `upstreamTokens`, form-encoded as GitHub's does, and returns the session the
 * issued token authenticates as. The upstream login needs a browser, so the
 * redirect back to the proxy is made by hand. Expects `consentRequired: false`
 * and a base URL of http://localhost:8000.
 */
const signIn = async <T extends OAuthSession>(
  provider: AuthProvider<T>,
  upstreamTokens: Record<string, string>,
): Promise<T | undefined> => {
  const fetchSpy = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(
    new Response(new URLSearchParams(upstreamTokens).toString(), {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }),
  );

  try {
    const proxy = provider.getProxy();
    const client = await proxy.registerClient({
      redirect_uris: ["https://client.example.com/callback"],
    });
    const pkce = PKCEUtils.generatePair("S256");
    const authorization = await proxy.authorize({
      client_id: client.client_id,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: "https://client.example.com/callback",
      response_type: "code",
    });
    const state = new URL(
      authorization.headers.get("Location")!,
    ).searchParams.get("state")!;
    const callback = await proxy.handleCallback(
      new Request(
        `http://localhost:8000/oauth/callback?code=upstream-code&state=${encodeURIComponent(state)}`,
      ),
    );
    const { access_token } = await proxy.exchangeAuthorizationCode({
      client_id: client.client_id,
      client_secret: client.client_secret,
      code: new URL(callback.headers.get("Location")!).searchParams.get(
        "code",
      )!,
      code_verifier: pkce.verifier,
      grant_type: "authorization_code",
    });

    return await provider.authenticate(
      new Request("http://localhost:8000/mcp", {
        headers: { authorization: `Bearer ${access_token}` },
      }),
    );
  } finally {
    fetchSpy.mockRestore();
  }
};

/**
 * The upstream authorization URL a provider's proxy sends a new client on to,
 * when the client asks for `scope`, or names none. Expects
 * `consentRequired: false` and https://client.example.com/* among the allowed
 * redirect URIs.
 */
const upstreamAuthorizationUrl = async (
  provider: Pick<AuthProvider, "getProxy">,
  scope?: string,
): Promise<URL> => {
  const proxy = provider.getProxy();
  const client = await proxy.registerClient({
    redirect_uris: ["https://client.example.com/callback"],
  });
  const authorization = await proxy.authorize({
    client_id: client.client_id,
    code_challenge: PKCEUtils.generatePair("S256").challenge,
    code_challenge_method: "S256",
    redirect_uri: "https://client.example.com/callback",
    response_type: "code",
    ...(scope && { scope }),
  });

  expect(authorization.status).toBe(302);

  return new URL(authorization.headers.get("Location")!);
};

/** An upstream JWT carrying `claims`. The proxy decodes it unverified. */
const upstreamJwt = (claims: unknown): string =>
  [{ alg: "RS256", typ: "JWT" }, claims]
    .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
    .concat("signature")
    .join(".");

describe("OAuthProvider", () => {
  const baseConfig = {
    authorizationEndpoint: "https://auth.example.com/authorize",
    baseUrl: "http://localhost:8000",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    tokenEndpoint: "https://auth.example.com/token",
  };

  it("should create a provider with getProxy returning an OAuthProxy", () => {
    const provider = new OAuthProvider(baseConfig);
    const proxy = provider.getProxy();

    expect(proxy).toBeDefined();
    expect(typeof proxy.loadUpstreamTokens).toBe("function");
    expect(typeof proxy.getAuthorizationServerMetadata).toBe("function");
  });

  it("should provide oauth config via getOAuthConfig", () => {
    const provider = new OAuthProvider({
      ...baseConfig,
      scopes: ["openid", "profile"],
    });
    const config = provider.getOAuthConfig();

    expect(config.enabled).toBe(true);
    expect(config.proxy).toBeDefined();
    expect(config.authorizationServer).toBeDefined();
    expect(config.authorizationServer.issuer).toBe("http://localhost:8000");
    expect(config.protectedResource).toEqual({
      authorizationServers: ["http://localhost:8000"],
      resource: "http://localhost:8000",
      scopesSupported: ["openid", "profile"],
    });
  });

  it("should default to openid scope in protected resource", () => {
    const provider = new OAuthProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual(["openid"]);
  });

  // Every endpoint is the base URL with a path appended, so a trailing slash
  // doubled up: `http://localhost:8000//oauth/token` is advertised, no route
  // answers it, and the provider's callback no longer matches the one
  // registered with it.
  it("ignores a trailing slash on baseUrl", () => {
    const provider = new OAuthProvider({
      ...baseConfig,
      baseUrl: "http://localhost:8000/",
    });
    const config = provider.getOAuthConfig();

    expect(config.protectedResource).toMatchObject({
      authorizationServers: ["http://localhost:8000"],
      resource: "http://localhost:8000",
    });
    expect(config.authorizationServer).toMatchObject({
      authorizationEndpoint: "http://localhost:8000/oauth/authorize",
      issuer: "http://localhost:8000",
      registrationEndpoint: "http://localhost:8000/oauth/register",
      tokenEndpoint: "http://localhost:8000/oauth/token",
    });

    provider.destroy();
  });

  describe("authenticate", () => {
    it("should return undefined for undefined request (stdio)", async () => {
      const provider = new OAuthProvider(baseConfig);
      const result = await provider.authenticate(undefined);

      expect(result).toBeUndefined();
    });

    it("should return undefined for request without Authorization header", async () => {
      const provider = new OAuthProvider(baseConfig);
      const request = new Request("https://example.com/mcp");
      const result = await provider.authenticate(request);

      expect(result).toBeUndefined();
    });

    it("should return undefined for non-Bearer authorization", async () => {
      const provider = new OAuthProvider(baseConfig);
      const request = new Request("https://example.com/mcp", {
        headers: { authorization: "Basic dXNlcjpwYXNz" },
      });
      const result = await provider.authenticate(request);

      expect(result).toBeUndefined();
    });

    it("should return undefined for invalid Bearer token", async () => {
      const provider = new OAuthProvider(baseConfig);
      const request = new Request("https://example.com/mcp", {
        headers: { authorization: "Bearer invalid-token" },
      });
      const result = await provider.authenticate(request);

      // Without valid upstream tokens, should return undefined
      expect(result).toBeUndefined();
    });

    // RFC 9110 §11.1: an authentication scheme's name is case-insensitive, and
    // RFC 6750 §2.1 allows one or more spaces between it and the token. A
    // client that wrote `bearer` was refused with a token that was valid.
    describe("the Bearer scheme", () => {
      const upstreamTokens: UpstreamTokenSet = {
        accessToken: "upstream",
        expiresIn: 3600,
        issuedAt: new Date(),
        scope: [],
        tokenType: "Bearer",
      };

      /** The session `authorization` earns, and each token it had looked up. */
      const authenticateWith = async (authorization: string) => {
        const provider = new OAuthProvider(baseConfig);
        const lookup = vi
          .spyOn(provider.getProxy(), "loadAccessToken")
          .mockImplementation(async (token) =>
            token === "AbC9" ? { upstreamTokens } : null,
          );

        try {
          const session = await provider.authenticate(
            new Request("https://example.com/mcp", {
              headers: { authorization },
            }),
          );

          return { looked: lookup.mock.calls.map(([token]) => token), session };
        } finally {
          lookup.mockRestore();
          provider.destroy();
        }
      };

      it.each([
        "Bearer AbC9",
        "bearer AbC9",
        "BEARER AbC9",
        "bEaReR AbC9",
        "Bearer  AbC9",
        "bearer     AbC9",
      ])("accepts %j, and looks up the token alone", async (authorization) => {
        const { looked, session } = await authenticateWith(authorization);

        expect(session).toBeDefined();
        expect(looked).toEqual(["AbC9"]);
      });

      it.each([
        "Bearer",
        "bearer ",
        "Bearerx AbC9",
        "Bearer-AbC9",
        "Bearer\tAbC9",
        "Basic AbC9",
        "AbC9",
      ])("refuses %j without looking anything up", async (authorization) => {
        const { looked, session } = await authenticateWith(authorization);

        expect(session).toBeUndefined();
        expect(looked).toEqual([]);
      });
    });
  });
});

describe("GitHubProvider", () => {
  const baseConfig = {
    baseUrl: "http://localhost:8000",
    clientId: "github-client-id",
    clientSecret: "github-client-secret",
  };

  it("should create a provider with GitHub endpoints configured", () => {
    const provider = new GitHubProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.authorizationServer.authorizationEndpoint).toContain(
      "/oauth/authorize",
    );
    expect(config.authorizationServer.tokenEndpoint).toContain("/oauth/token");
  });

  it("should use GitHub default scopes in protected resource", () => {
    const provider = new GitHubProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual([
      "read:user",
      "user:email",
    ]);
  });

  it("should allow custom scopes", () => {
    const provider = new GitHubProvider({
      ...baseConfig,
      scopes: ["repo", "gist"],
    });
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual(["repo", "gist"]);
  });

  it("should expose getProxy method", () => {
    const provider = new GitHubProvider(baseConfig);
    expect(provider.getProxy()).toBeDefined();
  });

  it("reads the scopes GitHub grants, which it separates with commas, one by one", async () => {
    const provider = new GitHubProvider({
      ...baseConfig,
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      consentRequired: false,
    });

    try {
      const session = await signIn(provider, {
        access_token: "gho_upstream-access-token",
        scope: "read:user,user:email",
        token_type: "bearer",
      });

      expect(session?.scopes).toEqual(["read:user", "user:email"]);
      expect(requireScopes("user:email")({ ...session })).toBe(true);
    } finally {
      provider.destroy();
    }
  });
});

describe("GoogleProvider", () => {
  const baseConfig = {
    baseUrl: "http://localhost:8000",
    clientId: "google-client-id",
    clientSecret: "google-client-secret",
  };

  it("should create a provider with Google endpoints configured", () => {
    const provider = new GoogleProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.enabled).toBe(true);
    expect(config.authorizationServer).toBeDefined();
  });

  it("should use Google default scopes in protected resource", () => {
    const provider = new GoogleProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual([
      "openid",
      "profile",
      "email",
    ]);
  });

  it("asks for offline access, without which Google issues no refresh token", async () => {
    const provider = new GoogleProvider({
      ...baseConfig,
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      consentRequired: false,
    });

    try {
      const url = await upstreamAuthorizationUrl(provider);

      expect(url.searchParams.get("access_type")).toBe("offline");
    } finally {
      provider.destroy();
    }
  });

  it("lets extraAuthorizationParams turn offline access off and add to it", async () => {
    const provider = new GoogleProvider({
      ...baseConfig,
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      consentRequired: false,
      extraAuthorizationParams: { access_type: "online", prompt: "consent" },
    });

    try {
      const url = await upstreamAuthorizationUrl(provider);

      expect(url.searchParams.get("access_type")).toBe("online");
      expect(url.searchParams.get("prompt")).toBe("consent");
    } finally {
      provider.destroy();
    }
  });

  it("should allow custom scopes", () => {
    const provider = new GoogleProvider({
      ...baseConfig,
      scopes: ["openid", "https://www.googleapis.com/auth/calendar"],
    });
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual([
      "openid",
      "https://www.googleapis.com/auth/calendar",
    ]);
  });
});

describe("AzureProvider", () => {
  const baseConfig = {
    baseUrl: "http://localhost:8000",
    clientId: "azure-client-id",
    clientSecret: "azure-client-secret",
  };

  it("should create a provider with Azure endpoints configured", () => {
    const provider = new AzureProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.enabled).toBe(true);
    expect(config.authorizationServer).toBeDefined();
  });

  it("should use Azure default scopes in protected resource", () => {
    const provider = new AzureProvider(baseConfig);
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual([
      "openid",
      "profile",
      "email",
    ]);
  });

  it("should allow custom tenant ID", () => {
    const provider = new AzureProvider({
      ...baseConfig,
      tenantId: "my-tenant-id",
    });
    const config = provider.getOAuthConfig();

    // Just verify it creates successfully with custom tenant
    expect(config.enabled).toBe(true);
    expect(config.protectedResource.resource).toBe("http://localhost:8000");
  });

  it("should allow custom scopes", () => {
    const provider = new AzureProvider({
      ...baseConfig,
      scopes: ["openid", "User.Read"],
    });
    const config = provider.getOAuthConfig();

    expect(config.protectedResource.scopesSupported).toEqual([
      "openid",
      "User.Read",
    ]);
  });

  it("asks Entra ID for offline access, without which it issues no refresh token", async () => {
    const provider = new AzureProvider({
      ...baseConfig,
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      consentRequired: false,
    });

    try {
      const url = await upstreamAuthorizationUrl(provider);

      expect(url.searchParams.get("scope")).toBe(
        "openid profile email offline_access",
      );
    } finally {
      provider.destroy();
    }
  });

  it("adds offline access to the scopes a client asks for, once", async () => {
    const provider = new AzureProvider({
      ...baseConfig,
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      consentRequired: false,
    });

    try {
      const asked = await upstreamAuthorizationUrl(
        provider,
        "openid User.Read",
      );
      const named = await upstreamAuthorizationUrl(
        provider,
        "offline_access openid",
      );

      expect(asked.searchParams.get("scope")).toBe(
        "openid User.Read offline_access",
      );
      expect(named.searchParams.get("scope")).toBe("offline_access openid");
    } finally {
      provider.destroy();
    }
  });

  // It is the proxy's scope to need, not one for a client to choose.
  it("does not advertise offline access to clients", () => {
    const provider = new AzureProvider(baseConfig);

    try {
      const config = provider.getOAuthConfig();

      expect(config.protectedResource.scopesSupported).not.toContain(
        "offline_access",
      );
      expect(config.authorizationServer.scopesSupported).not.toContain(
        "offline_access",
      );
    } finally {
      provider.destroy();
    }
  });
});

describe("AuthProvider common behavior", () => {
  it("all providers should implement authenticate method", async () => {
    const providers = [
      new OAuthProvider({
        authorizationEndpoint: "https://auth.example.com/authorize",
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
        tokenEndpoint: "https://auth.example.com/token",
      }),
      new GitHubProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
      new GoogleProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
      new AzureProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
    ];

    for (const provider of providers) {
      // All should return undefined for stdio (no request)
      const result = await provider.authenticate(undefined);
      expect(result).toBeUndefined();
    }
  });

  it("all providers should implement getOAuthConfig method", () => {
    const providers = [
      new OAuthProvider({
        authorizationEndpoint: "https://auth.example.com/authorize",
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
        tokenEndpoint: "https://auth.example.com/token",
      }),
      new GitHubProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
      new GoogleProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
      new AzureProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
    ];

    for (const provider of providers) {
      const config = provider.getOAuthConfig();
      expect(config.enabled).toBe(true);
      expect(config.proxy).toBeDefined();
      expect(config.authorizationServer).toBeDefined();
      expect(config.protectedResource).toBeDefined();
    }
  });

  it("all providers should implement getProxy method", () => {
    const providers = [
      new OAuthProvider({
        authorizationEndpoint: "https://auth.example.com/authorize",
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
        tokenEndpoint: "https://auth.example.com/token",
      }),
      new GitHubProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
      new GoogleProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
      new AzureProvider({
        baseUrl: "http://localhost:8000",
        clientId: "test",
        clientSecret: "test",
      }),
    ];

    for (const provider of providers) {
      const proxy = provider.getProxy();
      expect(proxy).toBeDefined();
      expect(typeof proxy.loadUpstreamTokens).toBe("function");
    }
  });

  // The lazily-created proxy runs two cleanup timers. Neither keeps the Node
  // event loop alive, so they are counted through fake timers, which see every
  // interval that is scheduled; `destroy()` has to clear them all.
  describe("destroy", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["clearInterval", "setInterval"] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    /** How many intervals are scheduled, whether or not they keep Node alive. */
    const activeTimers = () => vi.getTimerCount();

    const config = {
      baseUrl: "http://localhost:8000",
      clientId: "test",
      clientSecret: "test",
    };

    it("releases the timers of the proxy it created", () => {
      const before = activeTimers();

      const provider = new GitHubProvider(config);
      // The proxy is lazy, so force it into existence before measuring.
      provider.getProxy();
      expect(activeTimers()).toBeGreaterThan(before);

      provider.destroy();

      expect(activeTimers()).toBe(before);
    });

    it("is a no-op when the proxy was never created", () => {
      const before = activeTimers();

      new GitHubProvider(config).destroy();

      expect(activeTimers()).toBe(before);
    });

    it("can be called twice", () => {
      const before = activeTimers();

      const provider = new GitHubProvider(config);
      provider.getProxy();
      provider.destroy();
      provider.destroy();

      expect(activeTimers()).toBe(before);
    });

    // The dangerous alternative: lazily rebuilding would restart the timers
    // destroy() just released, and ViteMCP mounts its OAuth routes against the
    // proxy reference it captured at start(), so /oauth/token would answer from
    // the old instance while authenticate() verified against the new one. Their
    // signing keys are independently auto-generated, so no token minted by one
    // would verify against the other.
    it("refuses to rebuild the proxy after destroy", () => {
      const before = activeTimers();

      const provider = new GitHubProvider(config);
      provider.getProxy();
      provider.destroy();

      expect(() => provider.getProxy()).toThrow(/destroyed/i);
      expect(activeTimers()).toBe(before);
    });

    it("rejects authenticate() after destroy rather than serving a new proxy", async () => {
      const before = activeTimers();

      const provider = new GitHubProvider(config);
      provider.getProxy();
      provider.destroy();

      await expect(
        provider.authenticate(
          new Request("https://example.com/mcp", {
            headers: { authorization: "Bearer some-token" },
          }),
        ),
      ).rejects.toThrow(/destroyed/i);
      expect(activeTimers()).toBe(before);
    });
  });
});

describe("options forwarded to the proxy", () => {
  const config = {
    baseUrl: "http://localhost:8000",
    clientId: "test",
    clientSecret: "test",
  };

  /** One of each provider, built with `options`. */
  const everyProvider = (options: Partial<AuthProviderConfig> = {}) => [
    new OAuthProvider({
      ...config,
      ...options,
      authorizationEndpoint: "https://auth.example.com/authorize",
      tokenEndpoint: "https://auth.example.com/token",
    }),
    new GitHubProvider({ ...config, ...options }),
    new GoogleProvider({ ...config, ...options }),
    new AzureProvider({ ...config, ...options }),
  ];

  // The production checklist asks for `clientIdMetadata.allowedDomains` or
  // CIMD turned off, neither of which a provider could pass on before.
  it("reach the proxy from every provider", () => {
    for (const provider of everyProvider({
      allowPlainPkce: true,
      clientIdMetadata: { enabled: false },
    })) {
      const metadata = provider.getProxy().getAuthorizationServerMetadata();

      expect(metadata.clientIdMetadataDocumentSupported).toBe(false);
      expect(metadata.codeChallengeMethodsSupported).toEqual(["S256", "plain"]);

      provider.destroy();
    }
  });

  // The guide sends Google users to `extraAuthorizationParams` for a refresh
  // token, which no provider passed on.
  it("pass extraAuthorizationParams on to the upstream authorization request", async () => {
    for (const provider of everyProvider({
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      consentRequired: false,
      extraAuthorizationParams: { prompt: "select_account" },
    })) {
      try {
        const url = await upstreamAuthorizationUrl(provider);

        expect(url.searchParams.get("prompt")).toBe("select_account");
      } finally {
        provider.destroy();
      }
    }
  });

  it("leave the proxy's defaults in place when unset", () => {
    for (const provider of everyProvider()) {
      const metadata = provider.getProxy().getAuthorizationServerMetadata();

      expect(metadata.clientIdMetadataDocumentSupported).toBe(true);
      expect(metadata.codeChallengeMethodsSupported).toEqual(["S256"]);

      provider.destroy();
    }
  });
});

describe("session expiresAt", () => {
  const config = {
    allowedRedirectUriPatterns: ["https://client.example.com/*"],
    authorizationEndpoint: "https://auth.example.com/authorize",
    baseUrl: "http://localhost:8000",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    tokenEndpoint: "https://auth.example.com/token",
  };

  /** Hands `createSession` a token set as a custom storage might return it. */
  class SessionProbe extends OAuthProvider {
    public sessionFor(upstreamTokens: UpstreamTokenSet) {
      return this.createSession(upstreamTokens);
    }
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it("counts from when the upstream token was issued, not from the request", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const issuedAt = new Date("2026-01-01T10:00:00Z");
    vi.setSystemTime(issuedAt);

    const provider = new OAuthProvider(config);
    const proxy = provider.getProxy();
    // The upstream login needs a browser; the proxy's own steps stand in for
    // it, as they do in OAuthProxy.token-swap.test.ts.
    const steps = proxy as unknown as {
      createTransaction: (params: Record<string, string>) => Promise<unknown>;
      generateAuthorizationCode: (
        transaction: unknown,
        upstreamTokens: UpstreamTokenSet,
      ) => Promise<string>;
    };
    const client = await proxy.registerClient({
      redirect_uris: ["https://client.example.com/callback"],
    });
    const pkce = PKCEUtils.generatePair("S256");
    const transaction = await steps.createTransaction({
      client_id: client.client_id,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: "https://client.example.com/callback",
      response_type: "code",
      scope: "openid",
    });
    const code = await steps.generateAuthorizationCode(transaction, {
      accessToken: "upstream-access-token",
      expiresIn: 3600,
      issuedAt,
      scope: ["openid"],
      tokenType: "Bearer",
    });
    const { access_token } = await proxy.exchangeAuthorizationCode({
      client_id: client.client_id,
      client_secret: client.client_secret,
      code,
      code_verifier: pkce.verifier,
      grant_type: "authorization_code",
      redirect_uri: "https://client.example.com/callback",
    });

    // Fifty minutes on, the token has ten left. The default storage is
    // encrypted, so `issuedAt` comes back out of it as a string.
    vi.setSystemTime(new Date("2026-01-01T10:50:00Z"));

    const session = await provider.authenticate(
      new Request("http://localhost:8000/mcp", {
        headers: { authorization: `Bearer ${access_token}` },
      }),
    );

    expect(session?.expiresAt).toBe(Date.parse("2026-01-01T11:00:00Z") / 1000);

    provider.destroy();
  });

  it("counts from now for a token set without a readable issuedAt", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T10:50:00Z"));

    // A custom TokenStorage may drop a field it does not know about.
    const session = new SessionProbe(config).sessionFor({
      accessToken: "upstream-access-token",
      expiresIn: 3600,
      scope: ["openid"],
      tokenType: "Bearer",
    } as unknown as UpstreamTokenSet);

    expect(session.expiresAt).toBe(Date.parse("2026-01-01T11:50:00Z") / 1000);
  });

  it("is left unset when the upstream did not say when its token expires", async () => {
    // GitHub OAuth Apps send no expires_in. The proxy used to store an hour in
    // its place, and the session reported an expiry the upstream never gave.
    const provider = new OAuthProvider({ ...config, consentRequired: false });

    try {
      const session = await signIn(provider, {
        access_token: "upstream-access-token",
        token_type: "bearer",
      });

      expect(session?.accessToken).toBe("upstream-access-token");
      expect(session?.expiresAt).toBeUndefined();
    } finally {
      provider.destroy();
    }
  });
});

describe("session claims", () => {
  const config = {
    allowedRedirectUriPatterns: ["https://client.example.com/*"],
    authorizationEndpoint: "https://auth.example.com/authorize",
    baseUrl: "http://localhost:8000",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    consentRequired: false,
    tokenEndpoint: "https://auth.example.com/token",
  };

  it("carries the custom claims the upstream token passed through", async () => {
    const provider = new OAuthProvider(config);

    try {
      const session = await signIn(provider, {
        access_token: upstreamJwt({
          aud: "upstream-api",
          exp: Math.floor(Date.now() / 1000) + 3600,
          iss: "https://auth.example.com",
          role: "admin",
          sub: "user-1",
        }),
        token_type: "Bearer",
      });

      expect(session?.claims).toEqual({ role: "admin", sub: "user-1" });
    } finally {
      provider.destroy();
    }
  });

  it("leaves them unset for an opaque upstream token", async () => {
    const provider = new OAuthProvider(config);

    try {
      const session = await signIn(provider, {
        access_token: "upstream-access-token",
        token_type: "Bearer",
      });

      expect(session).toBeDefined();
      expect(session).not.toHaveProperty("claims");
    } finally {
      provider.destroy();
    }
  });

  // A JWT's claims are a JSON object (RFC 7519 §7.2). An array or a string in
  // its place was read as one claim per index, "0", "1" and on, which the
  // proxy then put in the token it issued.
  it.each([
    ["an array", ["a", "b"]],
    ["a string", "text"],
  ])(
    "leaves them unset for an upstream JWT whose payload is %s",
    async (_label, payload) => {
      const provider = new OAuthProvider(config);

      try {
        const session = await signIn(provider, {
          access_token: upstreamJwt(payload),
          token_type: "Bearer",
        });

        expect(session).toBeDefined();
        expect(session).not.toHaveProperty("claims");
      } finally {
        provider.destroy();
      }
    },
  );
});

// Both fields were typed, and never set: `email` read `undefined` for every
// Google user, the default `email` scope notwithstanding (fastmcp#842).
describe("provider session fields", () => {
  const config = {
    allowedRedirectUriPatterns: ["https://client.example.com/*"],
    baseUrl: "http://localhost:8000",
    clientId: "test-client-id",
    clientSecret: "test-client-secret",
    consentRequired: false,
  };

  /** The session of a user whose sign-in brought back `idToken`, if any. */
  const sessionWith = async <T extends OAuthSession>(
    provider: AuthProvider<T>,
    idToken?: string,
  ): Promise<T | undefined> => {
    try {
      return await signIn(provider, {
        access_token: "upstream-access-token",
        token_type: "Bearer",
        ...(idToken !== undefined && { id_token: idToken }),
      });
    } finally {
      provider.destroy();
    }
  };

  it("gives a Google session the email its ID token says Google verified", async () => {
    const session = await sessionWith(
      new GoogleProvider(config),
      upstreamJwt({ email: "ada@example.com", email_verified: true, sub: "1" }),
    );

    expect(session?.email).toBe("ada@example.com");
  });

  // An address Google has not verified may belong to someone else.
  it.each([
    ["does not say it is verified", { email: "ada@example.com", sub: "1" }],
    [
      "says it is not verified",
      { email: "ada@example.com", email_verified: false, sub: "1" },
    ],
    ["has no email", { email_verified: true, sub: "1" }],
  ])(
    "gives a Google session no email when its ID token %s",
    async (_label, claims) => {
      const session = await sessionWith(
        new GoogleProvider(config),
        upstreamJwt(claims),
      );

      expect(session).toBeDefined();
      expect(session).not.toHaveProperty("email");
    },
  );

  it.each([
    ["there is no ID token", undefined],
    ["the ID token is opaque", "opaque-id-token"],
    ["the ID token's payload is not JSON", "a.bm90IGpzb24.c"],
  ])("gives a Google session no email when %s", async (_label, idToken) => {
    // Claims passthrough warns, at sign-in, of a payload it cannot read.
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

    try {
      const session = await sessionWith(new GoogleProvider(config), idToken);

      expect(session).toBeDefined();
      expect(session).not.toHaveProperty("email");
    } finally {
      warn.mockRestore();
    }
  });

  it("gives an Azure session the upn its ID token carries", async () => {
    const session = await sessionWith(
      new AzureProvider(config),
      upstreamJwt({ preferred_username: "ada", upn: "ada@contoso.com" }),
    );

    expect(session?.upn).toBe("ada@contoso.com");
  });

  it("gives an Azure session no upn when its ID token has none", async () => {
    const session = await sessionWith(
      new AzureProvider(config),
      upstreamJwt({ preferred_username: "ada@outlook.com" }),
    );

    expect(session).toBeDefined();
    expect(session).not.toHaveProperty("upn");
  });
});
