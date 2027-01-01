/**
 * Regression tests for unbounded media fetches in imageContent/audioContent:
 * both helpers fetched an arbitrary tool-author URL with no timeout, so a
 * server that never answers stalled the tool call indefinitely (the only
 * ceiling was undici's 300s default).
 *
 * These tests verify that both fetches now carry an AbortSignal bounded by
 * MEDIA_FETCH_TIMEOUT_MS (30s) and that a timeout surfaces as a clear
 * "timed out after ...ms" error instead of hanging forever, while non-timeout
 * failures keep their original error message.
 */
import { setTimeout as delay } from "timers/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { audioContent, imageContent } from "./ViteMCP.js";

const { mediaFetchMock } = vi.hoisted(() => ({
  mediaFetchMock: vi.fn(),
}));

// ViteMCP.ts binds `fetch` from the undici module at import time, so spying
// on global.fetch cannot intercept it; mock the undici module instead and
// keep every other export intact.
vi.mock("undici", async (importOriginal) => {
  const original = await importOriginal<typeof import("undici")>();

  return { ...original, fetch: mediaFetchMock };
});

const realAbortTimeout = AbortSignal.timeout;

// Same 1x1 PNG used by the imageContent tests in ViteMCP.test.ts
const PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

// Minimal RIFF/WAVE header
const WAV_BUFFER = Buffer.from(
  "UklGRiQAAABXQVZFZm10IBAAAAABAAEAIAAgAAAAZGF0YQAAAAA=",
  "base64",
);

/**
 * Simulates a server that never answers: the returned promise only rejects
 * when the caller's AbortSignal fires, mirroring how an in-flight fetch is
 * rejected on abort.
 */
const mockHungServer = () => {
  mediaFetchMock.mockImplementation(
    (_input: unknown, init?: { signal?: AbortSignal }) =>
      new Promise<never>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation timed out.", "TimeoutError"));
        });
      }),
  );
};

describe("imageContent/audioContent fetch timeout", () => {
  beforeEach(() => {
    mediaFetchMock.mockReset();
    // MEDIA_FETCH_TIMEOUT_MS is 30s of wall-clock time; compress every
    // AbortSignal.timeout() to 10ms so the hung-server tests stay fast.
    // The mapped error still reports the real constant.
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) =>
      realAbortTimeout(Math.min(ms, 10)),
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("imageContent rejects with a timeout error when the server never responds", async () => {
    mockHungServer();

    await expect(
      imageContent({ url: "https://media.example.com/hung.png" }),
    ).rejects.toThrow(
      "Failed to fetch image from URL (https://media.example.com/hung.png): timed out after 30000ms",
    );
  });

  it("audioContent rejects with a timeout error when the server never responds", async () => {
    mockHungServer();

    await expect(
      audioContent({ url: "https://media.example.com/hung.mp3" }),
    ).rejects.toThrow(
      "Failed to fetch audio from URL (https://media.example.com/hung.mp3): timed out after 30000ms",
    );
  });

  it("imageContent passes an AbortSignal to the fetch", async () => {
    mediaFetchMock.mockResolvedValue(new Response(new Uint8Array(PNG_BUFFER)));

    await imageContent({ url: "https://media.example.com/pixel.png" });

    const init = mediaFetchMock.mock.calls[0]?.[1] as
      | { signal?: unknown }
      | undefined;

    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("imageContent uses the caller's timeoutMs for URL fetches", async () => {
    mediaFetchMock.mockResolvedValue(new Response(new Uint8Array(PNG_BUFFER)));

    await imageContent({
      timeoutMs: 125,
      url: "https://media.example.com/pixel.png",
    });

    expect(AbortSignal.timeout).toHaveBeenCalledWith(125);
  });

  it("audioContent passes an AbortSignal to the fetch", async () => {
    mediaFetchMock.mockResolvedValue(new Response(new Uint8Array(WAV_BUFFER)));

    await audioContent({ url: "https://media.example.com/beep.wav" });

    const init = mediaFetchMock.mock.calls[0]?.[1] as
      | { signal?: unknown }
      | undefined;

    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("audioContent uses the caller's timeoutMs for URL fetches", async () => {
    mediaFetchMock.mockResolvedValue(new Response(new Uint8Array(WAV_BUFFER)));

    await audioContent({
      timeoutMs: 250,
      url: "https://media.example.com/beep.wav",
    });

    expect(AbortSignal.timeout).toHaveBeenCalledWith(250);
  });

  it("imageContent keeps the original error message for non-timeout failures", async () => {
    mediaFetchMock.mockRejectedValue(new TypeError("fetch failed"));

    await expect(
      imageContent({ url: "https://media.example.com/missing.png" }),
    ).rejects.toThrow(
      "Failed to fetch image from URL (https://media.example.com/missing.png): fetch failed",
    );
  });

  it("audioContent keeps the original error message for non-timeout failures", async () => {
    mediaFetchMock.mockRejectedValue(new TypeError("fetch failed"));

    await expect(
      audioContent({ url: "https://media.example.com/missing.mp3" }),
    ).rejects.toThrow(
      "Failed to fetch audio from URL (https://media.example.com/missing.mp3): fetch failed",
    );
  });
});

// Node fires a timer set past 2³¹ − 1 ms after 1 ms instead, and
// `AbortSignal.timeout()` throws for `Infinity`, so a caller asking for no
// deadline to speak of had every fetch fail.
describe("imageContent/audioContent with a timeoutMs past a timer's range", () => {
  beforeEach(() => {
    mediaFetchMock.mockReset();
    // A server that takes a moment to answer: a signal that fired early has
    // aborted by then.
    mediaFetchMock.mockImplementation(
      async (_input: unknown, init?: { signal?: AbortSignal }) => {
        await delay(20);
        init?.signal?.throwIfAborted();

        return new Response(new Uint8Array(PNG_BUFFER));
      },
    );
  });

  it.each([Infinity, 2 ** 31])(
    "fetches with a timeoutMs of %s",
    async (timeoutMs) => {
      await expect(
        imageContent({ timeoutMs, url: "https://media.example.com/pixel.png" }),
      ).resolves.toMatchObject({ mimeType: "image/png", type: "image" });
    },
  );
});

// `AbortSignal.timeout()` throws for a negative delay and for `NaN`, so the
// fetch failed with a `RangeError` about a `delay` before it was sent
// (fastmcp#830). `NaN` means the default, and a negative one is due at once.
describe("imageContent/audioContent with a negative or NaN timeoutMs", () => {
  beforeEach(() => {
    mediaFetchMock.mockReset();
    mediaFetchMock.mockImplementation(
      async (_input: unknown, init?: { signal?: AbortSignal }) => {
        await delay(20);
        init?.signal?.throwIfAborted();

        return new Response(new Uint8Array(PNG_BUFFER));
      },
    );
  });

  it("fetches with the default timeout for a timeoutMs of NaN", async () => {
    await expect(
      imageContent({
        timeoutMs: Number.NaN,
        url: "https://media.example.com/pixel.png",
      }),
    ).resolves.toMatchObject({ mimeType: "image/png", type: "image" });
  });

  it("times out at once for a negative timeoutMs", async () => {
    await expect(
      imageContent({
        timeoutMs: -1,
        url: "https://media.example.com/pixel.png",
      }),
    ).rejects.toThrow(
      "Failed to fetch image from URL (https://media.example.com/pixel.png): timed out after 0ms",
    );
  });
});
