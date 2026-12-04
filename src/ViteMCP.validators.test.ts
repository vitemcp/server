import type { Client } from "@modelcontextprotocol/client";

import { Ajv } from "ajv";
import { type } from "arktype";
import * as v from "valibot";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { z as z3 } from "zod/v3";

import { runWithTestServer, withoutEnvelope } from "./testHarness.js";
import { ViteMCP } from "./ViteMCP.js";

// The README documents Zod, ArkType and Valibot as supported parameter
// validators (all wired through the Standard Schema spec), but only Zod is
// exercised by the test suite. These tests cover the ArkType and Valibot
// paths end-to-end — JSON Schema exposure in tools/list plus runtime
// validation on tools/call — so a regression in the non-Zod validators or
// their JSON-Schema conversion can't slip through unnoticed.

describe("tool schema registration", () => {
  it("rejects parameters without Standard Schema support before starting a server", () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    expect(() =>
      server.addTool({
        execute: async () => "ok",
        name: "legacy-zod",
        parameters: {} as never,
      }),
    ).toThrow(
      "Tool 'legacy-zod' parameters must implement Standard Schema. If you are using Zod, upgrade to version 3.24 or later.",
    );
  });

  it("rejects output schemas without Standard Schema support before starting a server", () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    expect(() =>
      server.addTool({
        execute: async () => "ok",
        name: "legacy-zod-output",
        outputSchema: {} as never,
      }),
    ).toThrow(
      "Tool 'legacy-zod-output' outputSchema must implement Standard Schema. If you are using Zod, upgrade to version 3.24 or later.",
    );
  });
});

describe("tool parameters via ArkType", () => {
  it("exposes the parameters as JSON Schema in tools/list", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Add two numbers",
      execute: async (args) => String(args.a + args.b),
      name: "add",
      parameters: type({ a: "number", b: "number" }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();

        expect(tools).toHaveLength(1);
        expect(tools[0]).toMatchObject({
          inputSchema: {
            properties: {
              a: { type: "number" },
              b: { type: "number" },
            },
            required: ["a", "b"],
            type: "object",
          },
          name: "add",
        });
      },
      server,
    });
  });

  it("validates and forwards valid arguments to execute", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Add two numbers",
      execute: async (args) => String(args.a + args.b),
      name: "add",
      parameters: type({ a: "number", b: "number" }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { a: 1, b: 2 },
              name: "add",
            }),
          ),
        ).toEqual({
          content: [{ text: "3", type: "text" }],
        });
      },
      server,
    });
  });

  it("rejects invalid arguments before execute runs", async () => {
    let executed = false;
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Add two numbers",
      execute: async (args) => {
        executed = true;
        return String(args.a + args.b);
      },
      name: "add",
      parameters: type({ a: "number", b: "number" }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        // v2 surfaces schema violations as an error *result* rather than a
        // JSON-RPC rejection; either way `execute` must not run.
        const result = await client.callTool({
          arguments: { a: "not-a-number", b: 2 },
          name: "add",
        });
        expect(result.isError).toBe(true);
        expect(executed).toBe(false);
      },
      server,
    });
  });
});

describe("tool parameters via Valibot", () => {
  it("exposes the parameters as JSON Schema in tools/list", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Add two numbers",
      execute: async (args) => String(args.a + args.b),
      name: "add",
      parameters: v.object({ a: v.number(), b: v.number() }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();

        expect(tools).toHaveLength(1);
        expect(tools[0]).toMatchObject({
          inputSchema: {
            properties: {
              a: { type: "number" },
              b: { type: "number" },
            },
            required: ["a", "b"],
            type: "object",
          },
          name: "add",
        });
      },
      server,
    });
  });

  it("validates and forwards valid arguments to execute", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Add two numbers",
      execute: async (args) => String(args.a + args.b),
      name: "add",
      parameters: v.object({ a: v.number(), b: v.number() }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { a: 1, b: 2 },
              name: "add",
            }),
          ),
        ).toEqual({
          content: [{ text: "3", type: "text" }],
        });
      },
      server,
    });
  });

  it("rejects invalid arguments before execute runs", async () => {
    let executed = false;
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Add two numbers",
      execute: async (args) => {
        executed = true;
        return String(args.a + args.b);
      },
      name: "add",
      parameters: v.object({ a: v.number(), b: v.number() }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        // v2 surfaces schema violations as an error *result* rather than a
        // JSON-RPC rejection; either way `execute` must not run.
        const result = await client.callTool({
          arguments: { a: "not-a-number", b: 2 },
          name: "add",
        });
        expect(result.isError).toBe(true);
        expect(executed).toBe(false);
      },
      server,
    });
  });

  it("handles optional parameters", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      description: "Greet someone",
      execute: async (args) => `Hello, ${args.name ?? "world"}`,
      name: "greet",
      parameters: v.object({ name: v.optional(v.string()) }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        expect(
          withoutEnvelope(
            await client.callTool({ arguments: {}, name: "greet" }),
          ),
        ).toEqual({
          content: [{ text: "Hello, world", type: "text" }],
        });
        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { name: "Ada" },
              name: "greet",
            }),
          ),
        ).toEqual({
          content: [{ text: "Hello, Ada", type: "text" }],
        });
      },
      server,
    });
  });
});

