import { createConnection } from "node:net";
import { describe, expect, it } from "vitest";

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
