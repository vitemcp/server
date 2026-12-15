import { randomUUID } from "crypto";
import { execa } from "execa";
import { existsSync } from "fs";
import { rm, writeFile } from "fs/promises";
import { createRequire } from "module";
import { dirname, join } from "path";
import { pathToFileURL } from "url";

/**
 * The script `vitemcp validate` runs to check that a server file loads.
 *
 * The file arrives as `process.argv[1]` rather than being spliced into this
 * source. Spliced into a string literal, a Windows path loses its backslashes
 * to the child's own parser (`C:\Users\dev\server.ts` reaches the import as
 * `C:Usersdevserver.ts`), and a quote or `#` in any path breaks the import —
 * each reported to the user as a problem with their file.
 *
 * It exits as soon as the import settles, once its verdict is flushed. A
 * server file normally starts its transport on load, which would otherwise
 * keep this process, and the command waiting on it, alive forever.
 *
 * It imports nothing but the file. A bare specifier in a `-e` script resolves
 * from the working directory, not from the file, so importing
 * `@vitemcp/server` here failed any file whose project was not the directory
 * the command ran in — `vitemcp validate packages/app/server.ts` from the root
 * of a monorepo — before the file's own imports, which do resolve from beside
 * it, were tried.
 */
export const STRUCTURE_CHECK_SCRIPT = `
(async () => {
  let failure;

  try {
    await import(process.argv[1]);
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
  }

  if (failure === undefined) {
    process.stdout.write(
      "[ViteMCP] ✓ Server structure validation passed\\n",
      () => process.exit(0),
    );
  } else {
    process.stderr.write(
      "[ViteMCP] ✗ Server structure validation failed: " + failure + "\\n",
      () => process.exit(1),
    );
  }
})();
`;

/**
 * Compiler options for a file with no `tsconfig.json` above it. The compiler's
 * own defaults target ES5, which rejects top-level await and the `#private`
 * members in `@vitemcp/server`'s declarations, so no server file could pass.
 */
const STANDALONE_COMPILER_OPTIONS = {
  allowImportingTsExtensions: true,
  module: "esnext",
  moduleResolution: "bundler",
  skipLibCheck: true,
  target: "es2022",
};

/**
 * What the throwaway config overrides in the project's own. `composite`
 * demands that every file the server imports be listed as a root, and only the
 * server file is; `incremental` writes a `.tsbuildinfo` named after the
 * throwaway config into the project.
 *
 * `composite` also implies `declaration`, which `declarationMap`,
 * `emitDeclarationOnly` and `isolatedDeclarations` each require, so a composite
 * project may set them without it — and with `composite` off, its check failed
 * with TS5069. Nothing is emitted, so they are switched off as well.
 */
const PROJECT_OVERRIDES = {
  composite: false,
  declarationMap: false,
  emitDeclarationOnly: false,
  incremental: false,
  isolatedDeclarations: false,
};

/**
 * Build the argv for the structure check.
 *
 * An argv array rather than a shell string, as in `buildDevCommand`, so nothing
 * has to be quoted. The file is converted to a `file:` URL here, so the child
 * imports it as given and never has to build the URL itself; and the child is
 * the Node binary running this CLI, so no PATH lookup is involved.
 *
 * Given the project's tsx loader (see `resolveTsxLoader`), the child imports
 * the file through it, so the file loads the way `vitemcp dev` runs it. tsx
 * registers itself with `module.register()`, which Node 26 deprecates
 * (DEP0205); that warning alone is switched off, because it would otherwise be
 * replayed with a failure as though the file had caused it.
 */
export const buildStructureCheckCommand = (
  file: string,
  {
    execPath = process.execPath,
    tsxLoader,
  }: { execPath?: string; tsxLoader?: string } = {},
): [string, ...string[]] => [
  execPath,
  ...(tsxLoader ? ["--disable-warning=DEP0205", "--import", tsxLoader] : []),
  "-e",
  STRUCTURE_CHECK_SCRIPT,
  pathToFileURL(file).href,
];

/**
 * Build the argv for the type check. An argv array for the same reason as the
 * structure check: through a shell, a path containing a space reaches `tsc` as
 * several root files.
 */
export const buildTypeCheckCommand = (
  config: string,
  strict = false,
): [string, ...string[]] => [
  "npx",
  "tsc",
  "--noEmit",
  "--project",
  config,
  ...(strict ? ["--strict"] : []),
];

/**
 * Build the throwaway config that type-checks one file.
 *
 * `tsc` ignores `tsconfig.json` whenever a file is named on its command line
 * and falls back to defaults no server file passes, so the file is named in a
 * config that extends the project's own instead. `include: []` keeps an
 * inherited `include` from pulling the rest of the project in.
 */
