/**
 * A resource template's query expression, read as RFC 6570 expands it.
 *
 * Expansion leaves an undefined variable of `{?status,limit}` out, so a URI
 * may hold any of them, in any order, among other parameters. The SDK's
 * matcher wanted every one, in the template's order and alone: a client that
 * filled in `status` alone found no resource behind
 * `pets://list{?status,limit}`.
 *
 * A variable the template's `arguments` require may be left out as well. The
 * URI then goes to a later template that serves it, as in fastmcp#814, and
 * without one, the client is told which argument is missing.
 */
import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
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

const read = async (client: Client, uri: string): Promise<string> => {
  const { contents } = await client.readResource({ uri });

  return (contents[0] as { text: string }).text;
};

describe("a resource template with a query expression", () => {
  const petsServer = () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addResourceTemplate({
      load: async (args) => ({ text: JSON.stringify(args) }),
      name: "Pets",
      uriTemplate: "pets://list{?status,limit}",
    });

    return server;
  };

  it.each([
    ["pets://list?status=sold", { status: "sold" }],
    ["pets://list?limit=5&status=sold&page=2", { limit: "5", status: "sold" }],
    ["pets://list?status=", { status: "" }],
    ["pets://list", {}],
  ])("reads %s", async (uri, args) => {
    const server = petsServer();
    const client = await connect(server);

    try {
      expect(JSON.parse(await read(client, uri))).toEqual(args);
      expect(JSON.parse((await server.embedded(uri)).text!)).toEqual(args);
    } finally {
      await client.close();
    }
  });

  it("does not read a URI whose path is not the template's", async () => {
    const server = petsServer();
    const client = await connect(server);

    try {
      await expect(
        client.readResource({ uri: "pets://list/cats?status=sold" }),
      ).rejects.toThrow("Resource not found");
      await expect(
        server.embedded("pets://list/cats?status=sold"),
      ).rejects.toThrow("Resource not found");
    } finally {
      await client.close();
    }
  });
});

// The SDK's matcher read the fragment into the variable before it, and
// wanted the query, so only a URI with both was read, and that one wrongly
// (fastmcp#823).
describe("a resource template with a fragment expression", () => {
  it.each([
    ["docs://x#frag", { f: "frag", id: "x" }],
    ["docs://x?q=1#frag", { f: "frag", id: "x", q: "1" }],
    ["docs://x?q=1", { id: "x", q: "1" }],
    ["docs://x", { id: "x" }],
  ])("reads %s", async (uri, args) => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addResourceTemplate({
      arguments: [{ name: "id", required: true }, { name: "q" }, { name: "f" }],
      load: async (loaded) => ({ text: JSON.stringify(loaded) }),
      name: "Docs",
      uriTemplate: "docs://{id}{?q}{#f}",
    });

    const client = await connect(server);

    try {
      expect(JSON.parse(await read(client, uri))).toEqual(args);
      expect(JSON.parse((await server.embedded(uri)).text!)).toEqual(args);
    } finally {
      await client.close();
    }
  });
});

describe("a URI that leaves out an argument a template requires", () => {
  const petsByStatusServer = () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addResourceTemplate({
      arguments: [{ name: "status", required: true }],
      load: async ({ status }) => ({ text: `${status} pets` }),
      name: "PetsByStatus",
      uriTemplate: "pets://list{?status}",
    });

    return server;
  };

  it("is read by a later template that serves it", async () => {
    const server = petsByStatusServer();

    server.addResourceTemplate({
      load: async () => ({ text: "all pets" }),
      name: "AllPets",
      uriTemplate: "pets://list",
    });

    const client = await connect(server);

    try {
      expect(await read(client, "pets://list")).toBe("all pets");
      expect(await read(client, "pets://list?status=sold")).toBe("sold pets");
      expect(await server.embedded("pets://list")).toMatchObject({
        text: "all pets",
      });
      expect(await server.embedded("pets://list?status=sold")).toMatchObject({
        text: "sold pets",
      });
    } finally {
      await client.close();
    }
  });

  it("is refused, naming the argument, when no template serves it", async () => {
    const server = petsByStatusServer();
    const client = await connect(server);

    try {
      await expect(
        client.readResource({ uri: "pets://list" }),
      ).rejects.toMatchObject({
        code: ProtocolErrorCode.InvalidParams,
        message: "Resource template 'PetsByStatus' requires argument 'status'",
      });
      await expect(server.embedded("pets://list")).rejects.toThrow(
        "Resource template 'PetsByStatus' requires argument 'status'",
      );
    } finally {
      await client.close();
    }
  });
});
