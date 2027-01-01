/**
 * OAuth Client ID Metadata Documents (CIMD).
 *
 * A client identifies itself with an HTTPS URL serving a JSON document, which
 * the server fetches on demand — so **the server can be induced to request an
 * attacker-chosen URL**. Everything defensive here exists for that reason.
 *
 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-00
 */
import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { Agent, request } from "undici";

import { timerDelay } from "../timerDelay.js";

/** Metadata document as served by the client. */
export interface ClientIdMetadata {
  application_type?: "native" | "web";
  client_id: string;
  client_name: string;
  client_uri?: string;
  grant_types?: string[];
  logo_uri?: string;
  redirect_uris: string[];
  response_types?: string[];
  scope?: string;
  token_endpoint_auth_method?: string;
  token_endpoint_auth_methods_supported?: string[];
}

export interface ClientIdMetadataOptions {
  /**
   * Trust policy: hosts allowed to serve metadata. Exact match, or suffix when
   * written `.example.com`. Omitted allows any public host.
   */
  allowedDomains?: string[];
  /** How long a fetched document may be reused when the response gives no cache headers. */
  defaultCacheTtlMs?: number;
  /** Whether CIMD is served at all. */
  enabled?: boolean;
  /** Abort a metadata fetch after this long. */
  fetchTimeoutMs?: number;
  /** Reject documents larger than this. */
  maxDocumentBytes?: number;
}

const DEFAULTS = {
  defaultCacheTtlMs: 5 * 60 * 1000,
  fetchTimeoutMs: 5_000,
  maxDocumentBytes: 64 * 1024,
} as const;

/**
 * Address ranges a metadata fetch must never reach. Link-local matters most:
 * 169.254.169.254 serves cloud instance credentials.
 */
const isBlockedIpv4 = (ip: string): boolean => {
  const parts = ip.split(".").map(Number);

  if (parts.length !== 4 || parts.some((p) => Number.isNaN(p))) {
    return true;
  }

  const [a, b] = parts;

  return (
    a === 0 || // "this network"
    a === 10 || // private
    a === 127 || // loopback
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, incl. cloud metadata
    (a === 172 && b >= 16 && b <= 31) || // private
    (a === 192 && b === 0) || // IETF protocol assignments
    (a === 192 && b === 168) || // private
    (a === 198 && b >= 18 && b <= 19) || // benchmarking
    a >= 224 // multicast and reserved
  );
};

/**
 * The eight 16-bit groups of an IPv6 address, or `null` when it is not one.
 *
 * `URL` does the parsing, and its hostname is the canonical form: hex groups
 * only, so an address written with a dotted quad at the end
 * (`::ffff:127.0.0.1`) has had it folded into the last two.
 */
const ipv6Groups = (address: string): null | number[] => {
  let canonical: string;

  try {
    canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  } catch {
    return null;
  }

  const [head, tail] = canonical.split("::");
  const leading = head ? head.split(":") : [];
  const trailing = tail ? tail.split(":") : [];
  const elided = Array<string>(8 - leading.length - trailing.length).fill("0");

  return [...leading, ...elided, ...trailing].map((group) =>
    Number.parseInt(group, 16),
  );
};

/**
 * Prefixes under which the last 32 bits of an IPv6 address are an IPv4 address,
 * and the packet ends up there.
 */
const IPV4_CARRYING_PREFIXES = [
  [0, 0, 0, 0, 0, 0xffff], // IPv4-mapped, ::ffff:0:0/96
  [0, 0, 0, 0, 0xffff, 0], // IPv4-translated, ::ffff:0:0:0/96 (RFC 2765)
  [0, 0, 0, 0, 0, 0], // IPv4-compatible, ::/96 — which takes in :: and ::1
  [0x64, 0xff9b, 0, 0, 0, 0], // NAT64, 64:ff9b::/96
];

/** The IPv4 address two 16-bit groups of an IPv6 address hold. */
const ipv4Of = (high: number, low: number): string =>
  `${high >> 8}.${high & 0xff}.${low >> 8}.${low & 0xff}`;

