import type { ClientIdMetadataOptions } from "./clientIdMetadata.js";

/**
 * OAuth Proxy Types
 * Type definitions for the OAuth 2.1 Proxy implementation
 */

/**
 * Default TTL values for token expiration (in seconds)
 */
export const DEFAULT_ACCESS_TOKEN_TTL = 3600; // 1 hour
export const DEFAULT_ACCESS_TOKEN_TTL_NO_REFRESH = 31536000; // 1 year
export const DEFAULT_REFRESH_TOKEN_TTL = 2592000; // 30 days

/**
 * The token endpoint authentication methods the proxy can verify, and so the
 * only ones a client may register with.
 */
export const TOKEN_ENDPOINT_AUTH_METHODS = [
  "client_secret_basic",
  "client_secret_post",
  "none",
] as const;
export const DEFAULT_AUTHORIZATION_CODE_TTL = 300; // 5 minutes
export const DEFAULT_TRANSACTION_TTL = 600; // 10 minutes

/**
 * Default timeout for upstream token/refresh HTTP requests (in milliseconds)
 */
export const DEFAULT_UPSTREAM_REQUEST_TIMEOUT_MS = 10000; // 10 seconds

/**
 * OAuth authorization request parameters
 */
export interface AuthorizationParams {
  [key: string]: unknown;
  client_id: string;
  code_challenge?: string;
  code_challenge_method?: string;
  redirect_uri: string;
  response_type: string;
  scope?: string;
  state?: string;
}

/**
 * Authorization code storage with PKCE validation
 */
export interface ClientCode {
  /** Client ID that owns this code */
  clientId: string;
  /** Authorization code */
  code: string;
  /** PKCE code challenge for validation */
  codeChallenge: string;
  /** PKCE code challenge method */
  codeChallengeMethod: string;
  /** Code creation timestamp */
  createdAt: Date;
  /** Code expiration timestamp */
  expiresAt: Date;
  /**
   * The redirect URI the code was authorized for. Absent from a code stored by
   * a version that did not record it, which is redeemed without the check.
   */
  redirectUri?: string;
  transactionId: string;
  /** Upstream tokens obtained from provider */
  upstreamTokens: UpstreamTokenSet;
  /** Whether code has been used */
  used?: boolean;
}

/**
 * Consent data for user approval
 */
export interface ConsentData {
  clientName: string;
  provider: string;
  /** Where the client is sent once the user approves. */
  redirectUri?: string;
  scope: string[];
  timestamp: number;
  transactionId: string;
}

/**
 * Custom claims passthrough configuration
 */
export interface CustomClaimsPassthroughConfig {
  /** Allow nested objects/arrays in claims. Default: false (only primitives) */
  allowComplexClaims?: boolean;

  /** Only passthrough these specific claims (allowlist). Default: undefined (allow all non-protected) */
  allowedClaims?: string[];

  /** Never passthrough these claims (blocklist, in addition to protected claims). Default: [] */
  blockedClaims?: string[];

  /** Prefix upstream claims to prevent collisions. Default: false (no prefix) */
  claimPrefix?: false | string;

  /** Enable passthrough from upstream access token (if JWT format). Default: true */
  fromAccessToken?: boolean;

  /** Enable passthrough from upstream ID token. Default: true */
  fromIdToken?: boolean;

  /** Maximum length for claim values. Default: 2000 */
  maxClaimValueSize?: number;
}

/**
 * Client metadata for storage
 */
export interface DCRClientMetadata {
  /** OpenID Connect application type (`"native"` or `"web"`). */
  application_type?: "native" | "web";
  client_name?: string;
  client_uri?: string;
  contacts?: string[];
  jwks?: Record<string, unknown>;
  jwks_uri?: string;
  logo_uri?: string;
  policy_uri?: string;
  scope?: string;
  software_id?: string;
  software_version?: string;
  tos_uri?: string;
}

/**
 * RFC 7591 Dynamic Client Registration Request
 */
