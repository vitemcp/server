import { afterEach, describe, expect, it } from "vitest";

import { OAuthProxy } from "./auth/OAuthProxy.js";
import { allocateTestPort } from "./testHarness.js";
import { ViteMCP } from "./ViteMCP.js";

const FOREIGN = "https://evil.example";

const REGISTRATION = JSON.stringify({
  redirect_uris: ["https://client.example.com/callback"],
});

/** Every route a page could reach besides the MCP endpoint, and its answer. */
const ROUTES = [
  ["a custom route", "GET", "/secret", 200],
  ["the health check", "GET", "/health", 200],
  ["OAuth client registration", "POST", "/oauth/register", 201],
  [
    "the authorization server metadata",
    "GET",
    "/.well-known/oauth-authorization-server",
    200,
  ],
] as const;

const noop = () => {};

const servers: ViteMCP[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.stop()));
});

/**
 * A server with a custom route, the health check and an OAuth proxy, and the
 * reads its custom route has served.
 */
const startServer = async (
  httpStream: { allowedOrigins?: string[]; host?: string } = {},
) => {
  const port = await allocateTestPort();
  const proxy = new OAuthProxy({
    allowedRedirectUriPatterns: ["https://client.example.com/*"],
    baseUrl: `http://127.0.0.1:${port}`,
    upstreamAuthorizationEndpoint: "https://example.com/oauth/authorize",
    upstreamClientId: "test-client-id",
    upstreamClientSecret: "test-client-secret",
    upstreamTokenEndpoint: "https://example.com/oauth/token",
  });
  const server = new ViteMCP({
    logger: { debug: noop, error: noop, info: noop, log: noop, warn: noop },
    name: "Test",
    oauth: {
      authorizationServer: proxy.getAuthorizationServerMetadata(),
      enabled: true,
      proxy,
    },
    version: "1.0.0",
  });
  const reads: string[] = [];

  server.getApp().get("/secret", (c) => {
    reads.push("secret");

    return c.json({ secret: "value" });
  });

  servers.push(server);

  await server.start({
    httpStream: { ...httpStream, port },
    transportType: "httpStream",
  });

  const send = (method: string, path: string, origin?: string) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      ...(method === "POST" ? { body: REGISTRATION } : {}),
      headers: {
        ...(method === "POST" ? { "Content-Type": "application/json" } : {}),
        ...(origin ? { Origin: origin } : {}),
      },
      method,
    });

  return { port, reads, send };
};

describe("origin checks beyond the MCP endpoint", () => {
  // Only the MCP endpoint checked, so a page from any site reached the rest of
  // a loopback server, and with CORS open to all, read what it answered.
  it.each(ROUTES)(
    "refuses a page from another site on %s of a loopback server",
    async (_label, method, path) => {
      const { reads, send } = await startServer();
      const response = await send(method, path, FOREIGN);

      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        error: { message: "Invalid Origin: evil.example" },
      });
      expect(reads).toEqual([]);
    },
  );

  it.each(ROUTES)(
    "answers a page served from localhost on %s",
    async (_label, method, path, status) => {
      const { send } = await startServer();

      expect((await send(method, path, "http://localhost:6274")).status).toBe(
        status,
      );
    },
  );

  it.each(ROUTES)(
    "answers a request that names no origin on %s",
    async (_label, method, path, status) => {
      const { send } = await startServer();

      expect((await send(method, path)).status).toBe(status);
    },
  );

  it("answers the hostnames allowedOrigins names in place of localhost", async () => {
    const { reads, send } = await startServer({
      allowedOrigins: ["app.example"],
    });

    expect((await send("GET", "/secret", "https://app.example")).status).toBe(
      200,
    );
    expect((await send("GET", "/secret", "http://localhost:6274")).status).toBe(
      403,
    );
    expect(reads).toEqual(["secret"]);
  });

  it("still answers a preflight, and refuses the request it clears", async () => {
    const { port, reads, send } = await startServer();
    const preflight = await fetch(`http://127.0.0.1:${port}/secret`, {
      headers: { "Access-Control-Request-Method": "GET", Origin: FOREIGN },
      method: "OPTIONS",
    });

    expect(preflight.status).toBe(204);
    expect((await send("GET", "/secret", FOREIGN)).status).toBe(403);
    expect(reads).toEqual([]);
  });

  // A routable bind is public by choice: its own routes may serve pages from
  // elsewhere, and only its MCP endpoint checks.
  it("leaves the routes of a server bound to a routable address open", async () => {
    const { reads, send } = await startServer({ host: "0.0.0.0" });

    expect((await send("GET", "/secret", FOREIGN)).status).toBe(200);
    expect(reads).toEqual(["secret"]);
  });
});