const isBlockedIpv6 = (ip: string): boolean => {
  // Judged on its groups, not its spelling. Matching the text let through
  // every form that was not the one expected — `::ffff:7f00:1`, which is how
  // `URL` writes `::ffff:127.0.0.1`, read as a public address and was fetched.
  const groups = ipv6Groups(ip.split("%")[0]);

  if (!groups) {
    return true;
  }

  // An IPv4 address in IPv6 clothing is judged as the IPv4 address it reaches.
  if (
    IPV4_CARRYING_PREFIXES.some((prefix) =>
      prefix.every((group, index) => groups[index] === group),
    )
  ) {
    return isBlockedIpv4(ipv4Of(groups[6], groups[7]));
  }

  const [first, second, third] = groups;

  // 6to4 (2002::/16, RFC 3056) tunnels to the IPv4 address in the next 32
  // bits. Teredo (2001::/32, RFC 4380) goes through the server whose IPv4
  // address follows, to the client whose address ends it, every bit inverted.
  if (first === 0x2002) {
    return isBlockedIpv4(ipv4Of(groups[1], groups[2]));
  }

  if (first === 0x2001 && second === 0) {
    return (
      isBlockedIpv4(ipv4Of(groups[2], groups[3])) ||
      isBlockedIpv4(ipv4Of(groups[6] ^ 0xffff, groups[7] ^ 0xffff))
    );
  }

  return (
    // NAT64 for local use, 64:ff9b:1::/48 (RFC 8215), which a network
    // translates to IPv4 as it sees fit: none of it is public.
    (first === 0x64 && second === 0xff9b && third === 1) ||
    (first & 0xfe00) === 0xfc00 || // unique local, fc00::/7
    (first & 0xffc0) === 0xfe80 || // link-local, fe80::/10
    (first & 0xff00) === 0xff00 // multicast, ff00::/8
  );
};

/**
 * Whether a metadata fetch to this address would reach the host's own network.
 * Exported so the ranges can be tested without a connection being attempted.
 */
export const isBlockedAddress = (ip: string, family: number): boolean =>
  family === 4 ? isBlockedIpv4(ip) : isBlockedIpv6(ip);

/** URL hostnames wrap IPv6 literals in brackets; `isIP` does not accept those. */
const stripBrackets = (host: string): string =>
  host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

/**
 * A dispatcher whose DNS resolution rejects internal addresses.
 *
 * Checking the hostname before fetching would leave a rebinding window — the
 * name could resolve publicly during the check and internally at connect.
 * Hooking the connection's own lookup means the validated address is the
 * connected one.
 */
const ssrfSafeAgent = new Agent({
  connect: {
    lookup: (hostname, options, callback) => {
      dnsLookup(hostname, { ...options, all: true }, (error, addresses) => {
        if (error) {
          callback(error, "", 0);
          return;
        }

        const resolved = Array.isArray(addresses) ? addresses : [addresses];
        const blocked = resolved.find((entry) =>
          isBlockedAddress(entry.address, entry.family),
        );

        if (blocked || resolved.length === 0) {
          callback(
            new InternalAddressError(
              `Refusing to fetch client metadata from an internal address (${blocked?.address ?? "unresolved"})`,
            ),
            "",
            0,
          );
          return;
        }

        // Preserve the caller's shape: `all` decides array vs single.
        if (options.all) {
          callback(null, resolved as never, 0 as never);
        } else {
          callback(null, resolved[0].address, resolved[0].family);
        }
      });
    },
  },
});

/**
 * The SSRF guard's refusal of an address, which a connection fails with. Told
 * apart from a network failure, since an address refused stays refused.
 */
class InternalAddressError extends Error {}

export class ClientIdMetadataError extends Error {
  /**
   * Whether the document could not be read for now, rather than read and
   * found unusable: its host could not be reached or took too long, the
   * answer broke off, or it was a 408, 429 or 5xx. That says nothing of the
   * client, so `OAuthProxy` answers `server_error` for it. `invalid_client`
   * had the client drop its tokens over a blip at a host neither it nor the
   * proxy runs (fastmcp#775).
   */
  public readonly temporary: boolean;

  public constructor(message: string, options?: { temporary?: boolean }) {
    super(message);
    this.name = "ClientIdMetadataError";
    this.temporary = options?.temporary ?? false;
  }
}

/**
 * True when a client_id is a CIMD URL rather than an opaque identifier.
 *
 * Section 3 of the draft holds one to https, with a path other than `/`, and
 * rules out a userinfo component, a `.` or `..` path segment, and a fragment.
 * A query is let through, since the draft only discourages one.
 *
 * The rules are checked on the string as sent, not on what `new URL()` makes of
 * it, since the parser hides most of these forms: it resolves dot segments
 * (spelled `%2e`, or after a `\`, too), drops an empty userinfo, reports an
 * empty fragment as `""`, strips tabs, newlines and surrounding spaces, and
 * reads `https:host/path` as `https://host/path`.
 *
 * @see https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document#section-3
 */