export interface DCRRequest {
  /**
   * OpenID Connect application type: `"native"` for local/loopback clients,
   * `"web"` for hosted ones. Required of MCP clients by SEP-837 so that
   * OpenID-aware authorization servers do not mis-apply redirect-URI rules.
   */
  application_type?: "native" | "web";
  client_name?: string;
  /** Client homepage URL */
  client_uri?: string;
  /** Contact email addresses */
  contacts?: string[];
  /** Allowed grant types */
  grant_types?: string[];
  /** JWKS object */
  jwks?: Record<string, unknown>;
  jwks_uri?: string;
  /** Client logo URL */
  logo_uri?: string;
  /** Privacy policy URL */
  policy_uri?: string;
  /** REQUIRED: Array of redirect URIs */
  redirect_uris: string[];
  /** Allowed response types */
  response_types?: string[];
  /** Requested scope */
  scope?: string;
  /** Software identifier */
  software_id?: string;
  software_version?: string;
  /** Token endpoint authentication method */
  token_endpoint_auth_method?: string;
  /** Terms of service URL */
  tos_uri?: string;
}

/**
 * RFC 7591 Dynamic Client Registration Response
 */
export interface DCRResponse {
  /** Echoed application type, so the client can confirm what was registered. */
  application_type?: "native" | "web";
  /** REQUIRED: Client identifier */
  client_id: string;
  /** Client ID issued timestamp */
  client_id_issued_at?: number;
  client_name?: string;
  client_secret?: string;
  /** Client secret expiration (0 = never) */
  client_secret_expires_at?: number;
  client_uri?: string;
  contacts?: string[];
  grant_types?: string[];
  jwks?: Record<string, unknown>;
  jwks_uri?: string;
  logo_uri?: string;
  policy_uri?: string;
  /** Echo back all registered metadata */
  redirect_uris: string[];
  registration_access_token?: string;
  registration_client_uri?: string;
  response_types?: string[];
  scope?: string;
  software_id?: string;
  software_version?: string;
  token_endpoint_auth_method?: string;
  tos_uri?: string;
}

/**
 * OAuth error response
 */
export interface OAuthError {
  error: string;
  error_description?: string;
  error_uri?: string;
}

/**
 * OAuth Proxy provider for pre-configured providers
 */
export interface OAuthProviderConfig {
  baseUrl: string;
  clientId: string;
  clientSecret: string;
  consentRequired?: boolean;
  scopes?: string[];
}

/**
 * Configuration for the OAuth Proxy
 */
