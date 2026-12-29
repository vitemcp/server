/**
 * A tool's structured content goes out as its output schema parses it. That is
 * what `tools/list` advertises — a schema is described by what it produces —
 * and what the SDK client checks a result against, so a schema whose two sides
 * differ refused every result sent as `execute` returned it.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";

import { type } from "arktype";
import * as v from "valibot";
import { expect, test } from "vitest";
import { z } from "zod";
import { z as z43 } from "zod-4-3";
import { z as z3 } from "zod/v3";

import { runWithTestServer, withoutEnvelope } from "./testHarness.js";
import { UserError, ViteMCP } from "./ViteMCP.js";

/** A string piped to its length: what it accepts and produces differ. */
const length = z.object({
  n: z
    .string()
    .transform((text) => text.length)
    .pipe(z.number()),
});

/** Calls the one tool `server` serves, as a client that read `tools/list`. */
const callTool = async (server: ViteMCP) => {
  let result: unknown;

  await runWithTestServer({
    run: async ({ client }) => {
      // The client checks a result against the schema it was listed with.
      await client.listTools();
      result = withoutEnvelope(
        await client.callTool({ arguments: {}, name: "t" }),
      );
    },
    server,
  });

  return result;
};

/** A server with one tool, `execute` returning `payload`. */
const serving = (outputSchema: StandardSchemaV1, payload: unknown) => {
  const server = new ViteMCP({ name: "Test", version: "1.0.0" });

  server.addTool({
    execute: async () => payload as never,
    name: "t",
    outputSchema,
  });

  return server;
};

test("sends what the output schema produces from what execute returned", async () => {
  const server = new ViteMCP({ name: "Test", version: "1.0.0" });

  // Typed by what the schema accepts: this does not compile against what it
  // produces, `{ n: number }`.
  server.addTool({
    execute: async () => ({ n: "abcd" }),
    name: "t",
    outputSchema: length,
  });

  expect(await callTool(server)).toEqual({
    content: [{ text: '{"n":4}', type: "text" }],
    structuredContent: { n: 4 },
  });
});

test.each([
  {
    name: "a Zod default",
    output: {},
    schema: z.object({ n: z.number().default(4) }),
  },
  {
    name: "a key the Zod schema does not declare",
    output: { debug: "trace", n: 4 },
    schema: z.object({ n: z.number() }),
  },
  {
    name: "an ArkType pipe",
    output: { n: "abcd" },
    schema: type({ n: "string" })
      .pipe(({ n }) => ({ n: n.length }))
      .to({ n: "number" }),
  },
  {
    name: "a Valibot transform",
    output: { n: "abcd" },
    schema: v.object({
      n: v.pipe(
        v.string(),
        v.transform((text) => text.length),
      ),
    }),
  },
  {
    name: "a Zod 3 pipe",
    output: { n: "abcd" },
    schema: z3.object({
      n: z3
        .string()
        .transform((text) => text.length)
        .pipe(z3.number()),
    }),
  },
])(
  "sends structured content parsed through $name",
  async ({ output, schema }) => {
    expect(await callTool(serving(schema, output))).toEqual({
      content: [{ text: '{"n":4}', type: "text" }],
      structuredContent: { n: 4 },
    });
  },
);

test("parses the structured content of a full result, and keeps its content", async () => {
  expect(
    await callTool(
      serving(length, {
        content: [{ text: "four", type: "text" }],
        structuredContent: { n: "abcd" },
      }),
    ),
  ).toEqual({
    content: [{ text: "four", type: "text" }],
    structuredContent: { n: 4 },
  });
});

test("writes the text fallback of a structuredContent wrapper for what it parsed to", async () => {
  expect(
    await callTool(serving(length, { structuredContent: { n: "abcd" } })),
  ).toEqual({
    content: [{ text: '{"n":4}', type: "text" }],
    structuredContent: { n: 4 },
  });
});

// The SDK's own check no longer runs on a parsed value (it would parse it a
// second time), so ViteMCP's reports what it reported.
test("reports structured content the schema refuses as the SDK reported it", async () => {
  expect(await callTool(serving(length, { n: 4 }))).toEqual({
    content: [
      {
        text: "Output validation error: Invalid structured content for tool t: n: Invalid input: expected string, received number",
        type: "text",
      },
    ],
    isError: true,
  });
});