export const isClientIdMetadataUrl = (clientId: string): boolean => {
  let url: URL;

  try {
    url = new URL(clientId);
  } catch {
    return false;
  }

  // Spec requires https and a path; a bare origin only widens the surface.
  if (url.protocol !== "https:" || url.pathname.length <= 1) {
    return false;
  }

  if (
    !/^https:\/\/[^/\\]/i.test(clientId) ||
    clientId.includes("#") ||
    hasSpaceOrControl(clientId)
  ) {
    return false;
  }

  // Split where the URL parser splits: the authority ends at the first `/`,
  // `\` or `?`, and the path runs from there to the query.
  const rest = clientId.slice("https://".length);
  const authorityEnd = rest.search(/[/\\?]/);
  const authority = authorityEnd === -1 ? rest : rest.slice(0, authorityEnd);
  const path =
    authorityEnd === -1 ? "" : rest.slice(authorityEnd).split("?")[0];

  return (
    !authority.includes("@") &&
    !path.split(/[/\\]/).some((segment) => /^(?:\.|%2e){1,2}$/i.test(segment))
  );
};

/**
 * Whether `value` holds a space or an ASCII control character, neither of
 * which a URL carries as is. The URL parser strips some of them.
 */
const hasSpaceOrControl = (value: string): boolean =>
  Array.from(value).some((character) => {
    const code = character.charCodeAt(0);

    return code <= 0x20 || code === 0x7f;
  });

const hostAllowed = (host: string, allowed: string[] | undefined): boolean => {
  if (!allowed?.length) {
    return true;
  }

  return allowed.some((entry) =>
    entry.startsWith(".") ? host.endsWith(entry) : host === entry,
  );
};

/** Seconds of freshness the response permits, if it says. */
const cacheTtlFromHeaders = (
  headers: Record<string, string | string[] | undefined>,
): null | number => {
  const control = headers["cache-control"];
  const value = Array.isArray(control) ? control[0] : control;

  if (!value) {
    return null;
  }

  if (/\bno-store\b|\bno-cache\b/i.test(value)) {
    return 0;
  }

  const maxAge = value.match(/\bmax-age=(\d+)/i);

  return maxAge ? Number(maxAge[1]) * 1000 : null;
};

interface CacheEntry {
  expiresAt: number;
  metadata: ClientIdMetadata;
}

/**
 * Parses and validates a metadata document body. Pure so the structural rules
 * are testable without a server (the SSRF guard refuses loopback).
 *
 * @throws {ClientIdMetadataError} when the document is unusable.
 */
export const validateClientIdMetadata = (
  body: string,
  clientId: string,
): ClientIdMetadata => {
  let parsed: unknown;

  try {
    parsed = JSON.parse(body);
  } catch {
    throw new ClientIdMetadataError("Client metadata is not valid JSON");
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ClientIdMetadataError("Client metadata must be a JSON object");
  }

  const doc = parsed as Record<string, unknown>;

  // MUST: the document has to claim the exact URL it was served from, or a
  // third party could host a document impersonating someone else's client.
  if (doc.client_id !== clientId) {
    throw new ClientIdMetadataError(
      "Client metadata client_id does not match the document URL",
    );
  }

  if (typeof doc.client_name !== "string" || !doc.client_name) {
    throw new ClientIdMetadataError("Client metadata is missing client_name");
  }

  if (
    !Array.isArray(doc.redirect_uris) ||
    doc.redirect_uris.length === 0 ||
    !doc.redirect_uris.every((uri) => typeof uri === "string")
  ) {
    throw new ClientIdMetadataError("Client metadata is missing redirect_uris");
  }

  // The proxy serves a metadata document client as a public one, with no
  // secret: token endpoint auth method "none". A document that rules it out
  // asks for authentication this server cannot do, and letting that client in
  // would drop the authentication it asked for, so it is refused (CIMD draft
  // §5). The list outranks the single method; a document with neither, or
  // with both null, means "none".
  const authMethods =
    doc.token_endpoint_auth_methods_supported ??
    (doc.token_endpoint_auth_method == null
      ? undefined
      : [doc.token_endpoint_auth_method]);

  if (
    authMethods !== undefined &&
    !(Array.isArray(authMethods) && authMethods.includes("none"))
  ) {
    throw new ClientIdMetadataError(
      'Client metadata rules out token endpoint auth method "none", the only one a metadata document client can use here',
    );
  }

  return doc as unknown as ClientIdMetadata;
};

/**
 * Resolves URL-formatted client_ids to their metadata documents, with
 * SSRF defences and caching.
 */
