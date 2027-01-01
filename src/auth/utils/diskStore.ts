/**
 * Disk-based Token Storage Implementation
 * Provides persistent file-based storage for OAuth tokens and transaction state
 */

import { createHash, randomUUID } from "crypto";
import {
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "fs/promises";
import { join } from "path";
import { setTimeout as delay } from "timers/promises";

import type { TokenStorage } from "../types.js";

import { intervalDelay } from "../../timerDelay.js";

export interface DiskStoreOptions {
  /**
   * How often to run cleanup (in milliseconds). One that is not a positive
   * number, such as 0, means the default.
   * @default 60000 (1 minute)
   */
  cleanupIntervalMs?: number;

  /**
   * Directory path for storing data
   */
  directory: string;

  /**
   * File extension for stored files
   * @default ".json"
   */
  fileExtension?: string;
}

/** The file name length limit of common filesystems. */
const MAX_FILE_NAME_BYTES = 255;

/**
 * Suffix of the directory with which take() claims an entry. It follows the
 * extension, so cleanup() and size() do not count a claim as an entry.
 */
const CLAIM_SUFFIX = ".claim";

/**
 * How long a claim may stand before cleanup() takes it for one that a process
 * left behind when it died holding it.
 */
const STALE_CLAIM_MS = 60_000;

interface StorageEntry {
  expiresAt: number;
  value: unknown;
}

/**
 * Disk-based token storage with TTL support
 * Persists tokens to filesystem for survival across server restarts
 */
export class DiskStore implements TokenStorage {
  private cleanupInFlight: null | Promise<void> = null;
  private cleanupInterval: NodeJS.Timeout | null = null;
  private directory: string;
  private fileExtension: string;

  constructor(options: DiskStoreOptions) {
    this.directory = options.directory;
    this.fileExtension = options.fileExtension || ".json";

    // Created up front, but nothing can await a constructor: a directory that
    // cannot be used — a file, or below one — rejected with no handler, which
    // ends a Node process before the code that made the store could catch it.
    // Reported instead. save() checks again and rejects with the error.
    this.ensureDirectory().catch((error: unknown) => {
      console.error("Failed to prepare storage directory:", error);
    });

    // Start periodic cleanup
    this.cleanupInterval = setInterval(
      () => void this.cleanup(),
      intervalDelay(options.cleanupIntervalMs, 60000),
    );
    // Housekeeping only: it must not keep a process alive that has nothing else
    // to do.
    this.cleanupInterval.unref?.();
  }

  /**
   * Clean up expired entries.
   *
   * A sweep walks the whole directory and reads every entry, so on a large
   * store it can outlast the cleanup interval. Callers arriving while one is
   * running — the timer below, the OAuth proxy's own cleanup timer, or a
   * direct call — join the sweep in flight instead of starting a second walk
   * over the same files, which would only make a slow sweep slower.
   */
  async cleanup(): Promise<void> {
    this.cleanupInFlight ??= this.runCleanup().finally(() => {
      this.cleanupInFlight = null;
    });

    return this.cleanupInFlight;
  }

  /**
   * Delete a value
   */
  async delete(key: string): Promise<void> {
    for (const filePath of this.getFilePaths(key)) {
      try {
        await rm(filePath);
      } catch (error) {
        // File might not exist, which is fine
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          console.error(`Failed to delete key ${key}:`, error);
        }
      }
    }
  }

  /**
   * Destroy the storage and clear cleanup interval
   */
  destroy(): void {
    if (this.cleanupInterval) {
      clearInterval(this.cleanupInterval);
      this.cleanupInterval = null;
    }
  }

  /**
   * Retrieve a value. Rejects if the entry exists but cannot be read.
   */
  async get(key: string): Promise<null | unknown> {
    for (const filePath of this.getFilePaths(key)) {
      let content: string;

      try {
        content = await retryWhileInUse(() => readFile(filePath, "utf-8"));
      } catch (error) {
        // Not stored under this name: try the next one
        if ((error as NodeJS.ErrnoException).code === "ENOENT") {
          continue;
        }

        console.error(`Failed to read key ${key}:`, error);
        throw unavailable(error);
      }

      try {
        const entry: StorageEntry = JSON.parse(content);

        // Check if expired. `force`, so that a concurrent cleanup() removing
        // it first does not read as "not here" and fall through to a stale
        // entry under the legacy name.
        if (entry.expiresAt <= Date.now()) {
          await rm(filePath, { force: true });
          return null;
        }

        return entry.value;
      } catch (error) {
        // File is corrupted
        console.error(`Failed to read key ${key}:`, error);
        return null;
      }
    }

    return null;
  }

  /**
   * Save a value with optional TTL
   */
  async save(key: string, value: unknown, ttl?: number): Promise<void> {
    await this.ensureDirectory();

    const filePath = this.getFilePath(key);
    // Only an absent lifetime is none: 0 is falsy, and an entry saved with it,
    // which is to say already expired, was kept for good.
    const expiry =
      ttl === undefined ? Number.MAX_SAFE_INTEGER : Date.now() + ttl * 1000;
    // An infinite one is none too, as `MemoryTokenStorage` takes it, and so is
    // one too long to count, as 1e308 seconds is in milliseconds. JSON writes
    // Infinity as `null`, which compares as 0, so the entry read back as long
    // expired and was gone at once (fastmcp#800).
    const expiresAt = expiry === Infinity ? Number.MAX_SAFE_INTEGER : expiry;

    const entry: StorageEntry = {
      expiresAt,
      value,
    };

    // Written beside the entry and renamed over it, because writeFile()
    // truncates before it writes: a get() landing in between read an empty
    // file and reported the key missing, and a cleanup() sweep deleted it as
    // corrupt. rename() is atomic on POSIX filesystems, so a reader sees the
    // old entry or the new one. The temporary name does not end in the
    // extension, so cleanup() and size() pass over it.
    const tempPath = `${filePath}.${randomUUID()}.tmp`;

    try {
      // 0o600: entries hold authorization codes, access and refresh tokens and
      // PKCE verifiers, so nothing outside the owning user should read them.
      // Node only applies `mode` when it creates the file, and every save
      // creates one, so an entry carried over from an earlier version with a
      // looser mode is tightened the next time it is written.
      await writeFile(tempPath, JSON.stringify(entry, null, 2), {
        encoding: "utf-8",
        mode: 0o600,
      });
      await retryWhileInUse(() => rename(tempPath, filePath));
    } catch (error) {
      await rm(tempPath, { force: true });
      console.error(`Failed to save key ${key}:`, error);
      throw error;
    }

    // An entry an earlier version wrote, named after the key, would otherwise
    // come back once this one is taken or deleted — a spent single-use code
    // among them. Never another key's current entry: no earlier version put a
    // `.` before the extension, and every current name has one.
    const legacyPath = this.getLegacyFilePath(key);

    if (legacyPath !== undefined) {
      await rm(legacyPath, { force: true });
    }
  }

  /**
   * Get the number of stored items
   */
  async size(): Promise<number> {
    try {
      await this.ensureDirectory();
      const files = await readdir(this.directory);
      return files.filter((f) => f.endsWith(this.fileExtension)).length;
    } catch {
      return 0;
    }
  }

  /**
   * Atomically retrieve a value and delete it.
   *
   * A caller claims an entry by creating the directory `<entry>.claim`, which
   * mkdir() does for exactly one of the callers racing for it, in this process
   * or another, on every platform. Only that caller moves the entry into its
   * claim, reads it there and removes them both. That is what makes
   * single-use authorization codes safe when more than one process shares the
   * directory.
   *
   * The rename alone was the claim, which POSIX grants to one caller. Windows
   * opens the file and moves it afterwards, so several renames of one entry
   * succeeded, each moving it on from where the last had put it, and a caller
   * that had read it before the next one moved it was handed the value along
   * with that one (fastmcp#820). Moved rather than read in place, the entry is
   * gone for get() at once, and a value saved for the key meanwhile is kept.
   *
   * Rejects, and keeps the entry, if it exists but cannot be claimed, moved or
   * read. Moved into its claim and then found unreadable, an entry was deleted
   * with the claim, and a refresh token spent for good (fastmcp#837).
   */
  async take(key: string): Promise<null | unknown> {
    for (const filePath of this.getFilePaths(key)) {
      const claimPath = `${filePath}${CLAIM_SUFFIX}`;

      try {
        // Checked first, so that a key with no entry here is not claimed
        await retryWhileInUse(() => stat(filePath));
        await retryWhileInUse(() => mkdir(claimPath, { mode: 0o700 }));
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;

        if (code === "ENOENT") {
          continue;
        }

        // Another caller is taking it
        if (code === "EEXIST") {
          return null;
        }

        console.error(`Failed to take key ${key}:`, error);
        throw unavailable(error);
      }

      try {
        const claimedPath = join(claimPath, "entry");

        try {
          await retryWhileInUse(() => rename(filePath, claimedPath));
        } catch (error) {
          // Taken by another caller between the check and the claim
          if ((error as NodeJS.ErrnoException).code === "ENOENT") {
            continue;
          }

          console.error(`Failed to take key ${key}:`, error);
          throw unavailable(error);
        }

        let content: string;

        try {
          content = await retryWhileInUse(() => readFile(claimedPath, "utf-8"));
        } catch (error) {
          console.error(`Failed to take key ${key}:`, error);
          await putBack(claimedPath, filePath);
          throw unavailable(error);
        }

        try {
          const entry: StorageEntry = JSON.parse(content);

          return entry.expiresAt <= Date.now() ? null : entry.value;
        } catch (error) {
          // File is corrupted
          console.error(`Failed to take key ${key}:`, error);
          return null;
        }
      } finally {
        // cleanup() removes a claim that cannot be removed now
        await rm(claimPath, { force: true, recursive: true }).catch(() => {});
      }
    }

    return null;
  }

  /**
   * Ensure storage directory exists
   */
  private async ensureDirectory(): Promise<void> {
    try {
      const stats = await stat(this.directory);
      if (!stats.isDirectory()) {
        throw new Error(`Path ${this.directory} exists but is not a directory`);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // 0o700, so no one else can list it. Current names are digests, but
        // earlier versions named an entry after its key, and a client code is
        // stored under `code:<the authorization code>`: a listable directory
        // was enough to harvest them, no read permission required. Applies
        // only to a directory this call creates; an existing one is left as
        // configured.
        await mkdir(this.directory, { mode: 0o700, recursive: true });
      } else {
        throw error;
      }
    }
  }

  /**
   * Get file path for a key.
   *
   * Named after the key's SHA-256 digest, not the key itself. A digest cannot
   * climb out of the directory, gives distinct keys distinct files (letter
   * case included, which macOS and Windows fold by default), always fits the
   * 255-byte file name limit, and keeps a directory listing from giving the
   * keys away. The `.` sets it apart from every name an earlier version
   * wrote, none of which has one before the extension.
   */
  private getFilePath(key: string): string {
    const digest = createHash("sha256").update(key).digest("hex");
    return join(this.directory, `sha256.${digest}${this.fileExtension}`);
  }

  /**
   * Where a key's entry may be: its own file, then the one an earlier version
   * would have written, so that entries persisted before an upgrade survive
   * it.
   */
  private getFilePaths(key: string): string[] {
    const legacyPath = this.getLegacyFilePath(key);

    return legacyPath === undefined
      ? [this.getFilePath(key)]
      : [this.getFilePath(key), legacyPath];
  }

  /**
   * The file an earlier version stored a key in, or `undefined` when its name
   * is too long to have ever been written. Every character outside
   * `[a-zA-Z0-9_-]` became `_`, so `client:a.b` and `client:a_b` shared a
   * file, and a key over the limit failed with `ENAMETOOLONG`.
   */
  private getLegacyFilePath(key: string): string | undefined {
    const name = `${key.replace(/[^a-zA-Z0-9_-]/g, "_")}${this.fileExtension}`;

    return Buffer.byteLength(name) > MAX_FILE_NAME_BYTES
      ? undefined
      : join(this.directory, name);
  }

  /**
   * One directory sweep. Always call through {@link cleanup}, which keeps
   * concurrent sweeps from overlapping.
   */
  private async runCleanup(): Promise<void> {
    try {
      await this.ensureDirectory();
      const files = await readdir(this.directory);
      const now = Date.now();

      for (const file of files) {
        const filePath = join(this.directory, file);

        if (file.endsWith(`${this.fileExtension}${CLAIM_SUFFIX}`)) {
          await removeStaleClaim(filePath, now);
          continue;
        }

        if (!file.endsWith(this.fileExtension)) {
          continue;
        }

        let content: string;

        try {
          content = await readFile(filePath, "utf-8");
        } catch (error) {
          // A read that fails says nothing of the entry: the process may be
          // out of file descriptors, or another program may hold the file.
          // Deleted for it, a live token or session went with it
          // (fastmcp#758). It is kept for the next cleanup. ENOENT means it was
          // taken or deleted since the directory was read.
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
            console.warn(`Failed to read file ${file}, keeping it:`, error);
          }

          continue;
        }

        let expired: boolean;

        try {
          const entry: StorageEntry = JSON.parse(content);

          expired = entry.expiresAt <= now;
        } catch (error) {
          // If the file is corrupted, delete it
          console.warn(`Failed to parse file ${file}, deleting:`, error);
          expired = true;
        }

        if (expired) {
          try {
            await rm(filePath);
          } catch {
            // Ignore deletion errors: the next cleanup tries again
          }
        }
      }
    } catch (error) {
      console.error("Cleanup failed:", error);
    }
  }
}

