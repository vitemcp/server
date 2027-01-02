/**
 * AuthProvider Base Class
 * High-level abstraction for OAuth authentication that simplifies configuration
 */

import type { ClientIdMetadataOptions } from "../clientIdMetadata.js";
import type { TokenStorage, UpstreamTokenSet } from "../types.js";

import { OAuthProxy } from "../OAuthProxy.js";
import { jwtClaims } from "../utils/claimsExtractor.js";
import { withoutTrailingSlash } from "../utils/trailingSlash.js";

/**
 * Configuration common to all OAuth providers.
 */
export interface AuthProviderConfig {
  /**
   * Allow-list of redirect URI patterns accepted by Dynamic Client
   * Registration. Required for any deployment that exposes /oauth/register
   * or /oauth/authorize — an empty/unset list rejects every URI.
   *
   * Example: `["https://yourapp.example.com/*"]`
   *
   * Prior versions defaulted to `["http://localhost:*", "https://*"]`, which
   * enabled CWE-601 open-redirect / authorization-code theft. See the
   * SECURITY advisory before loosening this.
   */
  allowedRedirectUriPatterns?: string[];
  /**
   * Accept PKCE `plain` as well as `S256` (default: false), for the rare
   * client that cannot hash. See `OAuthProxyConfig.allowPlainPkce` first.
   */
  allowPlainPkce?: boolean;
  /** Base URL where the MCP server is accessible. A trailing slash is ignored. */
  baseUrl: string;
  /** OAuth client ID */
  clientId: string;
  /**
   * Client ID Metadata Document support, on by default. Set `allowedDomains`
   * to limit which hosts client metadata is fetched from, or `enabled: false`
   * to turn it off.
   */
  clientIdMetadata?: ClientIdMetadataOptions;
  /** OAuth client secret */
  clientSecret: string;
  /** Require user consent screen (default: true) */
  consentRequired?: boolean;
  /** Encryption key for token storage (auto-generated if not provided, set to false to disable) */
  encryptionKey?: false | string;
  /**
   * Extra query parameters for the upstream authorization request, such as
   * `prompt`. The ones the proxy sets itself (`client_id`, `redirect_uri`,
   * `response_type`, `state`, `scope`, `code_challenge`,
   * `code_challenge_method`) are ignored. `GoogleProvider` sends
   * `access_type=offline` unless this says otherwise.
   */
  extraAuthorizationParams?: Record<string, string>;
  /** JWT signing key (auto-generated if not provided) */
  jwtSigningKey?: string;
  /** Scopes to request (defaults vary by provider) */
  scopes?: string[];
  /** Token storage backend (default: MemoryTokenStorage) */
  tokenStorage?: TokenStorage;
}

/**
 * Configuration for generic OAuth provider (user-specified endpoints).
 */
export interface GenericOAuthProviderConfig extends AuthProviderConfig {
  /** OAuth authorization endpoint URL */
  authorizationEndpoint: string;
  /** OAuth token endpoint URL */
  tokenEndpoint: string;
  /** Token endpoint auth method (default: "client_secret_basic") */
  tokenEndpointAuthMethod?: "client_secret_basic" | "client_secret_post";
}

/**
 * Standard session type for OAuth providers.
 * Contains the upstream access token and optional metadata.
 */
export interface OAuthSession {
  /** The upstream OAuth access token */
  accessToken: string;
  /**
   * Custom claims passed through from the upstream tokens (see
   * `customClaimsPassthrough`). Unset when there are none.
   */
  claims?: Record<string, unknown>;
  /** Token expiration time (Unix timestamp in seconds) */
  expiresAt?: number;
  /** ID token from OIDC providers */
  idToken?: string;
  /** Refresh token (if available) */
  refreshToken?: string;
  /** Scopes granted by the OAuth provider */
  scopes?: string[];
}

/**
 * Abstract base class for OAuth providers.
 * Encapsulates OAuthProxy creation, authenticate function, and oauth config.
 *
 * Subclasses only need to implement the endpoint and default scope methods.
 */
export abstract class AuthProvider<
  TSession extends OAuthSession = OAuthSession,