export const buildTypeCheckConfig = (file: string, tsconfig?: string): string =>
  JSON.stringify(
    tsconfig
      ? {
          compilerOptions: PROJECT_OVERRIDES,
          extends: tsconfig,
          files: [file],
          include: [],
        }
      : {
          compilerOptions: STANDALONE_COMPILER_OPTIONS,
          files: [file],
          include: [],
        },
    null,
    2,
  );

/**
 * The `tsconfig.json` that governs a file in `dir`: the nearest one at or above
 * it, which is also the one an editor checks the file against.
 */
export const findTsconfig = (dir: string): string | undefined => {
  for (let current = dir; ; current = dirname(current)) {
    const candidate = join(current, "tsconfig.json");

    if (existsSync(candidate)) {
      return candidate;
    }

    if (dirname(current) === current) {
      return undefined;
    }
  }
};

/**
 * The output of a failed check, for replaying to the user.
 *
 * `tsc` writes its diagnostics to stdout, and only a failure to launch it
 * reaches stderr, so reading stderr alone reported every real type error with
 * no detail. The structure check explains itself on stderr.
 *
 * A command that printed nothing either never started — `npx` is not on the
 * PATH, so spawning it failed with ENOENT — or was killed by a signal. Either
 * is reported by the cause execa gives, where the user saw a bare "failed"
 * line with no reason. One that exited non-zero having printed nothing has no
 * cause to give, and is still empty.
 */
export const formatCommandFailure = (result: {
  originalMessage?: unknown;
  signal?: unknown;
  stderr?: unknown;
  stdout?: unknown;
}): string => {
  const output = [result.stderr, result.stdout]
    .map((stream) => (typeof stream === "string" ? stream.trim() : ""))
    .filter(Boolean)
    .join("\n");

  if (output) {
    return output;
  }

  if (typeof result.originalMessage === "string" && result.originalMessage) {
    return result.originalMessage;
  }

  return typeof result.signal === "string"
    ? `Command was killed with ${result.signal}`
    : "";
};

/**
 * What to add when the structure check fails without tsx. Plain Node rejects
 * TypeScript that tsx runs, so the failure may be the loader's rather than the
 * file's. Nothing for a JavaScript file, which loads the same either way.
 */
export const missingTsxHint = (
  file: string,
  tsxLoader: string | undefined,
): string | undefined =>
  tsxLoader || !/\.[cm]?tsx?$/i.test(file)
    ? undefined
    : "[ViteMCP] tsx is not installed in this project, so the file was loaded with plain Node, which rejects `.js` imports of `.ts` files and syntax such as enums. Install tsx to validate the file the way `vitemcp dev` runs it: npm install --save-dev tsx";

/**
 * The project's tsx loader, as a `file:` URL for `--import`, or `undefined`
 * when the project does not have tsx installed.
 *
 * `vitemcp dev` runs a server file with tsx, but plain Node only strips types:
 * it rejects a `.js` import of a `.ts` file, and syntax it would have to
 * transform, such as an enum. So without tsx, a file `dev` ran fine failed the
 * check.
 *
 * Looked up in the `node_modules` at or above the file, as an `import` from the
 * file would look, so it is the tsx of the project the file belongs to.
 * `require.resolve` alone also searches `NODE_PATH`, which can point outside
 * the project: pnpm's bin shims set it to a store. A URL, because `--import`
 * takes a specifier, which a Windows path is not.
 */
export const resolveTsxLoader = (file: string): string | undefined => {
  for (let current = dirname(file); ; current = dirname(current)) {
    const manifest = join(current, "node_modules", "tsx", "package.json");

    if (existsSync(manifest)) {
      try {
        return pathToFileURL(createRequire(manifest).resolve("tsx")).href;
      } catch {
        // Installed, but without the loader `--import tsx` would load.
        return undefined;
      }
    }

    if (dirname(current) === current) {
      return undefined;
    }
  }
};

/**
 * Type-check `file` under the compiler options of the project it belongs to.
 *
 * The throwaway config is written beside the project's own rather than to the
 * OS temp directory, because the compiler resolves type packages — the `types`
 * option and every visible `@types` package — from the config's directory. It
 * is removed before this returns, so a caller may exit straight away.
 */
export const runTypeCheck = async (file: string, strict = false) => {
  const tsconfig = findTsconfig(dirname(file));
  const config = join(
    dirname(tsconfig ?? file),
    `tsconfig.vitemcp-validate-${randomUUID()}.json`,
  );

  await writeFile(config, buildTypeCheckConfig(file, tsconfig), {
    flag: "wx",
  });

  try {
    const [command, ...args] = buildTypeCheckCommand(config, strict);

    return await execa(command, args, { reject: false });
  } finally {
    await rm(config, { force: true });
  }
};
