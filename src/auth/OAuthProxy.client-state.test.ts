/**
 * RFC 6749 §4.1.2 and §4.1.2.1: the redirect back to the client carries
 * `state` exactly when the authorization request did — on a code, on an error
 * from the provider, and on a denied consent alike. An empty `state` is none
 * (§3.1).
 */
import { afterEach, describe, expect, it } from "vitest";

import type { FakeAuthorizationServer } from "./fakeAuthorizationServer.js";

import { startFakeAuthorizationServer } from "./fakeAuthorizationServer.js";
import { OAuthProxy } from "./OAuthProxy.js";
import { PKCEUtils } from "./utils/pkce.js";

const BASE_URL = "http://localhost:4200";
const CALLBACK = "https://client.example.com/callback";

describe("OAuthProxy client state", () => {
  let upstream: FakeAuthorizationServer | undefined;
  const proxies: OAuthProxy[] = [];

  afterEach(async () => {
    for (const proxy of proxies) {
      proxy.destroy();
    }
    proxies.length = 0;

    await upstream?.close();
    upstream = undefined;
  });

  /** Registers a client and starts an authorization, as the client would. */
  const authorize = async (state: string | undefined, consent: boolean) => {
    upstream = await startFakeAuthorizationServer();

    const proxy = new OAuthProxy({
      allowedRedirectUriPatterns: ["https://client.example.com/*"],
      baseUrl: BASE_URL,
      consentRequired: consent,
      upstreamAuthorizationEndpoint: upstream.authorizationEndpoint,
      upstreamClientId: "proxy-client-id",
      upstreamClientSecret: "proxy-client-secret",
      upstreamIssuer: upstream.issuer,
      upstreamTokenEndpoint: upstream.tokenEndpoint,
    });
    proxies.push(proxy);

    const { client_id } = await proxy.registerClient({
      redirect_uris: [CALLBACK],
    });
    const pkce = PKCEUtils.generatePair("S256");
    const response = await proxy.authorize({
      client_id,
      code_challenge: pkce.challenge,
      code_challenge_method: "S256",
      redirect_uri: CALLBACK,
      response_type: "code",
      ...(state !== undefined && { state }),
    });

    return { proxy, response };
  };

  const redirectParams = (response: Response) =>
    new URL(response.headers.get("Location") ?? "").searchParams;

  const code = async (state?: string) => {
    const { proxy, response } = await authorize(state, false);
    const upstreamResponse = await fetch(response.headers.get("Location")!, {
      redirect: "manual",
    });

    return redirectParams(
      await proxy.handleCallback(
        new Request(upstreamResponse.headers.get("location")!),
      ),
    );
  };

  const upstreamError = async (state?: string) => {
    const { proxy, response } = await authorize(state, false);
    // The proxy's own `state` upstream, which names the transaction.
    const transactionId = redirectParams(response).get("state")!;

    return redirectParams(
      await proxy.handleCallback(
        new Request(
          `${BASE_URL}/oauth/callback?error=access_denied&state=${transactionId}`,
        ),
      ),
    );
  };

  const deniedConsent = async (state?: string) => {
    const { proxy, response } = await authorize(state, true);
    const transactionId = /name="transaction_id" value="([^"]+)"/.exec(
      await response.text(),
    )![1];

    return redirectParams(
      await proxy.handleConsent(
        new Request(`${BASE_URL}/oauth/consent`, {
          body: new URLSearchParams({
            action: "deny",
            transaction_id: transactionId,
          }).toString(),
          headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            // The browser the consent screen was shown to.
            cookie: response.headers.getSetCookie()[0].split(";")[0],
          },
          method: "POST",
        }),
      ),
    );
  };

  describe.each([
    { name: "code", outcome: "code", redirect: code },
    { name: "provider error", outcome: "error", redirect: upstreamError },
    { name: "denied consent", outcome: "error", redirect: deniedConsent },
  ])("the $name redirect", ({ outcome, redirect }) => {
    it.each([
      { label: "sent none", state: undefined },
      { label: "sent an empty one", state: "" },
    ])("carries no state when the client $label", async ({ state }) => {
      const params = await redirect(state);

      expect(params.has(outcome)).toBe(true);
      expect(params.has("state")).toBe(false);
    });

    it("carries the client's state unchanged", async () => {
      const params = await redirect("client-state&=");

      expect(params.has(outcome)).toBe(true);
      expect(params.get("state")).toBe("client-state&=");
    });
  });
});