export interface OAuthProxyConfig {
  /**
   * Lifetime in seconds of a swapped access token whose upstream token
   * response carries no `expires_in`. A positive one takes precedence, so this
   * does not shorten tokens from a provider that sets it. Without either, the
   * default is 3600 when the upstream issued a refresh token, and 31536000
   * (one year) when it did not.
   */
  accessTokenTtl?: number;
  /**
   * Scopes the proxy itself needs from the upstream provider. They are added
   * to every upstream authorization request, whatever scopes the client asked
   * for, and are not advertised to clients. Entra ID, for one, issues a
   * refresh token only for `offline_access`, which `AzureProvider` adds so.
   */
  additionalUpstreamScopes?: string[];
  /**
   * Allow-list of redirect URI patterns accepted by Dynamic Client Registration.
   *
   * A client calling POST /oauth/register must present a `redirect_uri` that
   * matches one of these patterns (exact string or glob with `*` / `?`);
   * otherwise the registration is rejected with `invalid_redirect_uri`. Once
   * registered, the same exact URI must be echoed back at /oauth/authorize —
   * the proxy performs an exact per-client match per RFC 6749 §3.1.2.3,
   * except that a loopback URI may come back on any port (RFC 8252 §7.3).
   *
   * Behaviour by value:
   *   - `undefined` (default): allow `http://localhost:*` and `http://127.0.0.1:*`
   *     only. Covers the standard MCP use-case of dynamic loopback ports.
   *   - `[]` (empty array): DCR rejects every URI — use for deployments that
   *     configure patterns explicitly and want no implicit fallback.
   *   - `["pattern", ...]`: accept URIs matching any glob pattern in the list.
   *
   * Do not widen the default beyond loopback addresses — allowing arbitrary
   * https URLs enables CWE-601 open-redirect / authorization-code theft.
   */
  allowedRedirectUriPatterns?: string[];
  /**
   * Accept `code_challenge_method=plain` at the authorization endpoint
   * (default: false).
   *
   * RFC 7636 §4.2 requires S256 of any client that can compute a SHA-256
   * digest, and OAuth 2.1 — which the MCP authorization spec builds on — drops
   * `plain` altogether. With `plain` the challenge *is* the verifier, so the
   * value sits in the authorization request, in browser history, and in every
   * proxy log along the way; anyone who reads it there can redeem a stolen
   * authorization code. S256 leaks only a hash.
   *
   * Left as an escape hatch for the rare client that genuinely cannot hash.
   * Enabling it re-advertises `plain` in the authorization server metadata.
   * It does not reach Client ID Metadata Document clients, which are held to
   * S256 either way.
   */
  allowPlainPkce?: boolean;
  /** Authorization code TTL in seconds (default: 300) */
  authorizationCodeTtl?: number;
  /** Base URL of this proxy server. A trailing slash is ignored. */
  baseUrl: string;
  /**
   * Client ID Metadata Document support (the mechanism that supersedes DCR).
   *
   * Enabled by default. Because resolving a URL-formatted `client_id` means
   * fetching a client-supplied URL, the resolver refuses internal addresses,
   * does not follow redirects, and caps both response size and time; set
   * `allowedDomains` to narrow it further to hosts you trust.
   */
  clientIdMetadata?: ClientIdMetadataOptions;
  /** Require user consent (default: true) */
  consentRequired?: boolean;
  /** Secret key for signing consent cookies */
  consentSigningKey?: string;
  /**
   * Custom claims passthrough configuration.
   * When enabled (default), extracts custom claims from upstream access token and ID token
   * and includes them in the proxy's issued JWT tokens.
   * This enables authorization based on upstream roles, permissions, etc.
   * Set to false to disable claims passthrough entirely.
   * Default: true (enabled with default settings)
   */
  customClaimsPassthrough?: boolean | CustomClaimsPassthroughConfig;
  /** Enable token swap pattern (default: true) - issues short-lived JWTs instead of passing through upstream tokens */
  enableTokenSwap?: boolean;
  /** Encryption key for token storage (default: auto-generated). Set to false to disable encryption. */
  encryptionKey?: false | string;
  /**
   * Extra query parameters appended to the upstream authorization URL.
   * Required by providers such as Google, which only issues a refresh_token
   * when the authorization request carries `access_type=offline` (and
   * re-issues it on re-auth with `prompt=consent`). Without these, access
   * expires after the upstream token TTL and can never be renewed.
   *
   * Core OAuth parameters managed by the proxy (client_id, redirect_uri,
   * response_type, state, scope, code_challenge, code_challenge_method)
   * cannot be overridden — entries with those keys are ignored.
   */
  extraAuthorizationParams?: Record<string, string>;
  /** Forward the client's S256 PKCE to upstream (default: false) */
  forwardPkce?: boolean;
  /** Secret key for signing JWTs when token swap is enabled */
  jwtSigningKey?: string;
  /** OAuth callback path (default: /oauth/callback) */
  redirectPath?: string;
  /**
   * Refresh token TTL in seconds, when the upstream does not say how long its
   * refresh token lasts (default: 2592000)
   */
  refreshTokenTtl?: number;
  /** Scopes to request from upstream provider */
  scopes?: string[];
  /** Custom token storage backend */
  tokenStorage?: TokenStorage;
  /**
   * Verifies each access token the upstream issues, on code exchange and on
   * refresh. A token it rejects is refused, and no tokens are issued for it.
   */
  tokenVerifier?: TokenVerifier;
  /** Transaction TTL in seconds (default: 600) */
  transactionTtl?: number;
  /** Upstream provider's authorization endpoint URL */
  upstreamAuthorizationEndpoint: string;
  /** Pre-registered client ID with upstream provider */
  upstreamClientId: string;
  /** Pre-registered client secret with upstream provider */
  upstreamClientSecret: string;
  /**
   * Issuer identifier of the upstream authorization server, used to validate
   * the `iss` parameter on authorization responses (RFC 9207).
   *
   * Defaults to the origin of `upstreamAuthorizationEndpoint`. Set this when
   * the provider's issuer differs from that origin.
   */
  upstreamIssuer?: string;
  /** Timeout in milliseconds for upstream token/refresh HTTP requests (default: 10000) */
  upstreamRequestTimeoutMs?: number;
  /** Upstream provider's token endpoint URL */
  upstreamTokenEndpoint: string;
  /** Upstream token endpoint authentication method (default: "client_secret_basic") */
  upstreamTokenEndpointAuthMethod?:
    | "client_secret_basic"
    | "client_secret_post";
}

