import { createConnection } from "node:net";
import { describe, expect, it } from "vitest";

import { allocateTestPort } from "./testHarness.js";
import { ServerState, ViteMCP } from "./ViteMCP.js";

const isListening = (port: number) =>
  new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });

    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
  });

const onPort = (port: number) => ({
  httpStream: { port },
  transportType: "httpStream" as const,
});

describe("ViteMCP start on a port in use", () => {
  // The listener's `error` event had no handler: `start()` never settled, and
  // the error was thrown where no caller could catch it.
  it("rejects, and starts on a free port afterwards", async () => {
    const holder = new ViteMCP({ name: "Holder", version: "1.0.0" });
    await holder.start(onPort(0));

    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    try {
      await expect(server.start(onPort(holder.port!))).rejects.toMatchObject({
        code: "EADDRINUSE",
      });
      expect(server.serverState).toBe(ServerState.Error);

      await server.start(onPort(0));

      expect(server.serverState).toBe(ServerState.Running);
      expect(await isListening(server.port!)).toBe(true);
    } finally {
      await server.stop();
      await holder.stop();
    }
  });
});

// Each `start()` and `stop()` ran as it came, and found the server half-way
// through the one before it (fastmcp#766).
describe("ViteMCP start() and stop() called without waiting", () => {
  it("refuses a second start() during the first, and leaves its port free", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });
    const port = await allocateTestPort();

    const first = server.start(onPort(0));
    const second = server.start(onPort(port));

    try {
      await expect(first).resolves.toBeUndefined();
      await expect(second).rejects.toThrow(
        "ViteMCP is already running on HTTP",
      );
      expect(await isListening(port)).toBe(false);
      expect(await isListening(server.port!)).toBe(true);
    } finally {
      await server.stop();
    }
  });

  // The listener was closed before it came up, and `start()` never settled.
  it("lets a start() finish before a stop() called during it", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });
    const port = await allocateTestPort();

    const starting = server.start(onPort(port));
    const stopping = server.stop();

    await expect(starting).resolves.toBeUndefined();
    await expect(stopping).resolves.toBeUndefined();
    expect(await isListening(port)).toBe(false);
    expect(server.serverState).toBe(ServerState.Stopped);
  });

  it("settles stop() called twice at once", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    await server.start(onPort(0));
    const port = server.port!;

    await expect(Promise.all([server.stop(), server.stop()])).resolves.toEqual([
      undefined,
      undefined,
    ]);
    expect(await isListening(port)).toBe(false);
    expect(server.serverState).toBe(ServerState.Stopped);
  });

  // The second start() found the server the stop() had not finished with, and
  // was refused as already running, so nothing was left listening.
  it("ends running after start(), stop() and start() back to back", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });
    const port = await allocateTestPort();

    try {
      await Promise.all([
        server.start(onPort(port)),
        server.stop(),
        server.start(onPort(port)),
      ]);

      expect(server.serverState).toBe(ServerState.Running);
      expect(await isListening(port)).toBe(true);
    } finally {
      await server.stop();
    }

    expect(await isListening(port)).toBe(false);
  });

  it("starts after a start() that failed, called right behind it", async () => {
    const holder = new ViteMCP({ name: "Holder", version: "1.0.0" });
    await holder.start(onPort(0));

    const server = new ViteMCP({ name: "Test", version: "1.0.0" });
    const failing = server.start(onPort(holder.port!));
    const next = server.start(onPort(0));

    try {
      await expect(failing).rejects.toMatchObject({ code: "EADDRINUSE" });
      await expect(next).resolves.toBeUndefined();
      expect(server.serverState).toBe(ServerState.Running);
    } finally {
      await server.stop();
      await holder.stop();
    }
  });
});
