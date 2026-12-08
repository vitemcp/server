/**
 * What a client is told when a resource, prompt or completion handler throws.
 *
 * The SDK answers with an error's own numeric `code` when it has one, and
 * ordinary errors carry one: a `fetch` aborted by `AbortSignal.timeout()`
 * throws a `DOMException` with `code` 23, gRPC clients use 14. Each reached the
 * client as the JSON-RPC error code, with whatever `data` the error carried.
 */
import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  ProtocolError,
  ProtocolErrorCode,
} from "@modelcontextprotocol/server";
import { describe, expect, it } from "vitest";

import { ViteMCP } from "./ViteMCP.js";

const connect = async (server: ViteMCP) => {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client(
    { name: "test-client", version: "0.0.0" },
    { versionNegotiation: { mode: "auto" } },
  );

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);

  return client;
};

/** A server whose every resource, prompt and completion handler throws. */
const failingServer = (error: unknown) => {
  const fail = async (): Promise<never> => {
    throw error;
  };
  const server = new ViteMCP({ name: "Test", version: "1.0.0" });

  server.addResource({ load: fail, name: "resource", uri: "test://resource" });
  server.addResourceTemplate({
    arguments: [{ complete: fail, name: "id" }],
    load: fail,
    name: "template",
    uriTemplate: "test://items/{id}",
  });
  server.addPrompt({
    arguments: [{ complete: fail, name: "topic" }],
    load: fail,
    name: "prompt",
  });

  return server;
};

const requests: [string, (client: Client) => Promise<unknown>][] = [
  ["a resource", (client) => client.readResource({ uri: "test://resource" })],
  [
    "a resource template",
    (client) => client.readResource({ uri: "test://items/1" }),
  ],
  [
    "a prompt",
    (client) => client.getPrompt({ arguments: { topic: "x" }, name: "prompt" }),
  ],
  [
    "a prompt argument's completion",
    (client) =>
      client.complete({
        argument: { name: "topic", value: "x" },
        ref: { name: "prompt", type: "ref/prompt" },
      }),
  ],
  [
    "a resource template argument's completion",
    (client) =>
      client.complete({
        argument: { name: "id", value: "x" },
        ref: { type: "ref/resource", uri: "test://items/{id}" },
      }),
  ],
];

describe.each(requests)("%s", (_request, send) => {
  it.each([
    [
      "an error with a code of its own",
      Object.assign(new Error("Upstream is unavailable"), {
        code: 14,
        data: { host: "10.0.0.7" },
      }),
    ],
    [
      "a fetch that timed out",
      new DOMException(
        "The operation was aborted due to timeout",
        "TimeoutError",
      ),
    ],
  ])("answers -32603 for %s", async (_error, error) => {
    const client = await connect(failingServer(error));
    const rejection = await send(client).then(
      () => undefined,
      (reason: unknown) => reason,
    );

    expect(rejection).toMatchObject({
      code: ProtocolErrorCode.InternalError,
      message: error.message,
    });
    expect((rejection as ProtocolError).data).toBeUndefined();
  });

  it("keeps the code and data of a ProtocolError", async () => {
    const client = await connect(
      failingServer(
        new ProtocolError(ProtocolErrorCode.InvalidParams, "Unknown account", {
          account: "42",
        }),
      ),
    );

    await expect(send(client)).rejects.toMatchObject({
      code: ProtocolErrorCode.InvalidParams,
      data: { account: "42" },
      message: "Unknown account",
    });
  });
});
