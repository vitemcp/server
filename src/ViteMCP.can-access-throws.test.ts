/**
 * A `canAccess` that throws hides what it guards, as a refusal would.
 *
 * Every request builds the whole server, filtering each tool, prompt, resource
 * and resource template through its `canAccess`, so one check that threw —
 * an ACL lookup that failed, say — failed every request, whatever it asked
 * for, public tools included (fastmcp#798).
 */
import { describe, expect, it, vi } from "vitest";

import { runWithTestServer } from "./testHarness.js";
import { type Logger, ViteMCP } from "./ViteMCP.js";

const failing = () => {
  throw new Error("acl lookup failed");
};

const quietLogger = (): Logger => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
});

describe("a canAccess that throws", () => {
  it("hides what it guards and serves the rest", async () => {
    const logger = quietLogger();
    const server = new ViteMCP({ logger, name: "Test", version: "1.0.0" });

    server.addTool({ execute: async () => "pong", name: "ping" });
    server.addTool({
      canAccess: failing,
      execute: async () => "",
      name: "audit",
    });
    server.addTool({
      execute: async (_args, context) =>
        server.embedded("docs://secret", context).then(
          () => "found",
          (error: Error) => error.message,
        ),
      name: "embed",
    });
    server.addResource({
      load: async () => ({ text: "public" }),
      name: "Public",
      uri: "docs://public",
    });
    server.addResource({
      canAccess: failing,
      load: async () => ({ text: "secret" }),
      name: "Secret",
      uri: "docs://secret",
    });
    server.addResourceTemplate({
      arguments: [{ name: "name" }],
      canAccess: failing,
      load: async () => ({ text: "log" }),
      name: "Logs",
      uriTemplate: "logs://{name}",
    });
    server.addPrompt({ load: async () => "hello", name: "greet" });
    server.addPrompt({
      canAccess: failing,
      load: async () => "",
      name: "leak",
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();
        const { resources } = await client.listResources();
        const { resourceTemplates } = await client.listResourceTemplates();
        const { prompts } = await client.listPrompts();

        expect(tools.map((tool) => tool.name)).toEqual(["ping", "embed"]);
        expect(resources.map((resource) => resource.uri)).toEqual([
          "docs://public",
        ]);
        expect(resourceTemplates).toEqual([]);
        expect(prompts.map((prompt) => prompt.name)).toEqual(["greet"]);

        expect(
          await client.callTool({ arguments: {}, name: "ping" }),
        ).toMatchObject({ content: [{ text: "pong", type: "text" }] });
        expect(
          await client.callTool({ arguments: {}, name: "embed" }),
        ).toMatchObject({
          content: [{ text: expect.stringContaining("docs://secret") }],
        });
        await expect(
          client.readResource({ uri: "docs://secret" }),
        ).rejects.toThrow();
      },
      server,
    });

    // Once each, however many requests asked.
    expect(
      vi.mocked(logger.warn).mock.calls.map(([message]) => message),
    ).toEqual([
      "[ViteMCP warning] Tool 'audit' is hidden, since its canAccess threw: acl lookup failed",
      "[ViteMCP warning] Resource 'Secret' is hidden, since its canAccess threw: acl lookup failed",
      "[ViteMCP warning] Resource template 'Logs' is hidden, since its canAccess threw: acl lookup failed",
      "[ViteMCP warning] Prompt 'leak' is hidden, since its canAccess threw: acl lookup failed",
    ]);
  });
});
