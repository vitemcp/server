import { execa } from "execa";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  buildDevCommand,
  buildDevConfig,
  DEV_SERVER_NAME,
} from "./devCommand.js";

// fastmcp#700
describe("vitemcp dev", () => {
  it.each([
    { args: ["--tool"], error: "--tool requires a single non-empty name" },
    { args: ["--tool", ""], error: "--tool requires a single non-empty name" },
    { args: ["-t", "  "], error: "--tool requires a single non-empty name" },
    {
      args: ["--tool", "add", "-t", "subtract"],
      error: "--tool requires a single non-empty name",
    },
    {
      args: ["--tool", "add", "--args", '{"a":1}', "--args", '{"a":2}'],
      error: "--args takes a single JSON value",
    },
  ])("refuses $args before starting anything", async ({ args, error }) => {
    const result = await execa(
      process.execPath,
      [
        "--import",
        "tsx",
        join(import.meta.dirname, "vitemcp.ts"),
        "dev",
        "server.ts",
        "--verbose",
        ...args,
      ],
      // npx out of reach, should the check ever let a command through.
      { env: { PATH: "" }, reject: false },
    );

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain(`[ViteMCP Error] ${error}`);
    expect(result.stdout).not.toContain("Starting server");
  });

  it("passes a single name and JSON value on to mcp-cli", async () => {
    const result = await execa(
      process.execPath,
      [
        "--import",
        "tsx",
        join(import.meta.dirname, "vitemcp.ts"),
        "dev",
        "server.ts",
        "--verbose",
        "--tool",
        "add",
        "--args",
        '{"a":1}',
      ],
      // npx cannot start, so the command is printed and goes no further.
      { env: { PATH: "" }, reject: false },
    );

    expect(result.stdout).toContain('call-tool dev:add --args {"a":1}');
    expect(result.stderr).not.toContain("requires a single");
  });
});

describe("buildDevCommand", () => {
  it("launches the interactive inspector when no tool is given", () => {
    expect(buildDevCommand({ file: "server.ts" })).toEqual([
      "npx",
      "@wong2/mcp-cli",
      "--",
      "npx",
      "tsx",
      "server.ts",
    ]);
  });

  it("adds --watch to the interactive command", () => {
    expect(buildDevCommand({ file: "server.ts", watch: true })).toEqual([
      "npx",
      "@wong2/mcp-cli",
      "--",
      "npx",
      "tsx",
      "--watch",
      "server.ts",
    ]);
  });

  it("builds a non-interactive call-tool command", () => {
    expect(
      buildDevCommand({
        configPath: "/tmp/cfg.json",
        file: "server.ts",
        tool: "add",
      }),
    ).toEqual([
      "npx",
      "@wong2/mcp-cli",
      "-c",
      "/tmp/cfg.json",
      "call-tool",
      `${DEV_SERVER_NAME}:add`,
    ]);
  });

  it("forwards tool args via --args", () => {
    expect(
      buildDevCommand({
        configPath: "/tmp/cfg.json",
        file: "server.ts",
        tool: "add",
        toolArgs: '{"a":1,"b":2}',
      }),
    ).toEqual([
      "npx",
      "@wong2/mcp-cli",
      "-c",
      "/tmp/cfg.json",
      "call-tool",
      `${DEV_SERVER_NAME}:add`,
      "--args",
      '{"a":1,"b":2}',
    ]);
  });

  it("passes tool args through verbatim, without shell quoting", () => {
    const command = buildDevCommand({
      configPath: "/tmp/cfg.json",
      file: "server.ts",
      tool: "echo",
      toolArgs: `{"text":"it's"}`,
    });

    expect(command.at(-1)).toBe(`{"text":"it's"}`);
  });

  // On Windows npx is a batch file, so cmd.exe reads the arguments a second
  // time, with these characters outside the JSON's quotes, and a line break
  // ends the command (fastmcp#757).
  it.each([{ text: "R&D <a> | b^2 > c" }, { text: 'say "hi" & C:\\R&D' }])(
    "keeps the value of $text in tool args, without characters cmd.exe reads",
    (args) => {
      const toolArgs = buildDevCommand({
        configPath: "/tmp/cfg.json",
        file: "server.ts",
        tool: "echo",
        toolArgs: JSON.stringify(args, null, 2),
      }).at(-1)!;

      expect(toolArgs).not.toMatch(/[&<>^|\r\n]/);
      expect(JSON.parse(toolArgs)).toEqual(args);
    },
  );

  it("leaves tool args that are not JSON for mcp-cli to report", () => {
    const command = buildDevCommand({
      configPath: "/tmp/cfg.json",
      file: "server.ts",
      tool: "echo",
      toolArgs: "{a&b}",
    });

    expect(command.at(-1)).toBe("{a&b}");
  });

  it("keeps paths containing spaces intact", () => {
    const command = buildDevCommand({
      configPath: "/tmp/my configs/cfg.json",
      file: "server.ts",
      tool: "add",
    });

    expect(command).toContain("/tmp/my configs/cfg.json");
  });

  it("requires a config path in non-interactive mode", () => {
    expect(() => buildDevCommand({ file: "server.ts", tool: "add" })).toThrow(
      /configPath is required/,
    );
  });

  it("gets --watch and the file past mcp-cli's own option parsing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "vitemcp-dev-"));
    const output = join(dir, "argv.json");
    const recorder = join(dir, "record.cjs");

    try {
      // mcp-cli hands the server a minimal environment, so the output path is
      // written into the recorder rather than passed to it.
      await writeFile(
        recorder,
        `require("node:fs").writeFileSync(${JSON.stringify(output)}, JSON.stringify(process.argv.slice(2)));`,
      );

      const args = buildDevCommand({
        file: "server with spaces.ts",
        watch: true,
      }).slice(2);

      // The installed mcp-cli, starting an argv recorder in place of `npx tsx`.
      args.splice(args.indexOf("npx"), 2, process.execPath, recorder);

      await execa(
        process.execPath,
        [
          createRequire(import.meta.url).resolve("@wong2/mcp-cli/src/cli.js"),
          ...args,
        ],
        {
          // mcp-cli keeps its settings in the user's config directory.
          env: { APPDATA: dir, XDG_CONFIG_HOME: dir },
          // It fails once the recorder exits without speaking MCP.
          reject: false,
          timeout: 10_000,
        },
      );

      expect(JSON.parse(await readFile(output, "utf8"))).toEqual([
        "--watch",
        "server with spaces.ts",
      ]);
    } finally {
      await rm(dir, { force: true, recursive: true });
    }
  });
});

describe("buildDevConfig", () => {
  it("registers the dev server with an inline tsx command", () => {
    const config = JSON.parse(buildDevConfig("server.ts"));

    expect(config.mcpServers[DEV_SERVER_NAME]).toEqual({
      args: ["tsx", "server.ts"],
      command: "npx",
    });
  });

  it("never watches, because a non-interactive call runs the server once", () => {
    const config = JSON.parse(buildDevConfig("server.ts"));

    expect(config.mcpServers[DEV_SERVER_NAME].args).not.toContain("--watch");
  });
});
