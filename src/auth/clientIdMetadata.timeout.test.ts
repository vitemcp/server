/**
 * A `fetchTimeoutMs` past what a timer can take. Node fires a timer set past
 * 2³¹ − 1 ms after 1 ms instead, `AbortSignal.timeout()` throws for
 * `Infinity`, and undici refuses a `headersTimeout` that is not finite — so a
 * resolver told to wait as long as a document takes refused every client.
 *
 * The resolver's SSRF-safe dispatcher refuses loopback, so no local server can
 * serve the document: undici's `MockAgent` does. Only the dispatcher is
 * swapped. The request is undici's own, so its options are checked and its
 * signal honoured as they are in production.
 */
import type { MockAgent } from "undici";

import { expect, test, vi } from "vitest";

import { ClientIdMetadataResolver } from "./clientIdMetadata.js";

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

// `AbortSignal.timeout()` throws for `NaN` too, which now means the default
// (fastmcp#830).
test.each([Infinity, 2 ** 31, Number.NaN])(
  "resolves a client with a fetchTimeoutMs of %s",
  async (fetchTimeoutMs) => {
    // A host that takes a moment to answer: a signal that fired early has
    // aborted by then.
    agent
      .current!.get("https://client.example.com")
      .intercept({ path: "/metadata.json" })
      .reply(
        200,
        {
          client_id: CLIENT_ID,
          client_name: "Test Client",
          redirect_uris: ["https://client.example.com/callback"],
        },
        { headers: { "content-type": "application/json" } },
      )
      .delay(20);

    const resolver = new ClientIdMetadataResolver({ fetchTimeoutMs });

    await expect(resolver.resolve(CLIENT_ID)).resolves.toMatchObject({
      client_id: CLIENT_ID,
    });
  },
);

// `AbortSignal.timeout()` throws for a negative delay, so the fetch failed with
// a `RangeError` before it was sent (fastmcp#830). It is due at once.
test("gives up at once with a negative fetchTimeoutMs", async () => {
  agent
    .current!.get("https://client.example.com")
    .intercept({ path: "/metadata.json" })
    .reply(
      200,
      {
        client_id: CLIENT_ID,
        client_name: "Test Client",
        redirect_uris: ["https://client.example.com/callback"],
      },
      { headers: { "content-type": "application/json" } },
    )
    .delay(20);

  const resolver = new ClientIdMetadataResolver({ fetchTimeoutMs: -1 });

  await expect(resolver.resolve(CLIENT_ID)).rejects.toThrow(
    /^Could not fetch client metadata: (?!.*delay)/,
  );
});
