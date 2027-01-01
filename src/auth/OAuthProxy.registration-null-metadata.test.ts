/**
 * A registration that sends `null` for metadata the client has no value for.
 *
 * RFC 7591 §2 has a client leave such metadata out, and a JSON body may send
 * `null` for it instead. Kept as sent, it was echoed back, which the MCP SDK's
 * client refuses, and stored as a registration that read back as no client at
 * all: another instance sharing the storage, or this one after a restart,
 * answered `invalid_client` (fastmcp#831).
 */
import { registerClient } from "@modelcontextprotocol/client";
import { afterEach, describe, expect, it } from "vitest";

import { OAuthProxy } from "./OAuthProxy.js";
import { MemoryTokenStorage } from "./utils/tokenStore.js";

const CALLBACK_URL = "https://client.example.com/callback";

const nullMetadata = {
  client_name: "Example Client",
  client_uri: null,
  contacts: null,
  jwks: null,
  jwks_uri: null,
  logo_uri: null,
  policy_uri: null,
  redirect_uris: [CALLBACK_URL],
  scope: null,
  software_id: null,
  software_version: null,
  token_endpoint_auth_method: "none",
  tos_uri: null,
};

describe("OAuthProxy - a registration with null metadata", () => {
  const proxies: OAuthProxy[] = [];

  const createProxy = (tokenStorage: MemoryTokenStorage): OAuthProxy => {
    const proxy = new OAuthProxy({
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      baseUrl: "https://proxy.example.com",
      consentRequired: false,
      enableTokenSwap: false,
      encryptionKey: "shared-encryption-key",
      tokenStorage,
      upstreamAuthorizationEndpoint: "https://provider.com/oauth/authorize",
      upstreamClientId: "upstream-client-id",
      upstreamClientSecret: "upstream-client-secret",
      upstreamTokenEndpoint: "https://provider.com/oauth/token",
    });

    proxies.push(proxy);

    return proxy;
  };

  afterEach(() => {
    for (const proxy of proxies.splice(0)) {
      proxy.destroy();
    }
  });

  it("should be known to another proxy that shares the storage", async () => {
    const tokenStorage = new MemoryTokenStorage();
    const registered = await createProxy(tokenStorage).registerClient(
      nullMetadata as never,
    );

    const response = await createProxy(tokenStorage).authorize({
      client_id: registered.client_id,
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      code_challenge_method: "S256",
      redirect_uri: CALLBACK_URL,
      response_type: "code",
      state: "client-state",
    });

    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toMatch(
      /^https:\/\/provider\.com\/oauth\/authorize\?/,
    );
  });

  it("should be answered without null, as the MCP SDK's client reads it", async () => {
    const proxy = createProxy(new MemoryTokenStorage());

    const information = await registerClient("https://proxy.example.com", {
      clientMetadata: nullMetadata as never,
      fetchFn: async (_url, init) =>
        Response.json(
          await proxy.registerClient(JSON.parse(String(init?.body))),
          { status: 201 },
        ),
    });

    expect(information.client_name).toBe("Example Client");
    expect(
      Object.entries(information).filter(([, value]) => value === null),
    ).toEqual([]);
  });
});