/** A Standard Schema from a library xsschema has no converter for. */
const unconvertible = {
  "~standard": {
    validate: (value: unknown) => ({ value: value as Record<string, never> }),
    vendor: "hand-rolled",
    version: 1 as const,
  },
};

// Valibot has no JSON Schema of its own, so its schemas are converted for
// tools/list, while Valibot itself still validates. Closing every object in
// the advertised copy — as inputs are documented to be — must not swallow the
// keys a record or rest schema describes.
describe("Valibot schemas converted to JSON Schema", () => {
  it("keeps a record's value schema, so its keys are accepted", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async (args) => JSON.stringify(args),
      name: "label",
      parameters: v.object({ labels: v.record(v.string(), v.string()) }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();

        expect(tools[0].inputSchema.additionalProperties).toBe(false);
        expect(tools[0].inputSchema.properties?.labels).toMatchObject({
          additionalProperties: { type: "string" },
        });

        // A key the schema does not declare is dropped by Valibot, as Zod
        // drops one, rather than reaching execute.
        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { extra: true, labels: { team: "infra" } },
              name: "label",
            }),
          ),
        ).toEqual({
          content: [{ text: '{"labels":{"team":"infra"}}', type: "text" }],
        });

        const wrongValue = await client.callTool({
          arguments: { labels: { team: 42 } },
          name: "label",
        });
        expect(wrongValue.isError).toBe(true);
      },
      server,
    });
  });

  it("validates with Valibot itself, so a transform reaches execute", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async (args) => `${typeof args.n} ${args.n + 1}`,
      name: "increment",
      parameters: v.object({ n: v.pipe(v.string(), v.transform(Number)) }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;

        // Advertised as what the caller sends: the input side of the transform.
        expect(tool.inputSchema.properties?.n).toEqual({ type: "string" });
        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { n: "41" },
              name: "increment",
            }),
          ),
        ).toEqual({ content: [{ text: "number 42", type: "text" }] });
      },
      server,
    });
  });

  it("enforces a check that JSON Schema cannot express", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async (args) => `hello ${args.name}`,
      name: "greet",
      parameters: v.object({
        name: v.pipe(
          v.string(),
          v.check((name) => name === name.trim(), "must not be padded"),
        ),
      }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;

        expect(tool.inputSchema.properties?.name).toEqual({ type: "string" });

        const padded = await client.callTool({
          arguments: { name: " Ada " },
          name: "greet",
        });
        expect(padded.isError).toBe(true);
        expect(JSON.stringify(padded.content)).toContain("must not be padded");

        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { name: "Ada" },
              name: "greet",
            }),
          ),
        ).toEqual({ content: [{ text: "hello Ada", type: "text" }] });
      },
      server,
    });
  });

  it("keeps an object's rest schema", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async (args) => JSON.stringify(args),
      name: "count",
      parameters: v.objectWithRest({ id: v.string() }, v.number()),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();

        expect(tools[0].inputSchema.additionalProperties).toEqual({
          type: "number",
        });
        expect(
          (
            await client.callTool({
              arguments: { apples: 3, id: "a" },
              name: "count",
            })
          ).isError,
        ).toBeFalsy();
        expect(
          (
            await client.callTool({
              arguments: { apples: "three", id: "a" },
              name: "count",
            })
          ).isError,
        ).toBe(true);
      },
      server,
    });
  });

  it("still closes input objects that declare properties", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async () => "ok",
      name: "own",
      parameters: v.object({ owner: v.looseObject({ name: v.string() }) }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;

        expect(tool.inputSchema.additionalProperties).toBe(false);
        expect(tool.inputSchema.properties?.owner).toMatchObject({
          additionalProperties: false,
        });
      },
      server,
    });
  });

  // `additionalProperties` sees only the `properties` beside it, so closing an
  // object whose keys its branches or a `$ref` declare refused every argument.
  const kindA = v.object({ kind: v.literal("a"), n: v.number() });
  const kindB = v.object({ kind: v.literal("b"), s: v.string() });

  it.each([
    {
      args: { kind: "b", s: "ok" },
      name: "union",
      parameters: v.union([kindA, kindB]),
    },
    {
      args: { kind: "b", s: "ok" },
      name: "variant",
      parameters: v.variant("kind", [kindA, kindB]),
    },
    {
      args: { x: "one", y: 2 },
      name: "intersect",
      parameters: v.intersect([
        v.object({ x: v.string() }),
        v.object({ y: v.number() }),
      ]),
    },
    {
      args: { x: "one" },
      name: "lazy",
      // Converted as a `$ref` to the object, placed in `$defs`.
      parameters: v.lazy(() => v.object({ x: v.string() })),
    },
  ])(
    "leaves open an input whose keys its branches or a reference declare ($name)",
    async ({ args, parameters }) => {
      const server = new ViteMCP({ name: "Test", version: "1.0.0" });

      server.addTool({
        execute: async (input) => JSON.stringify(input),
        name: "branches",
        parameters,
      });

      await runWithTestServer({
        run: async ({ client }) => {
          const [tool] = (await client.listTools()).tools;

          expect(tool.inputSchema.additionalProperties).toBeUndefined();
          // What clients are told the tool takes includes what it does take.
          expect(
            new Ajv({ strict: false }).validate(tool.inputSchema, args),
          ).toBe(true);

          expect(
            withoutEnvelope(
              await client.callTool({ arguments: args, name: "branches" }),
            ),
          ).toEqual({
            content: [{ text: JSON.stringify(args), type: "text" }],
          });
        },
        server,
      });
    },
  );

  it("leaves output schemas as converted, so a record result is not a tool error", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async () => ({ stock: { berlin: 3, paris: 5 } }),
      name: "stock",
      outputSchema: v.object({ stock: v.record(v.string(), v.number()) }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;
        const properties = tool.outputSchema?.properties as
          | Record<string, unknown>
          | undefined;

        expect(tool.outputSchema?.additionalProperties).toBeUndefined();
        expect(properties?.stock).toMatchObject({
          additionalProperties: { type: "number" },
        });

        const result = await client.callTool({ arguments: {}, name: "stock" });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          stock: { berlin: 3, paris: 5 },
        });
      },
      server,
    });
  });

  // The converter describes no transformation. On the output side it kept the
  // type from before one, which is not what the transformation produces.
  it("leaves an output schema open from a transformation on", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      // Only the listing is under test.
      execute: async () => undefined,
      name: "measure",
      outputSchema: v.object({
        length: v.pipe(
          v.string(),
          v.transform((text) => text.length),
        ),
        // A schema after the transformation says what it produces.
        size: v.pipe(
          v.string(),
          v.transform((text) => text.length),
          v.number(),
        ),
      }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;

        expect(tool.outputSchema?.properties).toEqual({
          length: {},
          size: { type: "number" },
        });
      },
      server,
    });
  });

  it("leaves out a tool whose schema cannot be converted, and serves the rest", async () => {
    const error = vi.fn();
    const noop = () => {};
    const server = new ViteMCP({
      logger: { debug: noop, error, info: noop, log: noop, warn: noop },
      name: "Test",
      version: "1.0.0",
    });

    server.addTool({
      execute: async () => "ok",
      name: "healthy",
      parameters: v.object({}),
    });
    server.addTool({
      execute: async () => "unreachable",
      name: "opaque",
      parameters: unconvertible,
    });

    // Before, the failed conversion failed every request, the handshake too.
    await runWithTestServer({
      run: async ({ client }) => {
        for (let request = 0; request < 2; request++) {
          const { tools } = await client.listTools();
          expect(tools.map((tool) => tool.name)).toEqual(["healthy"]);
        }

        expect(
          withoutEnvelope(
            await client.callTool({ arguments: {}, name: "healthy" }),
          ),
        ).toEqual({ content: [{ text: "ok", type: "text" }] });

        // Reported once, not on every request.
        expect(error).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledWith(
          '[ViteMCP error] Tool "opaque" is not served:',
          expect.objectContaining({
            message: expect.stringContaining('vendor "hand-rolled"'),
          }),
        );
      },
      server,
    });
  });

  it("answers an empty tools/list when no tool can be served", async () => {
    const noop = () => {};
    const server = new ViteMCP({
      logger: { debug: noop, error: noop, info: noop, log: noop, warn: noop },
      name: "Test",
      version: "1.0.0",
    });

    server.addTool({
      execute: async () => "unreachable",
      name: "opaque",
      parameters: unconvertible,
    });

    await runWithTestServer({
      run: async ({ client }) => {
        expect((await client.listTools()).tools).toEqual([]);
      },
      server,
    });
  });

  it("explains what to install when @valibot/to-json-schema is missing", async () => {
    vi.doMock("@valibot/to-json-schema", () => {
      throw new Error("Cannot find package '@valibot/to-json-schema'");
    });
    vi.resetModules();

    try {
      const { ViteMCP: FreshViteMCP } = await import("./ViteMCP.js");
      const error = vi.fn();
      const noop = () => {};
      const server = new FreshViteMCP({
        logger: { debug: noop, error, info: noop, log: noop, warn: noop },
        name: "Test",
        version: "1.0.0",
      });

      server.addTool({
        execute: async () => "unreachable",
        name: "add",
        parameters: v.object({ a: v.number() }),
      });

      await runWithTestServer({
        run: async ({ client }) => {
          expect((await client.listTools()).tools).toEqual([]);
          expect(error).toHaveBeenCalledWith(
            '[ViteMCP error] Tool "add" is not served:',
            expect.objectContaining({
              message: expect.stringContaining(
                "npm install @valibot/to-json-schema",
              ),
            }),
          );
        },
        server,
      });
    } finally {
      vi.doUnmock("@valibot/to-json-schema");
      vi.resetModules();
    }
  });
});