/**
 * The error for an entry that exists but cannot be read now. Reported as
 * missing, it told a client that its token was no longer valid. A client may
 * be shown the message, so it names neither the key nor the path.
 */
const unavailable = (cause: unknown): Error =>
  new Error("Token storage is temporarily unavailable", { cause });

/**
 * Puts back an entry take() has moved into its claim but cannot read. link()
 * fails if a save() has stored a newer entry meanwhile, which is then kept.
 * rename() would replace it, so it is used only where link() fails otherwise,
 * as on a filesystem without hard links.
 */
const putBack = async (claimedPath: string, filePath: string) => {
  try {
    await link(claimedPath, filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") {
      return;
    }

    await rename(claimedPath, filePath).catch((renameError: unknown) => {
      console.error(`Failed to put back file ${filePath}:`, renameError);
    });
  }
};

/** What Windows fails an operation with while another handle has the file open. */
const TRANSIENT_CODES = new Set(["EACCES", "EBUSY", "EPERM"]);

/**
 * An operation on an entry, tried again while Windows refuses it for a moment.
 *
 * Windows can refuse to replace, move or read a file another handle has open,
 * which POSIX never does: a get() or cleanup() reading the entry at that
 * instant failed a save with EPERM, EACCES or EBUSY, and a save replacing it
 * failed a read. The other handle lets go within milliseconds, so the same
 * operation is tried five more times, over 310ms. The entry is never removed
 * to make room, since that would hand a concurrent get() the missing key the
 * rename is there to prevent. Any other error fails at once, as does any error
 * on another platform.
 *
 * take() claims, moves and reads an entry with it as well, so that another
 * handle's moment does not fail a code's redemption.
 */
const retryWhileInUse = async <T>(operation: () => Promise<T>): Promise<T> => {
  for (let attempt = 0; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? "";

      if (
        process.platform !== "win32" ||
        attempt >= 5 ||
        !TRANSIENT_CODES.has(code)
      ) {
        throw error;
      }

      await delay(10 * 2 ** attempt);
    }
  }
};

/**
 * Removes a claim that has stood too long to be a take() still at work, along
 * with the entry it may hold: the process that made it died holding it, and
 * left in place, it kept every later take() of the key away.
 */
const removeStaleClaim = async (
  claimPath: string,
  now: number,
): Promise<void> => {
  try {
    const { mtimeMs } = await stat(claimPath);

    if (now - mtimeMs > STALE_CLAIM_MS) {
      await rm(claimPath, { force: true, recursive: true });
    }
  } catch {
    // Gone already, or not removable now: the next cleanup tries again
  }
};
