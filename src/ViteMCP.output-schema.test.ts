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