export class ClientIdMetadataResolver {
  public get enabled(): boolean {
    return this.#options.enabled;
  }
  #cache = new Map<string, CacheEntry>();

  #options: {
    allowedDomains?: string[];
  } & Required<Omit<ClientIdMetadataOptions, "allowedDomains">>;

  public constructor(options: ClientIdMetadataOptions = {}) {
    this.#options = {
      allowedDomains: options.allowedDomains,
      defaultCacheTtlMs:
        options.defaultCacheTtlMs ?? DEFAULTS.defaultCacheTtlMs,
      enabled: options.enabled ?? true,
      fetchTimeoutMs: options.fetchTimeoutMs ?? DEFAULTS.fetchTimeoutMs,
      maxDocumentBytes: options.maxDocumentBytes ?? DEFAULTS.maxDocumentBytes,
    };
  }

  /** Drops cached documents (mainly for tests). */
  public clearCache(): void {
    this.#cache.clear();
  }

  /**
   * Fetches and validates the metadata document for a client_id URL.
   *
   * @throws {ClientIdMetadataError} on a bad URL, refused fetch, or invalid
   * document.
   */
  public async resolve(clientId: string): Promise<ClientIdMetadata> {
    if (!this.#options.enabled) {
      throw new ClientIdMetadataError(
        "Client ID Metadata Documents are not enabled",
      );
    }

    if (!isClientIdMetadataUrl(clientId)) {
      throw new ClientIdMetadataError(
        "client_id must be an https URL with a path, and no userinfo, dot segment or fragment",
      );
    }

    const cached = this.#cache.get(clientId);

    if (cached && cached.expiresAt > Date.now()) {
      return cached.metadata;
    }

    const url = new URL(clientId);

    if (!hostAllowed(url.hostname, this.#options.allowedDomains)) {
      throw new ClientIdMetadataError(
        `Client metadata host is not allowed: ${url.hostname}`,
      );
    }

    // Literals never reach the DNS hook — no name to resolve — so they must
    // be checked here or they bypass the guard entirely.
    const literalFamily = isIP(stripBrackets(url.hostname));

    if (
      literalFamily !== 0 &&
      isBlockedAddress(stripBrackets(url.hostname), literalFamily)
    ) {
      throw new ClientIdMetadataError(
        `Refusing to fetch client metadata from an internal address (${url.hostname})`,
      );
    }

    const { body, headers } = await this.#fetchDocument(url);
    const metadata = validateClientIdMetadata(body, clientId);

    const ttl = cacheTtlFromHeaders(headers) ?? this.#options.defaultCacheTtlMs;

    if (ttl > 0) {
      this.#cache.set(clientId, {
        expiresAt: Date.now() + ttl,
        metadata,
      });
    }

    return metadata;
  }

  async #fetchDocument(url: URL): Promise<{
    body: string;
    headers: Record<string, string | string[] | undefined>;
  }> {
    let response;
    const timeoutMs = timerDelay(
      this.#options.fetchTimeoutMs,
      DEFAULTS.fetchTimeoutMs,
    );

    try {
      response = await request(url, {
        dispatcher: ssrfSafeAgent,
        headers: { accept: "application/json" },
        headersTimeout: timeoutMs,
        // No redirect interceptor is installed, so redirects are not
        // followed: a hop to an internal address is the classic SSRF bypass.
        method: "GET",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new ClientIdMetadataError(
        `Could not fetch client metadata: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { temporary: !(error instanceof InternalAddressError) },
      );
    }

    if (response.statusCode >= 300) {
      response.body.destroy();
      throw new ClientIdMetadataError(
        `Client metadata returned HTTP ${response.statusCode}`,
        {
          temporary:
            response.statusCode >= 500 ||
            response.statusCode === 408 ||
            response.statusCode === 429,
        },
      );
    }

    // Hard cap: an endless body must not exhaust memory.
    let size = 0;
    const chunks: Buffer[] = [];

    try {
      for await (const chunk of response.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.byteLength;

        if (size > this.#options.maxDocumentBytes) {
          response.body.destroy();
          throw new ClientIdMetadataError(
            `Client metadata exceeds ${this.#options.maxDocumentBytes} bytes`,
          );
        }

        chunks.push(buf);
      }
    } catch (error) {
      if (error instanceof ClientIdMetadataError) {
        throw error;
      }

      // The answer broke off, or ran past the timeout.
      throw new ClientIdMetadataError(
        `Could not read client metadata: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { temporary: true },
      );
    }

    return {
      body: Buffer.concat(chunks).toString("utf8"),
      headers: response.headers,
    };
  }
}