> {
  protected config: AuthProviderConfig;
  /**
   * Get the proxy, creating it lazily if needed.
   *
   * Refuses to rebuild after `destroy()`. Lazily replacing a torn-down proxy
   * would be silently wrong twice over: the replacement starts the very timers
   * `destroy()` released, and `ViteMCP` captured the original by reference when
   * it mounted the OAuth routes, so the token endpoint would keep answering
   * from the old instance while `authenticate()` verified against the new one —
   * with different auto-generated signing keys, every token minted by one is
   * invalid to the other.
   */
  protected get proxy(): OAuthProxy {
    if (this._destroyed) {
      throw new Error(
        "AuthProvider has been destroyed. Create a new provider rather than reusing this one.",
      );
    }

    if (!this._proxy) {
      this._proxy = this.createProxy();
    }
    return this._proxy;
  }

  private _destroyed = false;

  private _proxy: OAuthProxy | undefined;

  constructor(config: AuthProviderConfig) {
    this.config = {
      ...config,
      baseUrl: withoutTrailingSlash(config.baseUrl),
    };
    // Note: proxy is created lazily to allow subclass constructors to run first
  }

  /**
   * Authenticate function to be used by ViteMCP.
   * Extracts Bearer token, validates it, and returns session with upstream access token.
   */
  async authenticate(
    request: Request | undefined,
  ): Promise<TSession | undefined> {
    if (!request) {
      // stdio transport - no HTTP authentication
      return undefined;
    }

    // RFC 9110 §11.1: an authentication scheme's name is case-insensitive, and
    // RFC 6750 §2.1 puts one or more spaces between it and the token. A token
    // cannot start with a space, so everything after them is the token.
    const token = /^bearer +(\S.*)$/i.exec(
      request.headers.get("authorization") ?? "",
    )?.[1];
    if (!token) {
      return undefined;
    }

    const loaded = await this.proxy.loadAccessToken(token);

    if (!loaded) {
      return undefined;
    }

    return this.createSession(loaded.upstreamTokens, loaded.claims);
  }

  /**
   * Release the resources held by the proxy this provider built for itself.
   *
   * That proxy runs two cleanup timers — its own sweep and its token
   * storage's. Neither keeps the Node event loop alive, so a process that has
   * stopped serving exits without this, but the timers run on until it does.
   * `getProxy().destroy()` reaches the same teardown; this exists so a caller
   * holding only the provider does not have to know that.
   *
   * Terminal: the provider will not serve again afterwards, and any later use
   * throws rather than quietly building a replacement. Call it when the process
   * is shutting down, after the HTTP server has finished draining — a request
   * still in flight would otherwise resurrect what this just released.
   *
   * Safe to call more than once, and a no-op if the lazy proxy was never
   * created.
   */
  destroy(): void {
    this._destroyed = true;
    this._proxy?.destroy();
    this._proxy = undefined;
  }

  /**
   * Get the OAuth configuration object for ViteMCP ServerOptions.
   */
  getOAuthConfig(): {
    authorizationServer: ReturnType<
      OAuthProxy["getAuthorizationServerMetadata"]
    >;
    enabled: true;
    protectedResource: {
      authorizationServers: string[];
      resource: string;
      scopesSupported: string[];
    };
    proxy: OAuthProxy;
  } {
    return {
      authorizationServer: this.proxy.getAuthorizationServerMetadata(),
      enabled: true,
      protectedResource: {
        authorizationServers: [this.config.baseUrl],
        resource: this.config.baseUrl,
        scopesSupported: this.config.scopes ?? this.getDefaultScopes(),
      },
      proxy: this.proxy,
    };
  }

  /**
   * Get the OAuthProxy instance (for advanced use cases).
   */
  getProxy(): OAuthProxy {
    return this.proxy;
  }

  /** Create the underlying OAuthProxy with provider-specific configuration */
  protected abstract createProxy(): OAuthProxy;

  /**
   * Create a session object from upstream tokens, and the custom claims the
   * caller's token carries.
   * Override in subclasses to add provider-specific session data.
   */
  protected createSession(
    upstreamTokens: UpstreamTokenSet,
    claims?: Record<string, unknown>,
  ): TSession {
    // Counted from when the upstream token was issued. This runs on every
    // request, so counting from now put `expiresAt` a full lifetime away each
    // time, and a token minutes from lapsing looked freshly minted. Storage
    // that round-trips through JSON — the default encrypted one does — hands
    // `issuedAt` back as a string, which `Date` reads as well; a token set
    // without a readable one is counted from now, rather than to `NaN`.
    const issuedAt = new Date(upstreamTokens.issuedAt).getTime() || Date.now();

    return {
      accessToken: upstreamTokens.accessToken,
      // Typed and documented, and never set: a `canAccess` reading a role
      // from it, as the guide's own example does, refused everyone.
      ...(claims ? { claims } : {}),
      expiresAt: upstreamTokens.expiresIn
        ? Math.floor(issuedAt / 1000) + upstreamTokens.expiresIn
        : undefined,
      idToken: upstreamTokens.idToken,
      refreshToken: upstreamTokens.refreshToken,
      scopes: upstreamTokens.scope,
    } as TSession;
  }

  /** Get the authorization endpoint for this provider */
  protected abstract getAuthorizationEndpoint(): string;

  /** Default scopes for this provider */
  protected abstract getDefaultScopes(): string[];

  /** Get the token endpoint for this provider */
  protected abstract getTokenEndpoint(): string;

  /**
   * The claims of the upstream ID token, for a subclass to fill its session's
   * own fields from. Read as `customClaimsPassthrough` reads them, signature
   * unchecked, but whether or not it is on: it decides only what
   * `session.claims` carries. `null` when there is no ID token, or it is opaque
   * or malformed.
   */
  protected readIdTokenClaims(
    upstreamTokens: UpstreamTokenSet,
  ): null | Record<string, unknown> {
    try {
      return upstreamTokens.idToken ? jwtClaims(upstreamTokens.idToken) : null;
    } catch {
      return null;
    }
  }
}
