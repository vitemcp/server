/**
 * `prompts/get` describes a prompt the way `prompts/list` does.
 *
 * The SDK answers `prompts/get` with exactly what the prompt's handler
 * returns, and that was `messages` alone: a client that heads a prompt with
 * `GetPromptResult.description` showed nothing for a prompt `prompts/list` had
 * described.
 */
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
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

const MESSAGES = [{ content: { text: "Hello", type: "text" }, role: "user" }];

describe("prompts/get", () => {
  it.each([
    ["a string", async () => "Hello"],
    ["messages", async () => ({ messages: MESSAGES })],
  ])(
    "returns the prompt's description when load returns %s",
    async (_, load) => {
      const server = new ViteMCP({ name: "Test", version: "1.0.0" });
      server.addPrompt({ description: "Greets the user", load, name: "greet" });
      const client = await connect(server);

      const result = await client.getPrompt({ name: "greet" });

      expect(result.description).toBe("Greets the user");
      expect(result.messages).toEqual(MESSAGES);
    },
  );

  it("leaves the description out for a prompt that has none", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });
    server.addPrompt({ load: async () => "Hello", name: "greet" });
    const client = await connect(server);

    const result = await client.getPrompt({ name: "greet" });

    expect(result).not.toHaveProperty("description");
    expect(result.messages).toEqual(MESSAGES);
  });
});