/**
 * OAuth transaction tracking active authorization flows
 */
export interface OAuthTransaction {
  /** Client's callback URL */
  clientCallbackUrl: string;
  /** Client's PKCE code challenge */
  clientCodeChallenge: string;
  /** Client's PKCE code challenge method (S256 or plain) */
  clientCodeChallengeMethod: string;
  /** Client ID from registration */
  clientId: string;
  /**
   * Digest of the cookie held by the browser the consent screen was shown to.
   * Approving the request and finishing it both take that cookie.
   */
  consentBinding?: string;
  /** Whether user consent was given */
  consentGiven?: boolean;
  /** Transaction creation timestamp */
  createdAt: Date;
  /** Transaction expiration timestamp */
  expiresAt: Date;
  /** Whether the upstream authorization uses the client's S256 challenge */
  forwardPkce?: true;
  /** Unique transaction ID */
  id: string;
  /** Additional state data */
  metadata?: Record<string, unknown>;
  /** Proxy-generated PKCE challenge for upstream */
  proxyCodeChallenge: string;
  /** Proxy-generated PKCE verifier for upstream */
  proxyCodeVerifier: string;
  /** Requested scopes */
  scope: string[];
  /** The client's OAuth state parameter; empty when it sent none */
  state: string;
  /**
   * Issuer identifier of the upstream authorization server this transaction
   * was started against, recorded so the `iss` returned on the callback can be
   * validated against it (RFC 9207).
   */
  upstreamIssuer: string;
}

/**
 * PKCE pair
 */
export interface PKCEPair {
  challenge: string;
  verifier: string;
}

/**
 * Dynamic client registration data
 */
export interface ProxyDCRClient {
  /** Primary (first) registered callback URL */
  callbackUrl: string;
  /** Proxy-issued client ID (not the upstream provider's client_id) */
  clientId: string;
  /** Proxy-issued client secret (not the upstream provider's client_secret) */
  clientSecret?: string;
  /** Client metadata from registration request */
  metadata?: DCRClientMetadata;
  /** All redirect URIs registered by this client */
  redirectUris: string[];
  /** Client registration timestamp */
  registeredAt: Date;
  /**
   * How this client came to be known, where that changes the rules applied to
   * it. `"cimd"` marks a public client resolved from a Client ID Metadata
   * Document: it holds no secret and its identity is a URL anyone can name, so
   * the proxy requires S256 PKCE of it. Absent for a Dynamic Client
   * Registration.
   */
  source?: "cimd";
  /**
   * How the client authenticates at the token endpoint, as it registered.
   * `"none"` is a public client: it is issued no secret and must use S256
   * PKCE. Either secret method obliges it to authenticate on every token
   * request.
   *
   * Absent on registrations written before this was recorded, when every
   * client was issued a secret whatever it asked for. Those are treated as
   * public clients that may still authenticate with that secret.
   */
  tokenEndpointAuthMethod?: TokenEndpointAuthMethod;
}

/**
 * OAuth refresh token request
 */
export interface RefreshRequest {
  client_id: string;
  client_secret?: string;
  grant_type: "refresh_token";
  refresh_token: string;
  scope?: string;
}

