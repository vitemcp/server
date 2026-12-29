/**
 * A metadata document that could not be read for now is told apart from one
 * that was read and is unusable, which `OAuthProxy` answers `invalid_client`
 * for, so that a client keeps its tokens over a blip at the document's host
 * (fastmcp#775).
 *
 * The resolver's SSRF-safe dispatcher refuses loopback, so no local server can
 * serve the document: undici's `MockAgent` does, as in
 * `clientIdMetadata.timeout.test.ts`.
 */
import type { MockAgent } from "undici";

import { expect, test, vi } from "vitest";

import {
  ClientIdMetadataError,
  ClientIdMetadataResolver,
} from "./clientIdMetadata.js";

// `vi.mock` is hoisted above module initialisation, so the agent its factory
// makes is handed out through a hoisted holder.
const { agent } = vi.hoisted(() => ({
  agent: { current: undefined as MockAgent | undefined },
}));

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();
  const mockAgent = new actual.MockAgent();

  mockAgent.disableNetConnect();
  agent.current = mockAgent;

  return {
    ...actual,
    request: ((url, options) =>
      actual.request(url, {
        ...options,
        dispatcher: mockAgent,
      })) as typeof actual.request,
  };
});

const CLIENT_ID = "https://client.example.com/metadata.json";

const DOCUMENT = {
  client_id: CLIENT_ID,
  client_name: "Test Client",
  redirect_uris: ["https://client.example.com/callback"],
};

/** The next request for the document. */
const nextRequest = () =>
  agent
    .current!.get("https://client.example.com")
    .intercept({ path: "/metadata.json" });

/** What resolving the document fails with. */
const failure = async (
  resolver = new ClientIdMetadataResolver(),
): Promise<ClientIdMetadataError> => {
  const error = await resolver.resolve(CLIENT_ID).then(
    () => undefined,
    (reason: unknown) => reason,
  );

  expect(error).toBeInstanceOf(ClientIdMetadataError);

  return error as ClientIdMetadataError;
};

test("calls a document whose host cannot be reached temporary", async () => {
  nextRequest().replyWithError(new Error("connect ECONNREFUSED"));

  expect(await failure()).toMatchObject({ temporary: true });
});

test("calls a document whose host takes too long temporary", async () => {
  nextRequest().reply(200, DOCUMENT).delay(100);

  expect(
    await failure(new ClientIdMetadataResolver({ fetchTimeoutMs: 20 })),
  ).toMatchObject({
    message: expect.stringMatching(/abort|time/i),
    temporary: true,
  });
});

test.each([408, 429, 500, 502, 503])(
  "calls a document answered with %s temporary",
  async (status) => {
    nextRequest().reply(status, "");

    expect(await failure()).toMatchObject({
      message: `Client metadata returned HTTP ${status}`,
      temporary: true,
    });
  },
);

// A redirect is not followed: a hop to an internal address is the classic
// SSRF bypass.
test.each([302, 400, 403, 404, 410])(
  "calls a document answered with %s unusable",
  async (status) => {
    nextRequest().reply(status, "", {
      headers: { location: "https://elsewhere.example.com/client.json" },
    });

    expect(await failure()).toMatchObject({ temporary: false });
  },
);

test.each([
  ["is not JSON", "{"],
  ["names another client", { ...DOCUMENT, client_id: "https://x.test/c" }],
  ["is too large", { ...DOCUMENT, padding: "x".repeat(70_000) }],
])("calls a document that %s unusable", async (_, body) => {
  nextRequest().reply(200, body);

  expect(await failure()).toMatchObject({ temporary: false });
});
