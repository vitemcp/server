import { createHash } from "crypto";
import {
  chmod,
  mkdir,
  readdir,
  rm,
  stat,
  utimes,
  writeFile,
} from "fs/promises";
import { join } from "path";
import { setTimeout as delay } from "timers/promises";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { DiskStore } from "./diskStore.js";

/**
 * Counts and optionally parks directory walks so a cleanup sweep can be held
 * open deterministically. Everything else delegates to the real `fs/promises`,
 * so the rest of this file is unaffected.
 */
const readdirGate = vi.hoisted(() => ({
  blocked: null as null | Promise<void>,
  count: 0,
  onCall: null as (() => void) | null,
}));

/**
 * Codes the next renames fail with instead of reaching the real `fs/promises`,
 * as a Windows rename does while another handle has the entry open.
 */
const renameFailures = vi.hoisted(() => ({
  calls: 0,
  codes: [] as string[],
}));

/** Codes the next reads fail with instead of reaching the real `fs/promises`. */
const readFileFailures = vi.hoisted(() => ({ codes: [] as string[] }));

/**
 * Stands in for every rename while set, so that one can behave as on Windows,
 * which opens the file first and moves it afterwards.
 */
const renameStandIn = vi.hoisted(() => ({
  move: null as ((source: string, destination: string) => Promise<void>) | null,
}));

/** Runs once after the next read, before the content is handed back. */
const afterRead = vi.hoisted(() => ({
  once: null as (() => Promise<void>) | null,
}));

vi.mock("fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("fs/promises")>();

  return {
    ...actual,
    readdir: async (...args: Parameters<typeof actual.readdir>) => {
      readdirGate.count += 1;
      readdirGate.onCall?.();

      if (readdirGate.blocked) {
        await readdirGate.blocked;
      }

      return actual.readdir(...args);
    },
    readFile: async (...args: Parameters<typeof actual.readFile>) => {
      const code = readFileFailures.codes.shift();

      if (code) {
        throw Object.assign(new Error(`${code}: read`), { code });
      }

      const content = await actual.readFile(...args);
      const hook = afterRead.once;

      afterRead.once = null;
      await hook?.();

      return content;
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      renameFailures.calls += 1;

      const code = renameFailures.codes.shift();

      if (code) {
        throw Object.assign(new Error(`${code}: rename`), { code });
      }

      if (renameStandIn.move) {
        return renameStandIn.move(String(args[0]), String(args[1]));
      }

      return actual.rename(...args);
    },
  };
});

const TEST_DIR = join(process.cwd(), ".test-disk-store");

/**
 * The file a key's entry is stored in. Spelled out rather than asked of the
 * store, since entries already on disk depend on it staying put.
 */
const entryName = (key: string) =>
  `sha256.${createHash("sha256").update(key).digest("hex")}.json`;

/** A store in `TEST_DIR`, its warnings held back, both undone after the test. */
const storeWithWarnings = () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const store = new DiskStore({ directory: TEST_DIR });

  onTestFinished(() => {
    warn.mockRestore();
    store.destroy();
  });

  return { store, warn };
};

