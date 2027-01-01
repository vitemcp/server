/**
 * An entry that exists but cannot be read right now: the process is out of
 * file descriptors, another program holds the file, or the disk fails.
 *
 * get() and take() reported such an entry as missing, and the proxy told the
 * client its token was no longer valid — on which a client discards its
 * refresh token. take() had moved the entry into its claim before the read
 * failed, so it was deleted with the claim, and the token was spent for good
 * (fastmcp#837). Both now reject, and take() puts the entry back.
 */
import { createHash } from "crypto";
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OAuthProxy } from "../OAuthProxy.js";
import { DiskStore } from "./diskStore.js";
import { PKCEUtils } from "./pkce.js";

vi.mock("fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("fs/promises")>();

  return {
    ...fs,
    link: vi.fn(fs.link),
    mkdir: vi.fn(fs.mkdir),
    readFile: vi.fn(fs.readFile),
    rename: vi.fn(fs.rename),
    rm: vi.fn(fs.rm),
  };
});

const UNAVAILABLE = "Token storage is temporarily unavailable";

const fileError = (code: string) =>
  Object.assign(new Error(`${code}: synthetic failure, open '/a/path'`), {
    code,
  });

/** The file a key's entry is stored in. */
const entryName = (key: string) =>
  `sha256.${createHash("sha256").update(key).digest("hex")}.json`;

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;

/** Runs the rest of the test as if on `value`, which decides what is retried. */
const onPlatform = (value: NodeJS.Platform) => {
  Object.defineProperty(process, "platform", { ...platform, value });
};