/**
 * Token endpoint authentication methods a Dynamic Client Registration may ask
 * for (RFC 7591 §2).
 */
export type TokenEndpointAuthMethod =
  (typeof TOKEN_ENDPOINT_AUTH_METHODS)[number];

/**
 * Token mapping for JWT swap pattern
 * Maps JTI to upstream token reference
 */
export interface TokenMapping {
  /**
   * Whether the client authenticated with its secret when this token was
   * issued. A refresh token issued that way is only redeemed by a client that
   * authenticates again; otherwise omitting the secret would turn it back into
   * a bearer token.
   */
  clientAuthenticated?: boolean;
  clientId: string;
  /** Creation timestamp */
  createdAt: Date;
  /** Expiration timestamp */
  expiresAt: Date;
  /** JTI from ViteMCP JWT */
  jti: string;
  /** Scopes */
  scope: string[];
  /** Reference to upstream token set */
  upstreamTokenKey: string;
}

/**
 * OAuth token request
 */
export interface TokenRequest {
  client_id: string;
  client_secret?: string;
  code: string;
  code_verifier?: string;
  grant_type: "authorization_code";
  /** Optional: OAuth 2.1 drops it from the token request. */
  redirect_uri?: string;
}

/**
 * OAuth token response
 */
export interface TokenResponse {
  access_token: string;
  expires_in: number;
  id_token?: string;
  refresh_token?: string;
  scope?: string;
  token_type: string;
}

/**
 * Token storage interface
 */
export interface TokenStorage {
  /** Clean up expired entries */
  cleanup(): Promise<void>;
  /** Delete a value */
  delete(key: string): Promise<void>;
  /**
   * Retrieve a value, or `null` if the key is absent or expired. Reject when
   * the storage cannot be read: the proxy answers `server_error` then, while
   * `null` has it tell the client that its token is no longer valid.
   */
  get(key: string): Promise<null | unknown>;
  /**
   * Save a value that expires `ttl` seconds from now: never, when `ttl` is
   * omitted or infinite, and at once, when it is 0 or less.
   */
  save(key: string, value: unknown, ttl?: number): Promise<void>;
  /**
   * Atomically retrieve a value and delete it, returning `null` if the key was
   * absent. At most one caller may observe a given value. As with `get`,
   * reject when the storage cannot be read, and keep the value.
   *
   * Optional, but **required for correctness whenever concurrent requests can
   * reach the same record** — which includes a single process, since the check
   * and the delete straddle an await. The OAuth proxy consumes authorization
   * codes, transactions and refresh-token mappings through it, and single-use
   * enforcement depends on the atomicity. Without it the proxy falls back to a
   * non-atomic get + delete, where two concurrent requests can both redeem the
   * same authorization code, or both redeem the same refresh token and walk
   * away with two independent token chains.
   *
   * Most backends expose a suitable primitive: Redis `GETDEL`, DynamoDB
   * `DeleteItem` with `ReturnValues: "ALL_OLD"`, or SQL
   * `DELETE ... RETURNING *`.
   */
  take?(key: string): Promise<null | unknown>;
}

/**
 * Token verification result
 */
export interface TokenVerificationResult {
  claims?: Record<string, unknown>;
  error?: string;
  valid: boolean;
}

/**
 * Token verifier for validating upstream tokens
 */
export interface TokenVerifier {
  verify(token: string): Promise<TokenVerificationResult>;
}

/**
 * Token set from upstream OAuth provider
 */
export interface UpstreamTokenSet {
  accessToken: string;
  /** Token expiration in seconds; 0 when the upstream did not say */
  expiresIn: number;
  /** ID token (for OIDC) */
  idToken?: string;
  /** Token issuance timestamp */
  issuedAt: Date;
  /** Refresh token expiration in seconds (if provided by upstream) */
  refreshExpiresIn?: number;
  /** Refresh token (if provided) */
  refreshToken?: string;
  /** Granted scopes */
  scope: string[];
  /** Token type (usually "Bearer") */
  tokenType: string;
}