describe("DiskStore", () => {
  beforeAll(async () => {
    // Clean up any leftover test directory
    try {
      await rm(TEST_DIR, { force: true, recursive: true });
    } catch {
      // Ignore errors
    }
  });

  afterEach(() => {
    readdirGate.blocked = null;
    readdirGate.count = 0;
    readdirGate.onCall = null;
    afterRead.once = null;
    readFileFailures.codes = [];
    renameFailures.calls = 0;
    renameFailures.codes = [];
    renameStandIn.move = null;
  });

  afterEach(async () => {
    // Clean up after each test
    try {
      await rm(TEST_DIR, { force: true, recursive: true });
    } catch {
      // Ignore errors
    }
  });

  afterAll(async () => {
    // Final cleanup
    try {
      await rm(TEST_DIR, { force: true, recursive: true });
    } catch {
      // Ignore errors
    }
  });

  it("should create directory if it doesn't exist", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    // Save a value to trigger directory creation
    await store.save("test", "value");

    const files = await readdir(TEST_DIR);
    expect(files.length).toBe(1);

    store.destroy();
  });

  describe("a directory that cannot be used", () => {
    it.each([
      { message: /not a directory/, path: TEST_DIR, where: "is a file" },
      {
        message: /ENOTDIR/,
        path: join(TEST_DIR, "store"),
        where: "is below a file",
      },
    ])(
      "should reject save() rather than end the process when the path $where",
      async ({ message, path }) => {
        await writeFile(TEST_DIR, "");

        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const unhandled: unknown[] = [];
        const onUnhandled = (reason: unknown) => unhandled.push(reason);
        process.on("unhandledRejection", onUnhandled);

        try {
          const store = new DiskStore({ directory: path });

          // Long enough for the constructor's own check to settle.
          await new Promise((resolve) => setTimeout(resolve, 50));

          await expect(store.save("key", "value")).rejects.toThrow(message);
          expect(unhandled).toEqual([]);
          expect(error).toHaveBeenCalledWith(
            "Failed to prepare storage directory:",
            expect.objectContaining({
              message: expect.stringMatching(message),
            }),
          );

          store.destroy();
        } finally {
          process.off("unhandledRejection", onUnhandled);
          error.mockRestore();
        }
      },
    );
  });

  it("should save and retrieve values", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    await store.save("key1", { data: "value1" });
    await store.save("key2", "value2");

    const value1 = await store.get("key1");
    const value2 = await store.get("key2");

    expect(value1).toEqual({ data: "value1" });
    expect(value2).toBe("value2");

    store.destroy();
  });

  it("should return null for non-existent keys", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    const value = await store.get("nonexistent");

    expect(value).toBeNull();

    store.destroy();
  });

  it("should delete values", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    await store.save("key", "value");
    let value = await store.get("key");
    expect(value).toBe("value");

    await store.delete("key");
    value = await store.get("key");
    expect(value).toBeNull();

    store.destroy();
  });

  it("should handle TTL expiration", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    // Save with 1 second TTL
    await store.save("key", "value", 1);

    // Should exist immediately
    let value = await store.get("key");
    expect(value).toBe("value");

    // Wait for expiration
    await new Promise((resolve) => setTimeout(resolve, 1100));

    // Should be null after expiration
    value = await store.get("key");
    expect(value).toBeNull();

    store.destroy();
  });

  // 0 is falsy, so it read as no lifetime at all, and an entry saved already
  // expired was kept for good (fastmcp#703). The clock is held still, so the
  // entry is read in the very millisecond it expires.
  it.each([0, -1])(
    "should expire an entry saved with a TTL of %s at once",
    async (ttl) => {
      vi.useFakeTimers({ now: 1_700_000_000_000, toFake: ["Date"] });
      const store = new DiskStore({ directory: TEST_DIR });

      try {
        await store.save("read", "value", ttl);
        await store.save("taken", "value", ttl);
        await store.save("swept", "value", ttl);

        expect(await store.get("read")).toBeNull();
        expect(await store.take("taken")).toBeNull();

        await store.cleanup();

        expect(await store.size()).toBe(0);
      } finally {
        store.destroy();
        vi.useRealTimers();
      }
    },
  );

  // JSON writes Infinity as null, which compares as 0, so the entry read back
  // as long expired and was gone at once, where MemoryTokenStorage kept it
  // (fastmcp#800).
  it.each([Infinity, 1e308])(
    "should keep an entry saved with a TTL of %s",
    async (ttl) => {
      const store = new DiskStore({ directory: TEST_DIR });

      try {
        await store.save("read", "value", ttl);
        await store.save("taken", "value", ttl);
        await store.save("swept", "value", ttl);

        expect(await store.get("read")).toBe("value");
        expect(await store.take("taken")).toBe("value");

        await store.cleanup();

        expect(await store.size()).toBe(2);
      } finally {
        store.destroy();
      }
    },
  );

  // A sweep is housekeeping: an interval that held the event loop open would
  // stop a process that has nothing else to do from exiting.
  it("should not keep the process alive for its cleanup sweep", () => {
    const store = new DiskStore({ directory: TEST_DIR });

    expect(store["cleanupInterval"]?.hasRef()).toBe(false);

    store.destroy();
  });

  // Node fires a timer set past 2³¹ − 1 ms after 1 ms instead, so a sweep
  // meant to run next to never walked the whole directory in a loop. So does
  // an interval of 0, less, or NaN, which is taken as the default instead.
  it.each([Infinity, 0, -1, Number.NaN])(
    "should not sweep in a loop when cleanupIntervalMs is %s",
    async (cleanupIntervalMs) => {
      const store = new DiskStore({ cleanupIntervalMs, directory: TEST_DIR });
      const cleanup = vi.spyOn(store, "cleanup");

      await delay(30);

      expect(cleanup).not.toHaveBeenCalled();

      store.destroy();
    },
  );

  it("should sweep on a short cleanupIntervalMs as given", async () => {
    const store = new DiskStore({ cleanupIntervalMs: 5, directory: TEST_DIR });
    const cleanup = vi.spyOn(store, "cleanup");

    await delay(50);

    expect(cleanup).toHaveBeenCalled();

    store.destroy();
  });

  it("should clean up expired entries", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    // Save items with short TTL
    await store.save("key1", "value1", 1);
    await store.save("key2", "value2", 1);
    await store.save("key3", "value3", 3600); // 1 hour

    // Wait for expiration
    await new Promise((resolve) => setTimeout(resolve, 1100));

    // Run cleanup
    await store.cleanup();

    // Only key3 should remain
    const size = await store.size();
    expect(size).toBe(1);

    const value3 = await store.get("key3");
    expect(value3).toBe("value3");

    store.destroy();
  });

  // A read that fails says nothing of the entry, which was deleted for it,
  // and a live token or session with it (fastmcp#758).
  it.each(["EACCES", "EBUSY", "EIO", "EMFILE"])(
    "should keep an entry whose file fails to read with %s",
    async (code) => {
      const { store, warn } = storeWithWarnings();
      await store.save("key", "value", 3600);
      readFileFailures.codes.push(code);

      await store.cleanup();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0]?.[0]).toMatch(/keeping it/);
      expect(await store.get("key")).toBe("value");
    },
  );

  it("should say nothing of an entry deleted before cleanup reads it", async () => {
    const { store, warn } = storeWithWarnings();
    await store.save("key", "value", 3600);
    readFileFailures.codes.push("ENOENT");

    await store.cleanup();

    expect(warn).not.toHaveBeenCalled();
  });

  it.each(["{", "", "null"])(
    "should delete a corrupted entry file containing %j",
    async (content) => {
      const { store, warn } = storeWithWarnings();
      await store.save("key", "value", 3600);
      await writeFile(join(TEST_DIR, "broken.json"), content);

      await store.cleanup();

      expect(await readdir(TEST_DIR)).toEqual([entryName("key")]);
      expect(warn).toHaveBeenCalledTimes(1);
    },
  );

  it("should not start a second sweep while one is in flight", async () => {
    const store = new DiskStore({ directory: TEST_DIR });
    await store.save("key1", "value1", 3600);

    let release!: () => void;
    const sweepEntered = new Promise<void>((resolve) => {
      readdirGate.onCall = resolve;
    });
    readdirGate.blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    readdirGate.count = 0;

    const first = store.cleanup();
    const second = store.cleanup();

    // The first sweep is now parked inside readdir. The second must have
    // joined it rather than walking the directory again.
    await sweepEntered;
    expect(readdirGate.count).toBe(1);

    release();
    await Promise.all([first, second]);
    expect(readdirGate.count).toBe(1);

    // Once the guard clears, a later call sweeps again.
    readdirGate.blocked = null;
    readdirGate.onCall = null;
    await store.cleanup();
    expect(readdirGate.count).toBe(2);

    store.destroy();
  });

  it("should sanitize keys to prevent directory traversal", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    await store.save("../../../malicious", "value");
    const value = await store.get("../../../malicious");

    expect(value).toBe("value");

    // Verify file was created in the correct directory
    const files = await readdir(TEST_DIR);
    expect(files).toEqual([entryName("../../../malicious")]);

    store.destroy();
  });

  it("should keep keys that differ only in punctuation or case apart", async () => {
    const store = new DiskStore({ directory: TEST_DIR });
    // The first three used to share `client_a_b.json`, and so did the last
    // wherever letter case is folded, as it is on macOS and Windows.
    const keys = ["client:a.b", "client:a_b", "client/a/b", "client:A.B"];

    for (const key of keys) {
      await store.save(key, key);
    }

    for (const key of keys) {
      expect(await store.get(key)).toBe(key);
    }
    expect(await store.size()).toBe(keys.length);

    await store.delete("client:a.b");

    expect(await store.get("client:a.b")).toBeNull();
    expect(await store.get("client:a_b")).toBe("client:a_b");

    store.destroy();
  });

  it("should not give the key away in the file name", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    await store.save("code:an-authorization-code", "value");

    const files = await readdir(TEST_DIR);
    expect(files).toEqual([entryName("code:an-authorization-code")]);
    expect(files[0]).not.toContain("an-authorization-code");

    store.destroy();
  });

  it("should store a key too long for a file name", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new DiskStore({ directory: TEST_DIR });
    const key = `client:https://example.com/${"a/".repeat(200)}`;

    await store.save(key, "value");

    expect(await store.get(key)).toBe("value");
    expect(await store.take(key)).toBe("value");
    // A miss, which used to be logged as ENAMETOOLONG.
    expect(await store.get(key)).toBeNull();
    expect(await readdir(TEST_DIR)).toEqual([]);
    expect(error).not.toHaveBeenCalled();

    error.mockRestore();
    store.destroy();
  });

  describe("entries an earlier version wrote", () => {
    const writeLegacy = async (name: string, value: unknown) => {
      await mkdir(TEST_DIR, { recursive: true });
      await writeFile(
        join(TEST_DIR, name),
        JSON.stringify({ expiresAt: Number.MAX_SAFE_INTEGER, value }),
      );
    };

    it("should still be read, taken and deleted", async () => {
      const store = new DiskStore({ directory: TEST_DIR });

      await writeLegacy("code_abc.json", "old");
      expect(await store.get("code:abc")).toBe("old");
      expect(await store.take("code:abc")).toBe("old");
      expect(await store.get("code:abc")).toBeNull();

      await writeLegacy("code_abc.json", "old");
      await store.delete("code:abc");
      expect(await readdir(TEST_DIR)).toEqual([]);

      store.destroy();
    });

    it("should be replaced, not shadowed, by a save", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await writeLegacy("code_abc.json", "old");

      await store.save("code:abc", "new");

      expect(await readdir(TEST_DIR)).toEqual([entryName("code:abc")]);
      expect(await store.take("code:abc")).toBe("new");
      // Spent, so the old file must not hand it out again.
      expect(await store.take("code:abc")).toBeNull();

      store.destroy();
    });

    it("should be cleared by a save without touching another key's entry", async () => {
      const store = new DiskStore({ directory: TEST_DIR });

      // `a_3ab.json` is where an earlier version kept `a_3ab`, and what
      // escaping `:` as `_3a` would name the file of `a:b`.
      await store.save("a:b", "colon");
      await store.save("a_3ab", "underscore");

      expect(await store.get("a:b")).toBe("colon");
      expect(await store.get("a_3ab")).toBe("underscore");

      store.destroy();
    });
  });

  it("should handle concurrent operations", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    // Run multiple save operations concurrently
    await Promise.all([
      store.save("key1", "value1"),
      store.save("key2", "value2"),
      store.save("key3", "value3"),
      store.save("key4", "value4"),
      store.save("key5", "value5"),
    ]);

    // Verify all values
    const values = await Promise.all([
      store.get("key1"),
      store.get("key2"),
      store.get("key3"),
      store.get("key4"),
      store.get("key5"),
    ]);

    expect(values).toEqual(["value1", "value2", "value3", "value4", "value5"]);

    store.destroy();
  });

  // writeFile() truncates before it writes, so overwriting an entry in place
  // left a moment in which the file was empty or half-written.
  describe("overwriting an entry", () => {
    // Large enough that the write is not over before a reader gets in.
    const value = { blob: "x".repeat(100_000) };

    it("should never report the key as missing to a concurrent get()", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("key", value);

      const reads: unknown[] = [];

      for (let i = 0; i < 20; i++) {
        const [, read] = await Promise.all([
          store.save("key", value),
          store.get("key"),
        ]);
        reads.push(read);
      }

      expect(reads.filter((read) => read === null)).toHaveLength(0);

      store.destroy();
    });

    it("should not be deleted as corrupt by a concurrent cleanup()", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("key", value);

      for (let i = 0; i < 20; i++) {
        await Promise.all([store.save("key", value), store.cleanup()]);

        expect(await store.get("key")).toEqual(value);
      }

      store.destroy();
    });

    it("should not leave temporary files behind", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("key", "first");
      await store.save("key", "second");

      expect(await readdir(TEST_DIR)).toEqual([entryName("key")]);

      store.destroy();
    });

    it("should remove the temporary file when the entry cannot be replaced", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      const error = vi.spyOn(console, "error").mockImplementation(() => {});

      // A directory where the entry belongs, which rename() cannot replace.
      await mkdir(join(TEST_DIR, entryName("key")), { recursive: true });

      await expect(store.save("key", "value")).rejects.toThrow();
      expect(await readdir(TEST_DIR)).toEqual([entryName("key")]);

      error.mockRestore();
      store.destroy();
    });

    // Windows can refuse to replace a file another handle has open, so a get()
    // or cleanup() reading the entry at that instant failed the save outright.
    describe("when Windows refuses the rename for a moment", () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

      const runOn = (value: NodeJS.Platform) =>
        Object.defineProperty(process, "platform", { ...platform, value });

      afterEach(() => {
        Object.defineProperty(process, "platform", platform);
      });

      it.each(["EPERM", "EACCES", "EBUSY"])(
        "should replace the entry once %s passes",
        async (code) => {
          runOn("win32");
          const store = new DiskStore({ directory: TEST_DIR });
          await store.save("key", "first");

          renameFailures.calls = 0;
          renameFailures.codes = [code, code];
          await store.save("key", "second");

          expect(renameFailures.calls).toBe(3);
          expect(await store.get("key")).toBe("second");
          expect(await readdir(TEST_DIR)).toEqual([entryName("key")]);

          store.destroy();
        },
      );

      it("should give up after five retries, leaving the entry in place", async () => {
        runOn("win32");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const store = new DiskStore({ directory: TEST_DIR });
        await store.save("key", "first");

        renameFailures.calls = 0;
        renameFailures.codes = new Array<string>(6).fill("EPERM");

        await expect(store.save("key", "second")).rejects.toMatchObject({
          code: "EPERM",
        });
        expect(renameFailures.calls).toBe(6);
        expect(await store.get("key")).toBe("first");
        expect(await readdir(TEST_DIR)).toEqual([entryName("key")]);

        error.mockRestore();
        store.destroy();
      });

      it("should not retry an error that will not pass", async () => {
        runOn("win32");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const store = new DiskStore({ directory: TEST_DIR });

        renameFailures.codes = ["ENOSPC"];

        await expect(store.save("key", "value")).rejects.toMatchObject({
          code: "ENOSPC",
        });
        expect(renameFailures.calls).toBe(1);
        expect(await readdir(TEST_DIR)).toEqual([]);

        error.mockRestore();
        store.destroy();
      });

      it("should not retry on another platform", async () => {
        runOn("linux");
        const error = vi.spyOn(console, "error").mockImplementation(() => {});
        const store = new DiskStore({ directory: TEST_DIR });

        renameFailures.codes = ["EPERM"];

        await expect(store.save("key", "value")).rejects.toMatchObject({
          code: "EPERM",
        });
        expect(renameFailures.calls).toBe(1);

        error.mockRestore();
        store.destroy();
      });
    });
  });

  it("should count stored items", async () => {
    const store = new DiskStore({ directory: TEST_DIR });

    expect(await store.size()).toBe(0);

    await store.save("key1", "value1");
    expect(await store.size()).toBe(1);

    await store.save("key2", "value2");
    expect(await store.size()).toBe(2);

    await store.delete("key1");
    expect(await store.size()).toBe(1);

    store.destroy();
  });

  it("should use custom file extension", async () => {
    const store = new DiskStore({
      directory: TEST_DIR,
      fileExtension: ".dat",
    });

    await store.save("key", "value");

    const files = await readdir(TEST_DIR);
    expect(files[0]).toMatch(/\.dat$/);

    store.destroy();
  });

  describe("take", () => {
    it("should return the value and remove it", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("take-key", { token: "secret" });

      expect(await store.take("take-key")).toEqual({ token: "secret" });
      expect(await store.get("take-key")).toBeNull();

      store.destroy();
    });

    it("should return null for a missing key", async () => {
      const store = new DiskStore({ directory: TEST_DIR });

      expect(await store.take("no-such-key")).toBeNull();

      store.destroy();
    });

    it("should hand the value to exactly one of several concurrent callers", async () => {
      // The exclusive claim is what makes single-use safe when several
      // processes share the directory.
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("contended-key", "value");

      const results = await Promise.all([
        store.take("contended-key"),
        store.take("contended-key"),
        store.take("contended-key"),
      ]);

      expect(results.filter((result) => result !== null)).toEqual(["value"]);

      store.destroy();
    });

    // Windows opens the file, then moves it, so a rename of an entry that
    // another caller has just moved away succeeds as well, moving it on from
    // there. Claimed by that rename, the value went to both callers when the
    // first had read it before the second moved it (fastmcp#820).
    it("should hand the value to one caller when two renames of its entry succeed", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("contended-key", "value");

      const { rename } =
        await vi.importActual<typeof import("fs/promises")>("fs/promises");
      let movedTo: string | undefined;
      let moveOn: (() => Promise<void>) | undefined;
      let read = false;

      renameStandIn.move = async (source, destination) => {
        if (movedTo === undefined || read) {
          movedTo ??= destination;
          return rename(source, destination);
        }

        // Opened before the first rename moved the entry, this one moves it
        // on from there once the first caller has read it.
        const from = movedTo;

        await new Promise<void>((resolve, reject) => {
          moveOn = () => rename(from, destination).then(resolve, reject);
        });
      };
      afterRead.once = async () => {
        read = true;
        await moveOn?.();
      };

      const results = await Promise.all([
        store.take("contended-key"),
        store.take("contended-key"),
      ]);

      expect(results.filter((result) => result !== null)).toEqual(["value"]);

      store.destroy();
    });

    // Moved into its claim before it is read, an entry is gone for get() as
    // soon as it is claimed, and a value saved for the key meanwhile is left
    // for the next caller rather than deleted with the one taken.
    it("should treat the key as taken from the moment it is claimed", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("key", "first");
      let during: unknown;

      afterRead.once = async () => {
        during = await store.get("key");
        await store.save("key", "second");
      };

      expect(await store.take("key")).toBe("first");
      expect(during).toBeNull();
      expect(await store.take("key")).toBe("second");

      store.destroy();
    });

    it("should leave an entry to the caller that has claimed it", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("claimed-key", "value");
      const claim = join(TEST_DIR, `${entryName("claimed-key")}.claim`);
      await mkdir(claim);

      expect(await store.take("claimed-key")).toBeNull();
      expect(await store.get("claimed-key")).toBe("value");

      await rm(claim, { recursive: true });
      expect(await store.take("claimed-key")).toBe("value");

      store.destroy();
    });

    it("should let cleanup() remove only claims left behind, with what they hold", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("abandoned-key", "value");
      await store.save("busy-key", "value");
      // Left before the entry was moved in, left after, and still at work.
      const before = join(TEST_DIR, `${entryName("abandoned-key")}.claim`);
      const after = join(TEST_DIR, `${entryName("spent-key")}.claim`);
      const busy = join(TEST_DIR, `${entryName("busy-key")}.claim`);
      await mkdir(before);
      await mkdir(after);
      await writeFile(
        join(after, "entry"),
        JSON.stringify({ expiresAt: Number.MAX_SAFE_INTEGER, value: "spent" }),
      );
      await mkdir(busy);
      const twoMinutesAgo = new Date(Date.now() - 120_000);
      await utimes(before, twoMinutesAgo, twoMinutesAgo);
      await utimes(after, twoMinutesAgo, twoMinutesAgo);

      await store.cleanup();

      expect((await readdir(TEST_DIR)).sort()).toEqual(
        [
          entryName("abandoned-key"),
          entryName("busy-key"),
          `${entryName("busy-key")}.claim`,
        ].sort(),
      );
      expect(await store.take("abandoned-key")).toBe("value");
      expect(await store.take("busy-key")).toBeNull();

      store.destroy();
    });

    it("should claim the entry once Windows lets go of it", async () => {
      const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

      Object.defineProperty(process, "platform", {
        ...platform,
        value: "win32",
      });
      onTestFinished(() => {
        Object.defineProperty(process, "platform", platform);
      });

      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("key", "value");

      renameFailures.calls = 0;
      renameFailures.codes = ["EPERM", "EBUSY"];

      expect(await store.take("key")).toBe("value");
      expect(renameFailures.calls).toBe(3);
      expect(await readdir(TEST_DIR)).toEqual([]);

      store.destroy();
    });

    it("should not leave claim files behind", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      await store.save("claim-key", "value");
      await store.take("claim-key");

      const files = await readdir(TEST_DIR);
      expect(files.filter((file) => file.includes(".claim"))).toHaveLength(0);

      store.destroy();
    });
  });

  // Windows has no POSIX mode bits, so `mode` is ignored there.
  describe.skipIf(process.platform === "win32")("file permissions", () => {
    it("should keep stored credentials unreadable by group and other", async () => {
      const store = new DiskStore({ directory: TEST_DIR });

      // The directory too: an earlier version named an entry after its key,
      // so listing it gave an authorization code away.
      await store.save("code:an-authorization-code", {
        accessToken: "AT",
        refreshToken: "RT",
      });

      const [directoryMode, fileMode] = await Promise.all([
        stat(TEST_DIR).then((stats) => stats.mode),
        stat(join(TEST_DIR, entryName("code:an-authorization-code"))).then(
          (stats) => stats.mode,
        ),
      ]);

      expect(directoryMode & 0o077).toBe(0);
      expect(fileMode & 0o077).toBe(0);

      store.destroy();
    });

    it("should tighten an entry left with a looser mode when it is next written", async () => {
      const store = new DiskStore({ directory: TEST_DIR });
      const file = join(TEST_DIR, entryName("token-key"));

      // As an entry written by an earlier version would have been.
      await store.save("token-key", { accessToken: "AT-old" });
      await chmod(file, 0o644);

      await store.save("token-key", { accessToken: "AT-new" });

      expect((await stat(file)).mode & 0o077).toBe(0);

      store.destroy();
    });
  });
});