describe("DiskStore entries that exist but cannot be read", () => {
  let directory: string;
  let store: DiskStore;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "vitemcp-diskstore-unreadable-"));
    store = new DiskStore({ directory });
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    onPlatform("linux");
    await store.save("key", "value", 3600);
  });

  afterEach(async () => {
    Object.defineProperty(process, "platform", platform);
    store.destroy();
    vi.unstubAllGlobals();
    // Drops a failure a test set up but did not reach
    vi.resetAllMocks();
    vi.restoreAllMocks();

    const fs =
      await vi.importActual<typeof import("fs/promises")>("fs/promises");

    await fs.rm(directory, { force: true, recursive: true });
  });

  describe.each(["EMFILE", "EBUSY", "EACCES", "EIO"])("%s", (code) => {
    it("makes get() reject instead of reporting the entry missing", async () => {
      vi.mocked(readFile).mockRejectedValueOnce(fileError(code));

      await expect(store.get("key")).rejects.toThrow(UNAVAILABLE);

      expect(await store.get("key")).toBe("value");
    });

    it.each([
      ["claim", mkdir],
      ["move", rename],
      ["read", readFile],
    ])(
      "makes take() reject, and keep an entry it cannot %s",
      async (_step, operation) => {
        vi.mocked(operation as typeof rename).mockRejectedValueOnce(
          fileError(code),
        );

        await expect(store.take("key")).rejects.toThrow(UNAVAILABLE);

        expect(await readdir(directory)).toEqual([entryName("key")]);
        expect(await store.take("key")).toBe("value");
      },
    );

    it("lets take() return the value once though its claim cannot be removed", async () => {
      vi.mocked(rm).mockRejectedValueOnce(fileError(code));

      expect(await store.take("key")).toBe("value");
      expect(await store.take("key")).toBeNull();
    });
  });

  it("keeps a value saved while take() failed to read the one before", async () => {
    vi.mocked(readFile).mockImplementationOnce(async () => {
      await store.save("key", "next");
      throw fileError("EMFILE");
    });

    await expect(store.take("key")).rejects.toThrow(UNAVAILABLE);

    expect(await readdir(directory)).toEqual([entryName("key")]);
    expect(await store.take("key")).toBe("next");
  });

  it("puts back an entry take() cannot read on a filesystem without hard links", async () => {
    vi.mocked(link).mockRejectedValueOnce(fileError("EPERM"));
    vi.mocked(readFile).mockRejectedValueOnce(fileError("EIO"));

    await expect(store.take("key")).rejects.toThrow(UNAVAILABLE);

    expect(await readdir(directory)).toEqual([entryName("key")]);
    expect(await store.take("key")).toBe("value");
  });

  it.each(["{", "null"])(
    "still reports a corrupted entry holding %j as missing",
    async (content) => {
      await writeFile(join(directory, entryName("key")), content);

      expect(await store.get("key")).toBeNull();
      expect(await store.take("key")).toBeNull();
    },
  );

  it.each(["EBUSY", "EPERM", "EACCES"])(
    "waits on Windows while another program holds the file (%s)",
    async (code) => {
      onPlatform("win32");

      vi.mocked(readFile).mockRejectedValueOnce(fileError(code));
      expect(await store.get("key")).toBe("value");

      vi.mocked(mkdir).mockRejectedValueOnce(fileError(code));
      vi.mocked(rename).mockRejectedValueOnce(fileError(code));
      vi.mocked(readFile).mockRejectedValueOnce(fileError(code));
      expect(await store.take("key")).toBe("value");
    },
  );

  // Not `invalid_grant`, on which a client discards its refresh token
  it("keeps a client's refresh token valid when a file the refresh reads cannot be read", async () => {
    const callback = "https://client.example.com/callback";

    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({
          access_token: "upstream-access-token",
          expires_in: 3600,
          refresh_token: "upstream-refresh-token",
          scope: "read",
          token_type: "Bearer",
        }),
      ),
    );

    /** A client holding a refresh token, and a way to redeem it. */
    const signedIn = async () => {
      const pkce = PKCEUtils.generatePair("S256");
      const proxy = new OAuthProxy({
        allowedRedirectUriPatterns: [callback],
        baseUrl: "https://proxy.example.com",
        consentRequired: false,
        tokenStorage: store,
        upstreamAuthorizationEndpoint: "https://provider.com/authorize",
        upstreamClientId: "upstream-client-id",
        upstreamClientSecret: "upstream-client-secret",
        upstreamTokenEndpoint: "https://provider.com/token",
      });
      const locationParam = (response: Response, name: string) =>
        new URL(response.headers.get("Location")!).searchParams.get(name)!;
      const { client_id, client_secret } = await proxy.registerClient({
        redirect_uris: [callback],
      });
      const authorization = await proxy.authorize({
        client_id,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
        redirect_uri: callback,
        response_type: "code",
      });
      const callbackUrl = new URL("https://proxy.example.com/oauth/callback");

      callbackUrl.searchParams.set("code", "upstream-code");
      callbackUrl.searchParams.set(
        "state",
        locationParam(authorization, "state"),
      );

      const { refresh_token } = await proxy.exchangeAuthorizationCode({
        client_id,
        client_secret,
        code: locationParam(
          await proxy.handleCallback(new Request(callbackUrl)),
          "code",
        ),
        code_verifier: pkce.verifier,
        grant_type: "authorization_code",
        redirect_uri: callback,
      });

      return {
        proxy,
        refresh: () =>
          proxy.exchangeRefreshToken({
            client_id,
            client_secret,
            grant_type: "refresh_token",
            refresh_token: refresh_token!,
          }),
      };
    };

    // Each file a refresh reads in turn — the client, its token's mapping and
    // the upstream tokens among them — whichever order it reads them in.
    const counted = await signedIn();
    const before = vi.mocked(readFile).mock.calls.length;

    await counted.refresh();
    counted.proxy.destroy();

    const reads = vi.mocked(readFile).mock.calls.length - before;

    expect(reads).toBeGreaterThanOrEqual(2);

    const fs =
      await vi.importActual<typeof import("fs/promises")>("fs/promises");

    for (let failing = 0; failing < reads; failing++) {
      const { proxy, refresh } = await signedIn();

      for (let read = 0; read < failing; read++) {
        vi.mocked(readFile).mockImplementationOnce(fs.readFile);
      }

      vi.mocked(readFile).mockRejectedValueOnce(fileError("EMFILE"));

      await expect(refresh()).rejects.toThrow(UNAVAILABLE);
      await expect(refresh()).resolves.toMatchObject({ token_type: "Bearer" });

      proxy.destroy();
    }
  });
});