// Zod 3 carries no JSON Schema of its own. Converted with zod-to-json-schema's
// defaults, a pipe was described by both of its sides at once, which no value
// is when they differ, and a transform by what it accepts, on either side.
describe("Zod 3 schemas converted to JSON Schema", () => {
  const listTool = async (
    tool: Pick<
      Parameters<ViteMCP["addTool"]>[0],
      "outputSchema" | "parameters"
    >,
  ) => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    // Only the listing is under test.
    server.addTool({ execute: async () => undefined, name: "t", ...tool });

    let listed: Awaited<ReturnType<Client["listTools"]>>["tools"][number];

    await runWithTestServer({
      run: async ({ client }) => {
        [listed] = (await client.listTools()).tools;
      },
      server,
    });

    return listed!;
  };

  it("advertises each side of a pipe by the side the schema stands for", async () => {
    const length = z3.object({
      n: z3
        .string()
        .transform((text) => text.length)
        .pipe(z3.number()),
    });

    const tool = await listTool({ outputSchema: length, parameters: length });

    expect(tool.inputSchema.properties).toEqual({ n: { type: "string" } });
    expect(tool.outputSchema?.properties).toEqual({ n: { type: "number" } });
  });

  it("advertises what an object pipeline produces", async () => {
    const tool = await listTool({
      outputSchema: z3
        .object({ raw: z3.string() })
        .transform(({ raw }) => ({ n: raw.length }))
        .pipe(z3.object({ n: z3.number() })),
    });

    expect(tool.outputSchema?.properties).toEqual({ n: { type: "number" } });
    expect(tool.outputSchema?.required).toEqual(["n"]);
  });

  it("leaves a transform's output open, and its input as it was", async () => {
    const length = z3.object({
      n: z3.string().transform((text) => text.length),
    });

    const tool = await listTool({ outputSchema: length, parameters: length });

    expect(tool.inputSchema.properties).toEqual({ n: { type: "string" } });
    expect(tool.outputSchema?.properties).toEqual({ n: {} });
  });

  it("still describes a refinement by what it refines", async () => {
    const tool = await listTool({
      outputSchema: z3.object({
        n: z3.number().refine((value) => value > 0),
      }),
    });

    expect(tool.outputSchema?.properties).toEqual({ n: { type: "number" } });
  });
});