test("sends UserError extras as the schema parses them", async () => {
  const server = new ViteMCP({ name: "Test", version: "1.0.0" });

  server.addTool({
    execute: async () => {
      throw new UserError("Something went wrong", { n: "abcd" });
    },
    name: "t",
    outputSchema: length,
  });

  expect(await callTool(server)).toEqual({
    content: [{ text: "Something went wrong", type: "text" }],
    isError: true,
    structuredContent: { n: 4 },
  });
});

// Zod before 4.4 copies the id of `.meta({ id })` into the JSON Schema, beside
// the definition it names, and the SDK client refuses to compile a schema with
// that keyword: it called no tool whose output schema had one.
test("lists and calls a tool whose Zod 4.3 schemas name definitions with an id", async () => {
  const warehouse = z43
    .object({ id: z43.string(), stock: z43.number() })
    .meta({ examples: [{ id: "w1", stock: 1 }], id: "Warehouse" });
  const transfer = { from: { id: "w1", stock: 1 }, to: { id: "w2", stock: 2 } };
  const server = new ViteMCP({ name: "Test", version: "1.0.0" });

  server.addTool({
    execute: async () => transfer,
    name: "transfer",
    outputSchema: z43
      .object({ from: warehouse, to: warehouse })
      .meta({ id: "Transfer" }),
    parameters: z43.object({ from: warehouse }),
  });

  let listed: { inputSchema: unknown; outputSchema?: unknown } | undefined;
  let result: unknown;

  await runWithTestServer({
    run: async ({ client }) => {
      [listed] = (await client.listTools()).tools;
      result = withoutEnvelope(
        await client.callTool({
          arguments: { from: transfer.from },
          name: "transfer",
        }),
      );
    },
    server,
  });

  expect(result).toEqual({
    content: [{ text: JSON.stringify(transfer), type: "text" }],
    structuredContent: transfer,
  });

  // Only the keyword goes: the definition keeps its name, which its `$ref`s
  // point at, and a property or example called `id` stays.
  for (const advertised of [listed?.inputSchema, listed?.outputSchema]) {
    expect(advertised).not.toHaveProperty("id");
    expect(advertised).not.toHaveProperty(["$defs", "Warehouse", "id"]);
    expect(advertised).toMatchObject({
      $defs: {
        Warehouse: {
          examples: [{ id: "w1", stock: 1 }],
          properties: { id: { type: "string" } },
        },
      },
      properties: { from: { $ref: "#/$defs/Warehouse" } },
    });
  }
});

// The SDK client compiles a tool's output schema to check its result, with
// the `u` flag, which refuses an escape that is not needed: the call threw
// before the client looked at the result (fastmcp#767).
const UNNEEDED_ESCAPE = new RegExp(String.raw`^\d{2}\:\d{2}$`);

test.each([
  {
    advertised: "^\\d{2}:\\d{2}$",
    library: "Zod 4",
    outputSchema: z.object({ time: z.string().regex(UNNEEDED_ESCAPE) }),
    time: "09:30",
  },
  {
    advertised: "^https:\\/\\/",
    library: "Zod 3, from startsWith()",
    outputSchema: z3.object({ time: z3.string().startsWith("https://") }),
    time: "https://example.com",
  },
  {
    advertised: "^\\d{2}:\\d{2}$",
    library: "ArkType",
    outputSchema: type({ time: UNNEEDED_ESCAPE }),
    time: "09:30",
  },
  {
    advertised: undefined,
    library: "Zod 4, with a pattern no form of compiles",
    outputSchema: z.object({ time: z.string().regex(/^[\w-:]+$/) }),
    time: "09:30",
  },
])(
  "calls a tool whose $library output schema has a regex the u flag refuses",
  async ({ advertised, outputSchema, time }) => {
    const server = serving(outputSchema, { time });
    let listed: unknown;
    let result: unknown;

    await runWithTestServer({
      run: async ({ client }) => {
        [{ outputSchema: listed }] = (await client.listTools()).tools;
        result = withoutEnvelope(
          await client.callTool({ arguments: {}, name: "t" }),
        );
      },
      server,
    });

    expect(result).toEqual({
      content: [{ text: JSON.stringify({ time }), type: "text" }],
      structuredContent: { time },
    });
    expect(
      (listed as { properties: { time: { pattern?: string } } }).properties.time
        .pattern,
    ).toBe(advertised);
  },
);

test("still validates a result against the regex it advertises without its escapes", async () => {
  const result = await callTool(
    serving(z.object({ time: z.string().regex(UNNEEDED_ESCAPE) }), {
      time: "half past nine",
    }),
  );

  expect(result).toMatchObject({ isError: true });
});
