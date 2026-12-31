/**
 * Only `true` from `canAccess` shows what it guards.
 *
 * An `async` `canAccess`, which its type does not allow but plain JavaScript
 * does, answers a promise, and taken for what it was, a promise showed the
 * tool to every caller, whatever it would have resolved to: one meant to admit
 * only admins admitted everyone. Anything but a boolean hides it instead.
 */
import { describe, expect, it, vi } from "vitest";

import { runWithTestServer } from "./testHarness.js";
import { type Logger, ViteMCP } from "./ViteMCP.js";

const quietLogger = (): Logger => ({
  debug: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  log: vi.fn(),
  warn: vi.fn(),
});

describe("a canAccess that answers anything but a boolean", () => {
  it("hides what it guards, and says why unless the answer is a refusal's", async () => {
    const logger = quietLogger();
    const server = new ViteMCP({ logger, name: "Test", version: "1.0.0" });
    const answering = (name: string, answer: () => unknown) =>
      server.addTool({
        canAccess: answer as () => boolean,
        execute: async () => name,
        name,
      });

    answering("admitted", () => true);
    answering("refused", () => false);
    answering("resolving", async () => false);
    // Nothing awaits it, so it must not surface as an unhandled rejection.
    answering("rejecting", async () => {
      throw new Error("acl lookup failed");
    });
    answering("truthy", () => "yes");
    answering("nothing", () => undefined);
    server.addPrompt({
      canAccess: (async () => true) as unknown as () => boolean,
      load: async () => "",
      name: "greet",
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();
        await client.listTools();

        expect(tools.map((tool) => tool.name)).toEqual(["admitted"]);
        expect(await client.listPrompts()).toMatchObject({ prompts: [] });
      },
      server,
    });

    expect(
      vi.mocked(logger.warn).mock.calls.map(([message]) => message),
    ).toEqual([
      "[ViteMCP warning] Tool 'resolving' is hidden, since its canAccess returned a promise: canAccess must return true or false, synchronously",
      "[ViteMCP warning] Tool 'rejecting' is hidden, since its canAccess returned a promise: canAccess must return true or false, synchronously",
      "[ViteMCP warning] Tool 'truthy' is hidden, since its canAccess returned something other than a boolean: canAccess must return true or false, synchronously",
      "[ViteMCP warning] Prompt 'greet' is hidden, since its canAccess returned a promise: canAccess must return true or false, synchronously",
    ]);
  });
});
