# OAuth

ViteMCP ships an OAuth 2.1 proxy that lets MCP clients authenticate against
providers which do not support Dynamic Client Registration. It presents a
DCR-compliant face to the client while using pre-registered credentials
upstream, and handles the whole authorization flow: PKCE, consent, token
exchange, refresh, and storage.

This is the complete OAuth reference. For the abbreviated version, see
[Authentication](../README.md#authentication) in the README.

## Contents

- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Provider setup](#provider-setup)
- [Protecting tools](#protecting-tools)
- [Configuration](#configuration)
- [Token handling](#token-handling)
- [Storage](#storage)
- [Running multiple instances](#running-multiple-instances)
- [JWKS verification](#jwks-verification)
- [Client registration](#client-registration)
- [Security](#security)
- [Limitations](#limitations)
- [Troubleshooting](#troubleshooting)
- [Testing](#testing)
- [Examples](#examples)
- [References](#references)

## How it works

```
1. Client → Proxy      DCR registration; proxy returns its own credentials
2. Client → Proxy      Authorization request with the client's PKCE challenge
3. Proxy  → User       Consent screen (prevents confused-deputy)
4. Proxy  → Upstream   Authorization with the proxy's own PKCE challenge
5. Upstream → Proxy    Authorization code, exchanged for upstream tokens
6. Proxy  → Client     Proxy-issued authorization code
7. Client → Proxy      Token exchange with the client's PKCE verifier
```

Two PKCE pairs are in play: one between client and proxy, one between proxy and
upstream. Neither party ever sees the other's verifier.

Set `forwardPkce: true` to send the client's S256 challenge upstream in step 4
instead of the proxy's. The upstream code then waits for step 7 rather than
being exchanged in step 5: the proxy checks the client's verifier and redeems the
code with it. A client that sends a `plain` challenge or none still gets the
proxy's own pair upstream. If the provider refuses that exchange, the client
gets `invalid_grant`, the provider's code and description in its own
(`Upstream token exchange failed (invalid_client: …)`), since its code cannot be
redeemed: passed on, `invalid_client` read as the client's own credentials
refused.

If the provider answers step 5 with an error instead of a code — the user denied
access on its screen, say — the proxy ends the flow there. It sends the error to
the client in place of step 6: `error` and `error_description` on the redirect
URI the client registered, with the client's own `state` and `iss` (RFC 6749
§4.1.2.1). A description with characters outside what the RFC allows is cleaned
up to fit. A callback whose `state` names no live transaction is answered with
the error as JSON, and nothing is sent to any client.

A code that cannot be redeemed in step 5 ends the flow the same way, whether the
provider refuses it or the exchange fails on the way. Its token endpoint's error
codes are not ones an authorization response may carry, so the client gets
`server_error`, the provider's code leading the description
(`invalid_grant: Code expired`); a token `tokenVerifier` refuses is
`access_denied`. A failure of the proxy's own is logged on the server and sent
as a bare `server_error`.

Only `S256` is accepted. `plain` makes the challenge and the verifier the same
value, so the secret that redeems an authorization code ends up in browser
history, referrer headers and proxy logs — RFC 7636 §4.2 requires S256 of any
client that can hash, and OAuth 2.1 removes `plain` outright. Set
`allowPlainPkce: true` for the rare client that genuinely cannot compute a
SHA-256 digest; it re-advertises `plain` in the metadata as well.

These endpoints are registered automatically:

| Endpoint                                  | Method   | Purpose                              |
| ----------------------------------------- | -------- | ------------------------------------ |
| `/oauth/register`                         | POST     | RFC 7591 Dynamic Client Registration |
| `/oauth/authorize`                        | GET      | Authorization initiation             |
| `/oauth/callback`                         | GET      | Provider callback handler            |
| `/oauth/consent`                          | GET/POST | User consent screen                  |
| `/oauth/token`                            | POST     | Token exchange and refresh           |
| `/.well-known/oauth-authorization-server` | GET      | RFC 8414 discovery metadata          |

## Quick start

### Pre-configured provider

The `auth` option is the shortest path. Everything else on this page is
optional.

```typescript
import {
  ViteMCP,
  getAuthSession,
  GoogleProvider,
  requireAuth,
} from "@vitemcp/server";

const server = new ViteMCP({
  auth: new GoogleProvider({
    baseUrl: "https://your-server.com",
    clientId: process.env.GOOGLE_CLIENT_ID!,
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    scopes: ["openid", "profile", "email"],
  }),
  name: "My Server",
  version: "1.0.0",
});

server.addTool({
  canAccess: requireAuth,
  description: "Get user profile from Google",
  execute: async (_args, { auth }) => {
    const { accessToken } = getAuthSession(auth);
    const response = await fetch(
      "https://www.googleapis.com/oauth2/v2/userinfo",
      { headers: { Authorization: `Bearer ${accessToken}` } },
    );
    return JSON.stringify(await response.json());
  },
  name: "get-profile",
});

await server.start({
  transportType: "httpStream",
  httpStream: { port: 3000 },
});
```

Requires the `httpStream` transport.

### Any other provider

For providers without a pre-built class (Auth0, Okta, SAP, …), use
`OAuthProvider` and supply the two endpoints yourself:

```typescript
import { ViteMCP, OAuthProvider } from "@vitemcp/server";

const server = new ViteMCP({
  auth: new OAuthProvider({
    authorizationEndpoint: "https://provider.com/oauth/authorize",
    baseUrl: "https://your-server.com",
    clientId: process.env.OAUTH_CLIENT_ID!,
    clientSecret: process.env.OAUTH_CLIENT_SECRET!,
    scopes: ["openid", "profile"],
    tokenEndpoint: "https://provider.com/oauth/token",
  }),
  name: "My Server",
  version: "1.0.0",
});
```

### Driving the proxy directly

When you need control over proxy behaviour, construct an `OAuthProxy` and pass
it through the `oauth` option:

```typescript
import { ViteMCP } from "@vitemcp/server";
import { OAuthProxy } from "@vitemcp/server/auth";

const authProxy = new OAuthProxy({
  baseUrl: "https://your-server.com",
  scopes: ["openid", "profile"],
  upstreamAuthorizationEndpoint: "https://provider.com/oauth/authorize",
  upstreamClientId: process.env.OAUTH_CLIENT_ID!,
  upstreamClientSecret: process.env.OAUTH_CLIENT_SECRET!,
  upstreamTokenEndpoint: "https://provider.com/oauth/token",
});

const server = new ViteMCP({
  name: "My Server",
  oauth: {
    authorizationServer: authProxy.getAuthorizationServerMetadata(),
    enabled: true,
    proxy: authProxy,
  },
  version: "1.0.0",
});
```

A provider class exposes its own proxy via `getProxy()`, so you can take the
same route starting from `GoogleProvider` and friends.

## Provider setup

Every provider needs the redirect URI registered as `{baseUrl}/oauth/callback`,
or `{baseUrl}` followed by your `redirectPath` if you set one.

### Google

Create an OAuth 2.0 Client ID in the
[Google Cloud Console](https://console.cloud.google.com/apis/credentials) with
application type "Web application".

```typescript
import { ViteMCP, GoogleProvider } from "@vitemcp/server";

const server = new ViteMCP({
  auth: new GoogleProvider({
    baseUrl: "https://your-server.com",
    clientId: "xxx.apps.googleusercontent.com",
    clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
    scopes: ["openid", "profile", "email"],
  }),
  name: "My Server",
  version: "1.0.0",
});
```

Common scopes: `openid`, `profile`, `email`,
`https://www.googleapis.com/auth/gmail.readonly`.

Google only issues a `refresh_token` when the authorization request carries
`access_type=offline`, so `GoogleProvider` sends it. Google sends the token at a
user's first consent only: add `extraAuthorizationParams: { prompt: "consent" }`
to get one at every sign-in, or `{ access_type: "online" }` to go without — see
[Extra authorization parameters](#extra-authorization-parameters).

The session's `email` is the user's address, from the ID token, and is set only
when Google has verified it: `getAuthSession<GoogleSession>(auth).email`.

### GitHub

Create an OAuth App under
[Developer Settings](https://github.com/settings/developers).

```typescript
import { ViteMCP, GitHubProvider } from "@vitemcp/server";

const server = new ViteMCP({
  auth: new GitHubProvider({
    baseUrl: "https://your-server.com",
    clientId: process.env.GITHUB_CLIENT_ID!,
    clientSecret: process.env.GITHUB_CLIENT_SECRET!,
    scopes: ["read:user", "user:email"],
  }),
  name: "My Server",
  version: "1.0.0",
});
```

Common scopes: `read:user`, `user:email`, `repo`, `read:org`.

### Azure / Entra ID

Register an application in the
[Azure Portal](https://portal.azure.com/#blade/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)
and create a client secret under "Certificates & secrets".

```typescript
import { ViteMCP, AzureProvider } from "@vitemcp/server";

const server = new ViteMCP({
  auth: new AzureProvider({
    baseUrl: "https://your-server.com",
    clientId: process.env.AZURE_CLIENT_ID!,
    clientSecret: process.env.AZURE_CLIENT_SECRET!,
    scopes: ["openid", "profile", "email"],
    tenantId: "common",
  }),
  name: "My Server",
  version: "1.0.0",
});
```

`tenantId` accepts `common` (any Azure AD account), `organizations` (any
organizational account), `consumers` (personal Microsoft accounts), or a
specific tenant ID. Common scopes: `openid`, `profile`, `email`, `User.Read`,
`Mail.Read`.

Entra ID issues a refresh token only when the authorization request asks for
`offline_access`, and without one a session ends with the upstream access token,
after about an hour. `AzureProvider` adds it to every request it sends to
Microsoft, so you don't need to list it in `scopes`, and clients are not offered
it.

The session's `upn` is the user principal name, from the ID token. Entra ID puts
it in a v2.0 ID token only when the app registration asks for it as an optional
claim, so without that it stays unset. It can change: don't key users by it, or
decide access by it.

Tenant-scoped providers often return an `iss` that differs from the
authorization endpoint's origin. If so, set `upstreamIssuer` to the real issuer
or the RFC 9207 check will reject the callback.

## Protecting tools

Configuring `auth` already closes the endpoint: a request that arrives without a
valid bearer token is refused at the transport with `401` and an RFC 6750
`WWW-Authenticate` challenge, which is what tells the client where to log in.
Nothing behind the gate is reachable anonymously — `canAccess` decides what an
_authenticated_ caller may use, not whether authentication happened.

If you want part of the server to stay public, set `allowAnonymous: true` and
guard everything else with `canAccess`. Unauthenticated requests are then served
with `auth` set to `undefined`.

`canAccess` filters rejected tools out of `tools/list` entirely, so clients never
see the ones they may not call. A caller who may call none of them gets an empty
list rather than an error.

```typescript
import {
  getAuthSession,
  requireAll,
  requireAny,
  requireAuth,
  requireRole,
  requireScopes,
} from "@vitemcp/server";

// Any authenticated user
server.addTool({ canAccess: requireAuth, name: "protected-tool" /* … */ });

// Specific OAuth scopes
server.addTool({
  canAccess: requireScopes("read:user", "write:data"),
  name: "scoped-tool",
  // …
});

// Specific role
server.addTool({ canAccess: requireRole("admin"), name: "admin-tool" /* … */ });

// AND
server.addTool({
  canAccess: requireAll(requireAuth, requireScopes("admin")),
  name: "full-access-tool",
  // …
});

// OR
server.addTool({
  canAccess: requireAny(requireRole("admin"), requireRole("moderator")),
  name: "staff-tool",
  // …
});
```

For anything these don't cover, pass a function. It receives whatever your
`authenticate` hook returned for the request — an `AuthProvider` puts the
session there:

```typescript
server.addTool({
  canAccess: (auth) => {
    if (!auth) return false;
    return auth.role === "admin" || auth.permissions?.includes("special");
  },
  description: "Custom authorization logic",
  execute: async () => "Custom access granted!",
  name: "custom-auth-tool",
});
```

Inside `execute`, `getAuthSession` gives type-safe access to the session and
throws a clear error when the request was never authenticated:

```typescript
import { getAuthSession, GoogleSession } from "@vitemcp/server";

server.addTool({
  canAccess: requireAuth,
  execute: async (_args, { auth }) => {
    const { accessToken } = getAuthSession(auth);
    // Or, with provider-specific typing:
    // const { accessToken } = getAuthSession<GoogleSession>(auth);

    const response = await fetch("https://api.example.com/user", {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    return JSON.stringify(await response.json());
  },
  name: "get-profile",
});
```

You can read `auth.accessToken` directly instead, but then undefined is yours to
handle.

## Configuration

```typescript
interface OAuthProxyConfig {
  // Required
  baseUrl: string;
  upstreamAuthorizationEndpoint: string;
  upstreamClientId: string;
  upstreamClientSecret: string;
  upstreamTokenEndpoint: string;

  // Flow behaviour
  additionalUpstreamScopes?: string[]; // requested upstream, not advertised
  allowedRedirectUriPatterns?: string[];
  allowPlainPkce?: boolean; // default: false
  authorizationCodeTtl?: number; // seconds, default: 300
  clientIdMetadata?: ClientIdMetadataOptions; // enabled by default
  consentRequired?: boolean; // default: true
  consentSigningKey?: string; // auto-generated if absent
  extraAuthorizationParams?: Record<string, string>;
  forwardPkce?: boolean; // default: false
  redirectPath?: string; // default: "/oauth/callback"
  scopes?: string[]; // provider-specific defaults
  transactionTtl?: number; // seconds, default: 600
  upstreamIssuer?: string; // when issuer ≠ endpoint origin
  upstreamRequestTimeoutMs?: number; // milliseconds, default: 10000
  // default: "client_secret_basic"
  upstreamTokenEndpointAuthMethod?:
    | "client_secret_basic"
    | "client_secret_post";

  // Token swap (enabled by default)
  accessTokenTtl?: number; // seconds, when the upstream omits expires_in
  customClaimsPassthrough?: boolean | CustomClaimsPassthroughConfig; // default: true
  enableTokenSwap?: boolean; // default: true
  jwtSigningKey?: string; // auto-generated if absent
  refreshTokenTtl?: number; // seconds, when the upstream does not say; default: 2592000

  // Storage
  encryptionKey?: false | string; // auto-generated if absent
  tokenStorage?: TokenStorage; // default: MemoryTokenStorage
  tokenVerifier?: TokenVerifier; // verifies upstream access tokens
}
```

`upstreamTokenEndpointAuthMethod` is how the proxy itself authenticates to the
upstream's token endpoint: with HTTP Basic, or with `client_id` and
`client_secret` in the body. `upstreamRequestTimeoutMs` bounds each request to
that endpoint, for a code and for a refresh alike.

Every key that is "auto-generated if absent" regenerates on restart and differs
per process. That is fine for development and wrong for anything else — see
[Running multiple instances](#running-multiple-instances).

### Extra authorization parameters

Some providers require non-standard parameters on the authorization request.
Google, for example, only issues a `refresh_token` when the request includes
`access_type=offline`; without it access expires after an hour and can never be
renewed:

```typescript
const authProxy = new OAuthProxy({
  // …
  extraAuthorizationParams: {
    access_type: "offline", // Google: issue a refresh_token
    prompt: "consent", // Google: re-issue it on re-auth
  },
});
```

Core parameters managed by the proxy (`client_id`, `redirect_uri`,
`response_type`, `state`, `scope`, `code_challenge`, `code_challenge_method`)
cannot be overridden — entries with those keys are ignored. A scope the proxy
itself needs, whatever the client asks for, goes in `additionalUpstreamScopes`
instead: it is added to the scopes sent upstream, and not advertised to clients.

The providers take `extraAuthorizationParams` too. `GoogleProvider` already
sends `access_type=offline`; what you pass is merged over it.

### Redirect URI patterns

Controls which callback URIs clients may register:

```typescript
const authProxy = new OAuthProxy({
  // …
  allowedRedirectUriPatterns: [
    "https://*.example.com/*", // wildcard subdomain
    "http://localhost:*", // any localhost port
    "https://app.example.com/callback", // exact match
  ],
});
```

A pattern is matched one URI component at a time — scheme, host, port, then
everything from the path onwards — so a `*` never reaches past the component it
appears in. `https://*.example.com/*` admits `https://app.example.com/anything`
but not `https://evil.com/a.example.com/cb`, where the wildcard would otherwise
have covered `evil.com/a`.

Consequences worth knowing:

- **Omit the path and the pattern constrains the authority only.**
  `http://localhost:*` allows any port and any path; that is what lets an
  ephemeral loopback client pick its own callback. Write a path to pin one.
- **Hosts and schemes compare case-insensitively**, and a default port is
  normalized: `https://app.example.com/*` matches `https://app.example.com:443/cb`.
- **A redirect URI carrying userinfo is always rejected**, whatever the
  patterns say. `http://localhost:@evil.com/cb` navigates to `evil.com`, and no
  legitimate client sends credentials in a callback URL.
- Private-use schemes (`com.example.app:/*`) and bracketed IPv6 literals
  (`http://[::1]:*`) are supported.

### TTLs

```typescript
const authProxy = new OAuthProxy({
  // …
  accessTokenTtl: 900, // 15 minutes — shorter is safer
  authorizationCodeTtl: 300, // 5 minutes to redeem a code
  refreshTokenTtl: 604800, // 7 days
  transactionTtl: 600, // 10 minutes to finish the flow
});
```

All values are in seconds.

`accessTokenTtl` sizes a swapped access token only when the upstream's token
response carries no `expires_in`, as GitHub OAuth Apps' does not. A positive
`expires_in` takes precedence, so the proxy's token does not outlive the
upstream one it stands for. Without either, the token lasts an hour when the
upstream issued a refresh token, and a year when it did not, since a client
with nothing to refresh would otherwise have to sign in again every hour.

`refreshTokenTtl` is the same fallback for refresh tokens. How long the
upstream's lasts takes precedence — Keycloak sends it as `refresh_expires_in`,
GitHub as `refresh_token_expires_in` — so the proxy refreshes for as long as the
upstream does. Without either, a refresh token lasts 30 days. Keycloak's
`refresh_expires_in: 0`, for an offline token, which has no set lifetime, counts
as without.

A field of the upstream's token response sent as `null`, as Notion sends
`refresh_token` when it issues none, counts as left out.

### Consent

The consent screen is what stops a confused-deputy attack, so it is on by
default. Every MCP client reaches the provider through the proxy's one client,
so the provider cannot tell them apart: without the screen, a user already
signed in there would authorize any client that sent them to it. The screen
shows the requesting client, where approving sends the user, and the scopes
being granted. It escapes everything it prints and cannot be framed by another
page.

A request is approved, and finished, in the browser the screen was shown to. The
screen sets an `HttpOnly`, `SameSite=Lax` cookie there — `vitemcp-consent`, or
`__Host-vitemcp-consent` and `Secure` when `baseUrl` is `https://` — which lasts
as long as the request (`transactionTtl`). Approving or denying takes it, and so
does the provider's redirect back to `/oauth/callback`. A client cannot approve
for itself, a page cannot submit the form from a user's browser, and a user sent
straight to the provider with someone else's request is refused when they come
back. One browser keeps one cookie however many requests it has open. The proxy
stores only a digest of it with the request, so any instance sharing the storage
can check it.

```typescript
const authProxy = new GoogleProvider({
  baseUrl: "http://localhost:3000",
  clientId: process.env.GOOGLE_CLIENT_ID!,
  clientSecret: process.env.GOOGLE_CLIENT_SECRET!,
  consentRequired: false, // ⚠️ local development only
});
```

### Shutting down

Both the proxy and its default in-memory storage run a 60-second cleanup sweep.
The sweeps do not keep the Node event loop alive, so a process that has stopped
serving exits on its own — but they run on until `destroy()` is called. Call it
when you are done with the provider in a process that carries on, so its timers
and state do not pile up:

```typescript
const provider = new GoogleProvider({
  /* … */
});
const server = new ViteMCP({ auth: provider /* … */ });

// Order matters: stop() drains in-flight requests, and destroy() is terminal.
await server.stop();
provider.destroy();
```

Naming the provider like this is the clearest form. When the server is built
somewhere you cannot reach — a factory returning a bare `ViteMCP`, say — read it
back off the server instead:

```typescript
await server.stop();
server.authProvider?.destroy();
```

It is `undefined` when OAuth was configured through the `oauth` option rather
than `auth`; there, hold your own `OAuthProxy` reference and destroy that.

`destroy()` does not leave a provider you can restart. Any later use throws,
deliberately: rebuilding the proxy would start fresh timers, and `start()`
mounted the OAuth routes against the _original_ proxy reference, so the token
endpoint would answer from one instance while `authenticate()` verified against
another — with independently generated signing keys, no token issued by one
verifies against the other. To restart, build a new provider.

Driving the proxy directly, call `authProxy.destroy()` instead. A storage
backend you constructed yourself is left running — its lifetime is yours, so
destroy it separately. `ViteMCP.stop()` deliberately does none of this, so a
`stop()` → `start()` cycle keeps working: tearing the proxy down would clear the
client registrations the next `start()` needs.

## Token handling

### Token swap (default)

By default the proxy does not hand upstream tokens to clients. It stores them
server-side and issues its own short-lived JWT instead:

1. Client exchanges its authorization code.
2. Proxy exchanges upstream and receives the provider's tokens.
3. Proxy stores those tokens, encrypted.
4. Proxy returns a JWT (1 hour by default) to the client.
5. Proxy maps the JWT's `jti` back to the stored tokens on later requests.

The provider's credentials never leave your server, client tokens expire
quickly, refresh rotation is supported, and validation needs no storage lookup.

```typescript
import { DiskStore, JWTIssuer, OAuthProxy } from "@vitemcp/server/auth";

const authProxy = new OAuthProxy({
  // …
  jwtSigningKey: await JWTIssuer.deriveKey(process.env.JWT_SECRET!, 100000),
  tokenStorage: new DiskStore({ directory: "/var/lib/vitemcp/oauth" }),
});
```

To use the upstream tokens from a tool, exchange the client's JWT for them:

```typescript
server.addTool({
  description: "Call upstream API with the user's token",
  execute: async (args, { auth }) => {
    const upstreamTokens = await authProxy.loadUpstreamTokens(auth.token);
    if (!upstreamTokens) throw new Error("No valid token");

    const response = await fetch("https://api.provider.com/user", {
      headers: { Authorization: `Bearer ${upstreamTokens.accessToken}` },
    });
    return JSON.stringify(await response.json());
  },
  name: "call-api",
});
```

Mappings are cleaned up on a TTL: access-token mappings expire with the upstream
token, refresh-token mappings after 30 days by default.

### Passthrough mode

Setting `enableTokenSwap: false` returns the upstream provider's tokens to the
client verbatim and leaves lifecycle management to it. Simpler, and occasionally
useful when debugging, but the client then holds provider credentials:

```typescript
const authProxy = new OAuthProxy({
  // …
  enableTokenSwap: false,
});

const response = await authProxy.exchangeAuthorizationCode(request);
// response.access_token is the upstream provider's access token
```

The proxy still records which client each upstream refresh token went to, keyed
by its hash, and forwards a refresh only for that client. The upstream sees
every refresh as coming from the proxy's own client, so without that record
anyone holding a leaked upstream refresh token could redeem it with the proxy's
credentials. Refresh tokens handed out before this was recorded are refused.

### JWT issuer

`JWTIssuer` backs token swap and can be used on its own. It signs with
HMAC-SHA256 (HS256):

```typescript
import { JWTIssuer } from "@vitemcp/server/auth";

const issuer = new JWTIssuer({
  accessTokenTtl: 3600,
  audience: "https://your-server.com",
  issuer: "https://your-server.com",
  refreshTokenTtl: 2592000,
  signingKey: await JWTIssuer.deriveKey(process.env.JWT_SECRET!, 100000),
});

const accessToken = issuer.issueAccessToken("client-123", ["read", "write"]);
const result = await issuer.verify(accessToken);
if (result.valid) console.log(result.claims);
```

Issued tokens carry `iss`, `aud`, `client_id`, `scope`, `exp`, `iat`, `jti`, and
`token_use` — `"access"` or `"refresh"`. The proxy accepts only access tokens as
bearer credentials and only refresh tokens at `/oauth/token`; tokens issued
before `token_use` existed are refused as both, so their holders sign in once
more. `JWTIssuer.deriveKey(secret, iterations)` runs PBKDF2 — always derive
production keys from a secret rather than passing a raw string.

### Custom claims passthrough

Enabled by default. Claims from the upstream access token and ID token are
copied into the proxy-issued JWT, which is what makes RBAC possible downstream:

```typescript
const authProxy = new OAuthProxy({
  // …
  customClaimsPassthrough: {
    allowComplexClaims: false, // primitives only (default)
    allowedClaims: ["role", "roles", "permissions", "email", "groups"],
    blockedClaims: ["internal_id"],
    claimPrefix: false, // e.g. "upstream_" to namespace them
    fromAccessToken: true,
    fromIdToken: true,
    maxClaimValueSize: 2000, // characters
  },
});
```

`customClaimsPassthrough: true` uses the defaults; `false` disables it.

Access-token claims take precedence; non-overlapping ID-token claims are merged
in. Standard JWT claims (`aud`, `iss`, `exp`, `iat`, `nbf`, `jti`, `client_id`)
are never copied. Only JWT-format tokens are inspected — opaque tokens are
skipped silently, as is a JWT whose payload is not a JSON object.

A provider's session carries them as `claims`, left unset when there are none.
Driving the proxy directly, `authProxy.loadAccessToken(token)` returns them
beside the upstream tokens.

Using them for authorization:

```typescript
server.addTool({
  canAccess: (auth) => {
    const claims = auth?.claims ?? {};
    return claims.role === "admin" || claims.roles?.includes("admin");
  },
  description: "Access admin dashboard",
  execute: async () => "Admin dashboard data…",
  name: "admin-dashboard",
});
```

## Storage

All proxy state — client registrations, in-flight transactions, authorization
codes, token mappings — lives in the configured `TokenStorage`.

| Backend              | Persistence      | Scope             | Use for                                   |
| -------------------- | ---------------- | ----------------- | ----------------------------------------- |
| `MemoryTokenStorage` | none             | one process       | development (default)                     |
| `DiskStore`          | survives restart | one host          | single-host production                    |
| Custom               | yours            | wherever you want | more than one host (Redis, SQL, DynamoDB) |

```typescript
import { DiskStore } from "@vitemcp/server/auth";

const authProxy = new OAuthProxy({
  // …
  tokenStorage: new DiskStore({
    cleanupIntervalMs: 60000, // default: 60s; lower it under load
    directory: "/var/lib/vitemcp/oauth",
    fileExtension: ".json",
  }),
});
```

`DiskStore` cleans up expired entries on its own interval, names each entry
after a SHA-256 digest of its key, writes entries with an atomic `rename()`, and
claims one for `take()` by creating a directory beside it, which only one caller
can do — so several processes sharing one directory are safe, on Windows too.
The digest keeps a key from escaping the directory, sharing a file with another
key, or showing in a directory listing. It is host-local, not a
network-distributed store.

It creates the directory `0700` and each entry `0600`, keeping codes and tokens
off-limits to other users on the host. The directory's mode is applied when it
is created and an entry's when it is written, so a directory carried over from
an older release keeps whatever it has until then — run `chmod -R go-rwx` on it
once when upgrading.

Entries an older release wrote, named after their keys, are still read, and each
is replaced by a digest-named file the next time its key is saved. Don't run an
older release against the same directory alongside a newer one: it cannot see
the new names.

### Encryption

**Storage is encrypted by default.** The proxy wraps whatever `tokenStorage` you
give it in `EncryptedTokenStorage` (AES-256-GCM, scrypt-derived key,
authentication tag verified on read) unless it already is one. You do not need
to wrap it yourself — and if you do anyway, keep a reference to the backend you
wrapped: `EncryptedTokenStorage` does not forward `destroy()`, because a wrapper
handed a backend cannot know whether it is the last user of it.

```typescript
const authProxy = new OAuthProxy({
  // …
  encryptionKey: await JWTIssuer.deriveKey(
    process.env.ENCRYPTION_SECRET! + ":storage",
    100000,
  ),
  tokenStorage: new DiskStore({ directory: "/var/lib/vitemcp/oauth" }),
});
```

Supply `encryptionKey` in production. Left absent it is generated per process,
so a restart makes existing stored state unreadable. `encryptionKey: false`
disables encryption — development and testing only.

### Custom backends

Implement `TokenStorage`:

```typescript
import { TokenStorage } from "@vitemcp/server/auth";

class RedisTokenStorage implements TokenStorage {
  constructor(private redis: RedisClient) {}

  async save(key: string, value: unknown, ttl?: number): Promise<void> {
    const serialized = JSON.stringify(value);
    // No `ttl`, or an infinite one, means no expiry, and one of 0 or less
    // means already expired.
    if (ttl === undefined || ttl === Infinity)
      await this.redis.set(key, serialized);
    else if (ttl > 0) await this.redis.setex(key, ttl, serialized);
    else await this.redis.del(key);
  }

  async get(key: string): Promise<null | unknown> {
    const value = await this.redis.get(key);
    return value ? JSON.parse(value) : null;
  }

  async delete(key: string): Promise<void> {
    await this.redis.del(key);
  }

  async cleanup(): Promise<void> {
    // Redis expires keys itself.
  }

  async take(key: string): Promise<null | unknown> {
    const value = await this.redis.getdel(key);
    return value ? JSON.parse(value) : null;
  }
}
```

Three requirements:

- **Honour `ttl`.** Transactions and authorization codes are written with a TTL
  derived from their expiry. A backend that ignores it never reclaims them.
  Expired entries are still rejected on read, so this is a storage leak rather
  than a security hole — but an unbounded one.

- **Implement `take`.** It must atomically return a value and delete it, so at
  most one caller ever observes it. Authorization codes, transactions and
  refresh-token mappings are single-use (RFC 6749 §4.1.2, §10.4) and the proxy
  consumes them through `take`. This matters even in a single process, because
  the check and the delete straddle an `await`. Without it the proxy falls back
  to a non-atomic get-then-delete, where two concurrent requests can both redeem
  the same authorization code, or both redeem the same refresh token and walk
  away with two independent token chains — which defeats rotation as a
  stolen-token tripwire.

  | Backend  | Primitive                                      |
  | -------- | ---------------------------------------------- |
  | Redis    | `GETDEL key`                                   |
  | DynamoDB | `DeleteItem` with `ReturnValues: "ALL_OLD"`    |
  | SQL      | `DELETE FROM … WHERE key = $1 RETURNING value` |

  `MemoryTokenStorage` and `DiskStore` both implement it.

- **Reject when the storage cannot be read.** `get` and `take` return `null` for
  a key that is absent or expired, and the proxy then tells the client that its
  code or token is no longer valid — on `invalid_grant`, a client discards its
  refresh token. A store that is down, or an entry that exists but cannot be
  read, should reject instead: the proxy answers `server_error`, and the token
  still works when the client tries again. `DiskStore` does this, and its `take`
  keeps the entry.

A token request whose client authentication fails — unknown `client_id`, wrong
or missing secret — is refused before the code is touched, so it cannot spend
one. Past that point codes are consumed at the start of the exchange, so a
request that then fails validation — a code issued to another client, a
`redirect_uri` other than the one it was authorized for, a bad `code_verifier` —
spends the code. The client must restart at
`/oauth/authorize`. That is deliberate: a code presented by the wrong client, or
without its matching verifier, has most likely leaked, so it should not stay
redeemable.

## Running multiple instances

Several instances behind a load balancer can serve different legs of the same
OAuth flow, provided three things line up.

**1. Share the storage.** Every instance must point at the same backend, and it
must implement `take`. `MemoryTokenStorage` is per-process, so it only ever
works for a single instance.

**2. Share the key material.** `consentSigningKey`, `encryptionKey`, and
`jwtSigningKey` are each generated per instance when absent. Two instances then
write state the other cannot read, and the failures are indirect: decryption
returns `null`, so a valid request surfaces as `invalid_client` or "Invalid or
expired state" rather than as a key error. Set all three explicitly, from one
secret source:

```typescript
const authProxy = new OAuthProxy({
  // …
  consentSigningKey: process.env.OAUTH_CONSENT_SIGNING_KEY,
  encryptionKey: process.env.OAUTH_ENCRYPTION_KEY,
  jwtSigningKey: process.env.OAUTH_JWT_SIGNING_KEY,
  tokenStorage: new RedisTokenStorage(redisClient),
});
```

**3. Keep clocks in sync.** JWT expiry and transaction TTLs are absolute times.

## JWKS verification

Set `tokenVerifier` to verify each access token the upstream issues, on code
exchange and on refresh. A token that fails is refused — `access_denied` on the
callback, `invalid_grant` on refresh — and the client gets no tokens. It does
not replace the HS256 issuer: the proxy still signs the tokens it hands out.

`JWKSVerifier` checks RS256/ES256 tokens against the provider's published keys,
so it needs a provider whose access tokens are JWTs. GitHub's and Google's are
opaque: with it set, every sign-in through them is refused. It requires the
optional `jose` peer dependency:

```bash
npm install jose
```

```typescript
import { JWKSVerifier, OAuthProxy } from "@vitemcp/server/auth";

const authProxy = new OAuthProxy({
  // …
  tokenVerifier: new JWKSVerifier({
    audience: process.env.CLIENT_ID!, // checked only when set
    cacheDuration: 3600000, // cache keys 1 hour (default)
    cooldownDuration: 30000, // min 30s between refetches (default)
    issuer: "https://provider.com", // checked only when set
    jwksUri: "https://provider.com/.well-known/jwks.json",
  }),
});
```

It can also be used standalone:

```typescript
const result = await verifier.verify(token);
if (result.valid) console.log(result.claims);
else console.log(result.error);
```

`result.claims.scope` is an array of scopes, read from the token's `scope` claim
or, when it has none, from `scp`, the name Microsoft Entra ID and Okta give it.

Keys are cached and the cooldown prevents hammering the JWKS endpoint during key
rotation. `jose` is loaded lazily, so it costs nothing if you never instantiate
a verifier.

Reach for JWKS when multiple services verify the same tokens, when you need
asymmetric keys, or when your provider publishes a JWKS. Stay on the default
HS256 issuer for a single server with no external verifiers — it is faster and
needs no extra dependency.

## Client registration

Dynamic Client Registration works, but is **deprecated** as of protocol revision
2026-07-28. Prefer
[Client ID Metadata Documents](../README.md#client-id-metadata-documents), where
the client identifies itself with an HTTPS URL serving its own metadata and no
registration step is needed.

A CIMD client is a public client: it holds no secret, and its identity is a URL
anyone can name. PKCE is then all that binds an authorization code to whoever
asked for it, so the proxy requires `code_challenge` with
`code_challenge_method=S256` from these clients and refuses the authorization
request otherwise — whatever `allowPlainPkce` is set to.

A DCR client chooses with `token_endpoint_auth_method`:

| Method                          | Secret issued | At `/oauth/token`                                                    |
| ------------------------------- | ------------- | -------------------------------------------------------------------- |
| `client_secret_basic` (default) | yes           | Must authenticate with it, via HTTP Basic or the body — either works |
| `client_secret_post`            | yes           | Same                                                                 |
| `none`                          | no            | Sends `client_id` only; S256 PKCE required, as for CIMD clients      |

Any other method is refused at registration with `invalid_client_metadata`. A
failed client authentication is a `401` with `WWW-Authenticate: Basic`, and
sending credentials in both the header and the body is refused.

Codes and refresh tokens are bound to the client they were issued to. Anyone
can register a client, so a valid secret alone proves nothing about whose
token is being presented: another client presenting it gets `invalid_grant`.

Registrations made before the auth method was recorded were issued a secret
whatever they asked for. The proxy checks that secret when one is sent; a
client that leaves it out is treated as public, may only redeem a code bound
by S256 PKCE, and cannot refresh a token it obtained by authenticating.

If you keep CIMD enabled, set `clientIdMetadata.allowedDomains` — otherwise the
server will fetch client-supplied URLs. The providers take `clientIdMetadata`
too:

```typescript
new GitHubProvider({
  // …
  clientIdMetadata: { allowedDomains: ["app.example.com"] },
});
```

## Security

### Production checklist

- [ ] HTTPS on all endpoints (`baseUrl` starts with `https://`)
- [ ] Consent screen enabled (`consentRequired: true`)
- [ ] Persistent storage (`DiskStore` or your own `TokenStorage`)
- [ ] `TokenStorage.take()` implemented — single-use enforcement depends on it
- [ ] `encryptionKey` supplied rather than auto-generated
- [ ] `jwtSigningKey` and `consentSigningKey` supplied, derived from secrets,
      minimum 32 bytes
- [ ] `allowedRedirectUriPatterns` configured
- [ ] `httpStream.allowedOrigins` set if bound to a routable interface
- [ ] `clientIdMetadata.allowedDomains` set, or CIMD disabled
- [ ] `upstreamIssuer` set if the provider's issuer differs from its
      authorization endpoint's origin
- [ ] Rate limiting in front of `/oauth/*`
- [ ] Storage cleanup monitored, key-rotation procedure written down

### Key management

Derive every key from a secret, and use a different key per purpose so that
compromising one does not compromise the others:

```typescript
const consentSigningKey = await JWTIssuer.deriveKey(
  process.env.SECRET! + ":consent",
  100000,
);
const encryptionKey = await JWTIssuer.deriveKey(
  process.env.SECRET! + ":storage",
  100000,
);
const jwtSigningKey = await JWTIssuer.deriveKey(
  process.env.SECRET! + ":jwt",
  100000,
);
```

Generate the underlying secret with real entropy:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Keep secrets in the environment, never in source.

### What the proxy defends against

| Attack              | Mitigation                                          |
| ------------------- | --------------------------------------------------- |
| Confused deputy     | Consent screen, bound to the browser it appeared in |
| Code interception   | Two-tier PKCE, S256 only                            |
| Token theft         | Short-lived JWTs, encryption at rest                |
| Stolen code/token   | Client authentication; grants bound to their client |
| XSS                 | HTML escaping in the consent screen                 |
| CSRF                | State parameter validation                          |
| Replay              | Single-use authorization codes                      |
| Directory traversal | Digest-named entries in `DiskStore`                 |
| Mix-up              | RFC 9207 `iss` validation on callback               |

To report a vulnerability, see [SECURITY.md](../SECURITY.md).

## Limitations

- Server-side proxy only; there is no client-side OAuth handler.
- Proxy-issued JWTs are HS256 only. Use `JWKSVerifier` to _verify_ RS256/ES256
  tokens, but the proxy does not _issue_ them.
- No built-in token revocation endpoint.
- No general-purpose distributed locking; single-use enforcement for
  authorization codes and transactions relies on `TokenStorage.take`.
- Pre-configured providers cover Google, GitHub and Azure. Everything else goes
  through `OAuthProvider` or `OAuthProxy`, and some providers have quirks that
  need `extraAuthorizationParams` or `upstreamIssuer`.

## Troubleshooting

**"Invalid redirect URI"** — the URI registered with your provider must be
exactly `{baseUrl}/oauth/callback` (`{baseUrl}{redirectPath}` if you set
`redirectPath`), e.g. `https://your-server.com/oauth/callback`. Check for a
trailing slash.

**"Invalid state"** — the transaction expired (10 minutes by default), the
server restarted without persistent storage, key material differs between
instances, or clocks are skewed.

**"Invalid PKCE verifier"** — the client's `code_verifier` does not match the
`code_challenge` it sent, or is not a verifier RFC 7636 allows: 43 to 128
characters drawn from `A-Z`, `a-z`, `0-9`, `-`, `.`, `_` and `~`. Confirm the
client stores the verifier across the redirect and sends the same one it derived
the challenge from.

**"Unsupported code_challenge_method"** — the client asked for `plain` or an
unrecognised method. Have it use `S256`; if it truly cannot, set
`allowPlainPkce: true` and read the warning above first.

**"code_challenge is required for Client ID Metadata Document clients"** — a
client that identifies itself with a metadata URL started a flow without PKCE,
or with `plain`. It is a public client, so it must send `S256`; `allowPlainPkce`
does not apply to it.

**"Authorization response issuer does not match"** — the provider returned an
`iss` that is not the one this transaction started against (RFC 9207). If the
provider's issuer legitimately differs from its endpoint origin, set
`upstreamIssuer`.

**Consent screen never appears** — `consentRequired` is `false`.

**"Consent must be given in the browser that requested it"** or **"This
authorization request was not approved in this browser"** — the first means the
consent form was submitted without the consent cookie, the second that the
provider's redirect reached `/oauth/callback` without it. Finish the flow in the
browser that showed the consent screen, and allow cookies for the server's
origin. With an `https://` `baseUrl` the cookie is `Secure`, which a browser
drops over plain HTTP, so `baseUrl` has to use the scheme the server is reached
by. If you serve the proxy's handlers yourself, return the headers of
`authorize()`'s response, and pass the browser's `Cookie` header in the requests
you give `authorize()` (as its second argument), `handleConsent()` and
`handleCallback()`.

**"Upstream token refresh failed (invalid_client: …)"** — the provider refused
the proxy's own `upstreamClientId` and `upstreamClientSecret` on a refresh,
typically because the secret expired or was rotated; `unauthorized_client` reads
the same way. The client is sent `server_error`, not the provider's code, which
it would take as its own registration refused, and drop that registration with
its tokens. Once the proxy has a secret the provider takes, the same refresh
token works again.

**`server_error` on a refresh while the provider is down** — the provider could
not be reached, answered with a page that is not JSON, or failed the refresh
with a 5xx or a 429 and named no error code. That says nothing of the refresh
token or of the client's request, so the client is sent neither `invalid_grant`,
on which it would drop the token, nor `invalid_request`, and the same refresh
token works once the provider is back.

**Sessions vanish on restart** — you are on the default `MemoryTokenStorage`.
Switch to `DiskStore` or a shared backend.

**Tokens expire immediately** — TTLs are in seconds, not milliseconds.

**No `refresh_token` from Google** — Google sends one only at a user's first
consent. Add `extraAuthorizationParams: { prompt: "consent" }` to get one every
time. A hand-built `OAuthProxy` needs `access_type: "offline"` as well, which
`GoogleProvider` sends already.

**`Cannot find module '@vitemcp/server/auth'`** — both
`import { OAuthProxy } from "@vitemcp/server/auth"` and
`from "@vitemcp/server"` are valid; check the package is installed and your
resolver understands the `exports` map (`"moduleResolution": "bundler"` or
`"node16"`).

## Testing

```bash
npm test                              # everything
npm test -- src/auth/                 # OAuth only
```

To exercise a flow by hand, register a client, open the authorization URL in a
browser, complete consent and provider login, then redeem the code:

```bash
curl -X POST http://localhost:3000/oauth/register \
  -H "Content-Type: application/json" \
  -d '{"client_name":"Test Client","redirect_uris":["http://localhost:8080/callback"]}'
```

```
http://localhost:3000/oauth/authorize?client_id=<client_id>&response_type=code&redirect_uri=http://localhost:8080/callback&code_challenge=<challenge>&code_challenge_method=S256
```

```bash
curl -X POST http://localhost:3000/oauth/token \
  -u "<client_id>:<client_secret>" \
  -H "Content-Type: application/x-www-form-urlencoded" \
  -d "grant_type=authorization_code&code=<code>&redirect_uri=http://localhost:8080/callback&code_verifier=<verifier>"
```

## Examples

- [oauth-integrated-server.ts](../src/examples/oauth-integrated-server.ts) —
  Google OAuth wired into a ViteMCP server
- [oauth-proxy-server.ts](../src/examples/oauth-proxy-server.ts) — standalone
  proxy
- [oauth-proxy-github.ts](../src/examples/oauth-proxy-github.ts) — GitHub
  provider
- [oauth-proxy-custom.ts](../src/examples/oauth-proxy-custom.ts) — custom
  provider with persistent storage and derived keys
- [oauth-jwks-example.ts](../src/examples/oauth-jwks-example.ts) — JWKS
  verification

## References

- [RFC 6749](https://tools.ietf.org/html/rfc6749) — OAuth 2.0
- [RFC 7591](https://tools.ietf.org/html/rfc7591) — Dynamic Client Registration
- [RFC 7636](https://tools.ietf.org/html/rfc7636) — PKCE
- [RFC 8414](https://tools.ietf.org/html/rfc8414) — Authorization Server Metadata
- [RFC 9207](https://datatracker.ietf.org/doc/html/rfc9207) — Issuer Identification
- [RFC 9728](https://datatracker.ietf.org/doc/html/rfc9728) — Protected Resource Metadata
- [OAuth 2.1](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-v2-1-13)