// Zod and ArkType emit their own JSON Schema, and refuse a schema holding
// something JSON Schema cannot say. The SDK asks for it while it answers
// `tools/list`, for every tool in turn, so one such schema failed the list for
// all of them — though each tool could still be called.
describe("schemas that hold what JSON Schema cannot say", () => {
  const serverWithAdd = (
    logger?: ConstructorParameters<typeof ViteMCP>[0]["logger"],
  ) => {
    const server = new ViteMCP({ logger, name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async ({ a, b }) => String(a + b),
      name: "add",
      parameters: z.object({ a: z.number(), b: z.number() }),
    });

    return server;
  };

  it.each([
    ["a z.date()", z.object({ at: z.date() }), {}],
    ["a z.coerce.date()", z.object({ at: z.coerce.date() }), {}],
    ["a z.bigint()", z.object({ at: z.bigint() }), {}],
    ["an ArkType Date", type({ at: "Date" }), {}],
    [
      "an ArkType narrow()",
      type({ at: type("string").narrow((value) => value.length > 2) }),
      { type: "string" },
    ],
  ])(
    "lists every tool when one's parameters hold %s",
    async (_, parameters, at) => {
      const server = serverWithAdd();

      server.addTool({
        execute: async () => "scheduled",
        name: "schedule",
        parameters,
      });

      await runWithTestServer({
        run: async ({ client }) => {
          const { tools } = await client.listTools();

          expect(tools.map((tool) => tool.name)).toEqual(["add", "schedule"]);
          expect(tools[0].inputSchema).toMatchObject({
            properties: { a: { type: "number" }, b: { type: "number" } },
            required: ["a", "b"],
          });

          // Only the part that cannot be said is left open.
          expect(tools[1].inputSchema).toMatchObject({
            required: ["at"],
            type: "object",
          });
          expect(tools[1].inputSchema.properties).toEqual({ at });
        },
        server,
      });
    },
  );

  it("still validates with the library itself, so a date reaches execute as one", async () => {
    let received: unknown;
    const server = serverWithAdd();

    server.addTool({
      execute: async ({ at }) => {
        received = at;
        return at.toISOString();
      },
      name: "schedule",
      parameters: z.object({ at: z.coerce.date() }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        await client.listTools();

        expect(
          withoutEnvelope(
            await client.callTool({
              arguments: { at: "2026-01-02T03:04:05.000Z" },
              name: "schedule",
            }),
          ),
        ).toEqual({
          content: [{ text: "2026-01-02T03:04:05.000Z", type: "text" }],
        });
        expect(received).toBeInstanceOf(Date);

        const refused = await client.callTool({
          arguments: { at: "not a date" },
          name: "schedule",
        });

        expect(refused.isError).toBe(true);
      },
      server,
    });
  });

  it("describes an output schema the same way", async () => {
    const server = serverWithAdd();

    server.addTool({
      execute: async () => ({ now: new Date(0) }),
      name: "now",
      outputSchema: z.object({ now: z.date() }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const { tools } = await client.listTools();

        expect(tools.map((tool) => tool.name)).toEqual(["add", "now"]);
        expect(tools[1].outputSchema).toMatchObject({
          required: ["now"],
          type: "object",
        });
        expect(tools[1].outputSchema?.properties).toEqual({ now: {} });
      },
      server,
    });
  });

  // The SDK refuses to list an input schema that describes anything but an
  // object, which failed the list for every tool as well.
  it.each([
    ["Zod", z.string()],
    ["Valibot", v.string()],
  ])(
    "leaves out a tool whose %s parameters do not describe an object, and serves the rest",
    async (_, parameters) => {
      const error = vi.fn();
      const noop = () => {};
      const server = serverWithAdd({
        debug: noop,
        error,
        info: noop,
        log: noop,
        warn: noop,
      });

      server.addTool({
        execute: async () => "unreachable",
        name: "scalar",
        parameters,
      });

      await runWithTestServer({
        run: async ({ client }) => {
          for (let request = 0; request < 2; request++) {
            const { tools } = await client.listTools();
            expect(tools.map((tool) => tool.name)).toEqual(["add"]);
          }

          // Reported once, not on every request.
          expect(error).toHaveBeenCalledOnce();
          expect(error).toHaveBeenCalledWith(
            '[ViteMCP error] Tool "scalar" is not served:',
            expect.objectContaining({
              message: expect.stringContaining(
                'this schema describes "string"',
              ),
            }),
          );
        },
        server,
      });
    },
  );

  // A library with no lenient form to ask for: what it throws while the SDK
  // lists the tools failed the list too, rather than its own tool alone.
  it("leaves out a tool whose library refuses its schema outright, and serves the rest", async () => {
    const error = vi.fn();
    const noop = () => {};
    const server = serverWithAdd({
      debug: noop,
      error,
      info: noop,
      log: noop,
      warn: noop,
    });
    const refuse = (): never => {
      throw new Error("this library has no JSON Schema for a clock");
    };

    server.addTool({
      execute: async () => "unreachable",
      name: "opaque",
      parameters: {
        "~standard": {
          jsonSchema: { input: refuse, output: refuse },
          validate: (value: unknown) => ({
            value: value as Record<string, never>,
          }),
          vendor: "hand-rolled",
          version: 1 as const,
        },
      },
    });

    await runWithTestServer({
      run: async ({ client }) => {
        for (let request = 0; request < 2; request++) {
          const { tools } = await client.listTools();
          expect(tools.map((tool) => tool.name)).toEqual(["add"]);
        }

        // Reported once, not on every request.
        expect(error).toHaveBeenCalledOnce();
        expect(error).toHaveBeenCalledWith(
          '[ViteMCP error] Tool "opaque" is not served:',
          expect.objectContaining({
            message: expect.stringContaining("no JSON Schema for a clock"),
          }),
        );
      },
      server,
    });
  });
});

