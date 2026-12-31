import { describe, expect, it } from "vitest";

import {
  ClientIdMetadataError,
  ClientIdMetadataResolver,
  isBlockedAddress,
  isClientIdMetadataUrl,
  validateClientIdMetadata,
} from "./clientIdMetadata.js";

/**
 * Resolving a URL-formatted `client_id` means fetching a URL an unauthenticated
 * caller chose. These tests exist to prove the fetch cannot be turned into a
 * probe of the host's own network.
 */
describe("Client ID Metadata Documents", () => {
  describe("client_id shape", () => {
    it("accepts an https URL with a path", () => {
      expect(isClientIdMetadataUrl("https://app.example.com/client.json")).toBe(
        true,
      );
    });

    it("rejects http, a bare origin, and opaque ids", () => {
      // http would let a network attacker swap the document wholesale; a bare
      // origin is not a metadata document and widens the fetch surface.
      expect(isClientIdMetadataUrl("http://app.example.com/client.json")).toBe(
        false,
      );
      expect(isClientIdMetadataUrl("https://app.example.com")).toBe(false);
      expect(isClientIdMetadataUrl("https://app.example.com/")).toBe(false);
      expect(isClientIdMetadataUrl("a1b2c3d4")).toBe(false);
    });

    // Section 3 of the draft rules these out. The URL parser resolves, drops
    // or strips each of them, so they are read off the string as sent.
    it.each([
      ["a userinfo", "https://user@app.example.com/client.json"],
      ["a userinfo with a password", "https://u:p@app.example.com/client.json"],
      ["an empty userinfo", "https://@app.example.com/client.json"],
      [
        "a userinfo naming a host",
        "https://app.example.com@evil.example/c.json",
      ],
      ["a double-dot segment", "https://app.example.com/oauth/../client.json"],
      ["a single-dot segment", "https://app.example.com/./client.json"],
      [
        "an encoded dot segment",
        "https://app.example.com/a/%2E%2e/client.json",
      ],
      [
        "a half-encoded dot segment",
        "https://app.example.com/a/.%2e/client.json",
      ],
      [
        "a dot segment after a backslash",
        "https://app.example.com\\..\\c.json",
      ],
      ["a fragment", "https://app.example.com/client.json#x"],
      ["an empty fragment", "https://app.example.com/client.json#"],
      ["no slashes after the scheme", "https:app.example.com/client.json"],
      ["one slash after the scheme", "https:/app.example.com/client.json"],
      [
        "three slashes after the scheme",
        "https:///app.example.com/client.json",
      ],
      ["a tab", "https://app.example.com/cli\tent.json"],
      ["a newline", "https://app.example.com/client.json\n"],
      ["a leading space", " https://app.example.com/client.json"],
    ])("rejects %s", (_, clientId) => {
      expect(isClientIdMetadataUrl(clientId)).toBe(false);
    });

    it("accepts a port, a query, and dots or @ inside a path segment", () => {
      for (const clientId of [
        "https://app.example.com:8443/client.json",
        "https://app.example.com/client.json?version=2",
        "https://app.example.com/.well-known/client.json",
        "https://app.example.com/client..json",
        "https://app.example.com/users/@me/client.json",
      ]) {
        expect(isClientIdMetadataUrl(clientId), clientId).toBe(true);
      }
    });

    it("refuses such a client_id before fetching anything", async () => {
      const resolver = new ClientIdMetadataResolver();

      await expect(
        resolver.resolve("https://app.example.invalid/oauth/../client.json"),
      ).rejects.toThrow(/no userinfo, dot segment or fragment/);
    });
  });

  describe("SSRF defences", () => {
    it("refuses a host that resolves to loopback", async () => {
      const resolver = new ClientIdMetadataResolver();

      // localhost resolves to 127.0.0.1 / ::1. The refusal happens inside the
      // connection's own DNS lookup, so it also covers a name that only points
      // inward at connect time (DNS rebinding).
      const refusal = resolver.resolve("https://localhost/client.json");

      await expect(refusal).rejects.toBeInstanceOf(ClientIdMetadataError);
      // Refused for good, unlike a host that cannot be reached for now
      // (fastmcp#775).
      await expect(refusal).rejects.toMatchObject({
        message: expect.stringMatching(/internal address/),
        temporary: false,
      });
    });

    it("refuses the cloud instance-metadata address", async () => {
      const resolver = new ClientIdMetadataResolver();

      // 169.254.169.254 is the highest-value SSRF target in a hosted
      // deployment: it serves instance credentials.
      await expect(
        resolver.resolve("https://169.254.169.254/latest/meta-data/"),
      ).rejects.toBeInstanceOf(ClientIdMetadataError);
    });

    it("refuses private address literals", async () => {
      const resolver = new ClientIdMetadataResolver();

      for (const host of [
        "10.0.0.1",
        "192.168.1.1",
        "172.16.0.1",
        "127.0.0.1",
      ]) {
        await expect(
          resolver.resolve(`https://${host}/client.json`),
        ).rejects.toBeInstanceOf(ClientIdMetadataError);
      }
    });

    // A literal never reaches the DNS hook, so the address check is all that
    // stands between the fetch and the host's own network. `URL` writes an
    // embedded IPv4 address in hex — `[::ffff:127.0.0.1]` arrives as
    // `[::ffff:7f00:1]` — and matched only in its dotted form it was taken
    // for a public IPv6 address: the request went to loopback.
    it("refuses an IPv4 address carried inside an IPv6 literal", async () => {
      const resolver = new ClientIdMetadataResolver();

      for (const host of [
        "[::ffff:127.0.0.1]",
        "[::ffff:7f00:1]",
        "[::ffff:169.254.169.254]",
        "[::ffff:10.0.0.1]",
        "[::127.0.0.1]",
        "[64:ff9b::10.0.0.1]",
        "[::ffff:0:127.0.0.1]",
        "[2002:a9fe:a9fe::1]",
        "[2001:0:4136:e378:8000:63bf:5601:5601]",
        "[64:ff9b:1::1]",
      ]) {
        // The message, not only the class: a fetch that was attempted and
        // failed is a `ClientIdMetadataError` too.
        await expect(
          resolver.resolve(`https://${host}/client.json`),
        ).rejects.toThrow(/internal address/);
      }
    });

    it("judges an address by the network it reaches, however it is written", () => {
      const internal: [string, number][] = [
        ["127.0.0.1", 4],
        ["169.254.169.254", 4],
        ["::", 6],
        ["::1", 6],
        ["0:0:0:0:0:0:0:1", 6],
        ["fe80::1%lo0", 6],
        ["fd00:ec2::254", 6],
        ["ff02::1", 6],
        // IPv4-mapped, dotted and as `URL` normalises it.
        ["::ffff:127.0.0.1", 6],
        ["::ffff:7f00:1", 6],
        ["::ffff:a9fe:a9fe", 6],
        ["::ffff:192.168.1.1", 6],
        // IPv4-compatible, and the NAT64 prefix a gateway translates.
        ["::10.0.0.1", 6],
        ["64:ff9b::a00:1", 6],
        // IPv4-translated, as SIIT writes it.
        ["::ffff:0:127.0.0.1", 6],
        ["::ffff:0:a9fe:a9fe", 6],
        // 6to4, tunnelled to the IPv4 address after its prefix.
        ["2002:a9fe:a9fe::1", 6],
        ["2002:7f00:1::1", 6],
        // Teredo, through a loopback server, or to the metadata service as
        // the client, whose address is written with every bit inverted.
        ["2001:0:7f00:1:8000:63bf:f7f7:f7f7", 6],
        ["2001:0:4136:e378:8000:63bf:5601:5601", 6],
        // NAT64 for local use, translated as the network sees fit.
        ["64:ff9b:1::1", 6],
        ["64:ff9b:1:808:808::", 6],
        // Not an address: refused rather than guessed at.
        ["not-an-address", 6],
      ];
      const external: [string, number][] = [
        ["8.8.8.8", 4],
        ["2606:4700:4700::1111", 6],
        ["2001:4860:4860::8888", 6],
        // Carrying a public IPv4 address is not a reason to refuse.
        ["::ffff:8.8.8.8", 6],
        ["::ffff:808:808", 6],
        ["64:ff9b::808:808", 6],
        ["::ffff:0:8.8.8.8", 6],
        ["2002:808:808::1", 6],
        ["2001:0:4136:e378:8000:63bf:f7f7:f7f7", 6],
      ];

      for (const [address, family] of internal) {
        expect(isBlockedAddress(address, family), address).toBe(true);
      }

      for (const [address, family] of external) {
        expect(isBlockedAddress(address, family), address).toBe(false);
      }
    });

    it("honours a domain trust policy", async () => {
      const resolver = new ClientIdMetadataResolver({
        allowedDomains: ["trusted.example.com"],
      });

      await expect(
        resolver.resolve("https://evil.example.com/client.json"),
      ).rejects.toThrow(/not allowed/);
    });

    it("can be disabled entirely", async () => {
      const resolver = new ClientIdMetadataResolver({ enabled: false });

      expect(resolver.enabled).toBe(false);
      await expect(
        resolver.resolve("https://app.example.com/client.json"),
      ).rejects.toThrow(/not enabled/);
    });
  });

  describe("document validation", () => {
    const URL_ID = "https://app.example.com/client.json";

    const doc = (overrides: Record<string, unknown> = {}) =>
      JSON.stringify({
        client_id: URL_ID,
        client_name: "Example Client",
        redirect_uris: ["http://127.0.0.1:3000/callback"],
        ...overrides,
      });

    it("accepts a well-formed document", () => {
      const metadata = validateClientIdMetadata(doc(), URL_ID);

      expect(metadata.client_name).toBe("Example Client");
      expect(metadata.redirect_uris).toEqual([
        "http://127.0.0.1:3000/callback",
      ]);
    });

    it("rejects a document whose client_id does not match its URL", () => {
      // Without this check, anyone could host a document claiming to be
      // someone else's client and inherit their consent.
      expect(() =>
        validateClientIdMetadata(
          doc({ client_id: "https://someone-else.example.com/client.json" }),
          URL_ID,
        ),
      ).toThrow(/does not match/);
    });

    it("rejects malformed or incomplete documents", () => {
      expect(() => validateClientIdMetadata("not json", URL_ID)).toThrow(
        /not valid JSON/,
      );
      expect(() => validateClientIdMetadata("[]", URL_ID)).toThrow(
        /must be a JSON object/,
      );
      expect(() =>
        validateClientIdMetadata(doc({ client_name: undefined }), URL_ID),
      ).toThrow(/client_name/);
      expect(() =>
        validateClientIdMetadata(doc({ redirect_uris: [] }), URL_ID),
      ).toThrow(/redirect_uris/);
      expect(() =>
        validateClientIdMetadata(doc({ redirect_uris: [42] }), URL_ID),
      ).toThrow(/redirect_uris/);
    });

    // A metadata document client is served as a public one, with no secret,
    // so its document has to allow auth method "none". The list outranks the
    // single method, and a document with neither means "none" (CIMD §5).
    it.each([
      ["names no method", {}],
      ["names none", { token_endpoint_auth_method: "none" }],
      [
        "lists none among others",
        { token_endpoint_auth_methods_supported: ["private_key_jwt", "none"] },
      ],
      [
        "lists none beside another single method",
        {
          token_endpoint_auth_method: "private_key_jwt",
          token_endpoint_auth_methods_supported: ["private_key_jwt", "none"],
        },
      ],
      [
        "leaves both null",
        {
          token_endpoint_auth_method: null,
          token_endpoint_auth_methods_supported: null,
        },
      ],
    ])("accepts a document that %s", (_, overrides) => {
      expect(() =>
        validateClientIdMetadata(doc(overrides), URL_ID),
      ).not.toThrow();
    });

    it.each([
      [
        "names another method",
        { token_endpoint_auth_method: "private_key_jwt" },
      ],
      [
        "lists only other methods",
        { token_endpoint_auth_methods_supported: ["private_key_jwt"] },
      ],
      [
        "lists no none beside a single none",
        {
          token_endpoint_auth_method: "none",
          token_endpoint_auth_methods_supported: ["private_key_jwt"],
        },
      ],
      [
        "gives the list as a string",
        { token_endpoint_auth_methods_supported: "none" },
      ],
    ])("refuses a document that %s", (_, overrides) => {
      expect(() => validateClientIdMetadata(doc(overrides), URL_ID)).toThrow(
        /token endpoint auth method "none"/,
      );
    });
  });
});
