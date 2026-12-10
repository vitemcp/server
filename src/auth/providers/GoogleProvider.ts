/**
 * Google OAuth Provider
 * Pre-configured OAuth provider for Google Identity Platform
 */

import { OAuthProxy } from "../OAuthProxy.js";
import {
  AuthProvider,
  type AuthProviderConfig,
  type OAuthSession,
} from "./AuthProvider.js";

/**
 * Google-specific session with additional user info
 */
export interface GoogleSession extends OAuthSession {
  email?: string;
}

/**
 * Google OAuth 2.0 Provider
 * Callback URL: {baseUrl}/oauth/callback
 */
export class GoogleProvider extends AuthProvider<GoogleSession> {
  constructor(config: AuthProviderConfig) {
    super(config);
  }

  protected createProxy(): OAuthProxy {
    return new OAuthProxy({
      // No fallback default: framework users must explicitly list the URIs
      // they trust. A previous default of ["http://localhost:*", "https://*"]
      // enabled CWE-601 open-redirect / code-theft via /oauth/authorize.
      allowedRedirectUriPatterns: this.config.allowedRedirectUriPatterns,
      allowPlainPkce: this.config.allowPlainPkce,
      baseUrl: this.config.baseUrl,
      clientIdMetadata: this.config.clientIdMetadata,
      consentRequired: this.config.consentRequired ?? true,
      encryptionKey: this.config.encryptionKey,
      // Google issues a refresh token only when asked for offline access.
      // Without one the session ends with the upstream access token, an hour
      // in, and cannot be renewed.
      extraAuthorizationParams: {
        access_type: "offline",
        ...this.config.extraAuthorizationParams,
      },
      jwtSigningKey: this.config.jwtSigningKey,
      scopes: this.config.scopes ?? this.getDefaultScopes(),
      tokenStorage: this.config.tokenStorage,
      upstreamAuthorizationEndpoint: this.getAuthorizationEndpoint(),
      upstreamClientId: this.config.clientId,
      upstreamClientSecret: this.config.clientSecret,
      upstreamTokenEndpoint: this.getTokenEndpoint(),
    });
  }

  protected getAuthorizationEndpoint(): string {
    return "https://accounts.google.com/o/oauth2/v2/auth";
  }

  protected getDefaultScopes(): string[] {
    return ["openid", "profile", "email"];
  }

  protected getTokenEndpoint(): string {
    return "https://oauth2.googleapis.com/token";
  }
}