describe("Zod output schemas that intersect objects", () => {
  // In output mode Zod closes each object to the keys it declares, and under
  // `allOf` each operand refused the others' keys: the client rejected every
  // result, though Zod had just produced it.
  it("advertises the intersection as one object, and the client accepts the result", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async () => ({ a: "x", b: 1 }),
      name: "merge",
      outputSchema: z
        .object({ a: z.string() })
        .and(z.object({ b: z.number().optional() })),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;

        expect(tool.outputSchema).toMatchObject({
          additionalProperties: false,
          properties: { a: { type: "string" }, b: { type: "number" } },
          required: ["a"],
          type: "object",
        });
        expect(tool.outputSchema).not.toHaveProperty("allOf");

        const result = await client.callTool({ arguments: {}, name: "merge" });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({ a: "x", b: 1 });
      },
      server,
    });
  });

  it("leaves another library's intersection as converted", async () => {
    // Valibot closes only a strict object, which refuses the other operand's
    // keys at runtime too: merging would describe results it never returns.
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async () => ({ a: "x" }),
      name: "strict",
      outputSchema: v.intersect([
        v.strictObject({ a: v.string() }),
        v.strictObject({ b: v.optional(v.number()) }),
      ]),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const [tool] = (await client.listTools()).tools;

        expect(tool.outputSchema).toHaveProperty("allOf");
      },
      server,
    });
  });

  it("merges one nested in the result, too", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      execute: async () => ({
        items: [{ a: "x", b: 1 }],
        pair: { a: "y", b: 2 },
      }),
      name: "nested",
      outputSchema: z.object({
        items: z.array(
          z.object({ a: z.string() }).and(z.object({ b: z.number() })),
        ),
        pair: z.object({ a: z.string() }).and(z.object({ b: z.number() })),
      }),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        // The client checks a result against the schema it was listed with.
        await client.listTools();

        const result = await client.callTool({ arguments: {}, name: "nested" });

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).toEqual({
          items: [{ a: "x", b: 1 }],
          pair: { a: "y", b: 2 },
        });
      },
      server,
    });
  });

  it("still validates with the library, which refuses what the schema does not allow", async () => {
    const server = new ViteMCP({ name: "Test", version: "1.0.0" });

    server.addTool({
      // Typed against the schema, which this result breaks on purpose.
      execute: (async () => ({ a: "x" })) as never,
      name: "missing",
      outputSchema: z
        .object({ a: z.string() })
        .and(z.object({ b: z.number() })),
    });

    await runWithTestServer({
      run: async ({ client }) => {
        const result = await client.callTool({
          arguments: {},
          name: "missing",
        });

        expect(result.isError).toBe(true);
      },
      server,
    });
  });
});
