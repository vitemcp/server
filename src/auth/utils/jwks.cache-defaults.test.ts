/**
 * `JWKSVerifier` keeps its documented durations for one passed as
 * `undefined`.
 *
 * The configuration was spread over the defaults, so `cacheDuration:
 * undefined`, as a caller handing on a setting of its own may pass it,
 * replaced the hour with nothing, and jose held keys for its own 10 minutes
 * instead (fastmcp#808).
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { JWKSVerifier } from "./jwks.js";

const { createRemoteJWKSet } = vi.hoisted(() => ({
  createRemoteJWKSet: vi.fn<(url: URL, options: unknown) => object>(() => ({})),
}));

vi.mock("jose", () => ({
  createRemoteJWKSet,
  jwtVerify: async () => ({ payload: { sub: "user-1" } }),
}));

const jwksUri = "https://auth.example.com/.well-known/jwks.json";

describe("JWKSVerifier durations", () => {
  beforeEach(() => {
    createRemoteJWKSet.mockClear();
  });

  it.each([
    ["left out", {}],
    [
      "passed as undefined",
      { cacheDuration: undefined, cooldownDuration: undefined },
    ],
  ])("keeps the defaults when they are %s", async (_label, durations) => {
    const verifier = new JWKSVerifier({ ...durations, jwksUri });

    await verifier.verify("header.payload.signature");
    await verifier.refreshKeys();

    expect(createRemoteJWKSet.mock.calls.map(([, options]) => options)).toEqual(
      [
        { cacheMaxAge: 3600000, cooldownDuration: 30000 },
        { cacheMaxAge: 3600000, cooldownDuration: 30000 },
      ],
    );
  });

  it("keeps durations it is given, 0 included", async () => {
    const verifier = new JWKSVerifier({
      cacheDuration: 0,
      cooldownDuration: 0,
      jwksUri,
    });

    await verifier.verify("header.payload.signature");

    expect(createRemoteJWKSet.mock.calls.map(([, options]) => options)).toEqual(
      [{ cacheMaxAge: 0, cooldownDuration: 0 }],
    );
  });
});
