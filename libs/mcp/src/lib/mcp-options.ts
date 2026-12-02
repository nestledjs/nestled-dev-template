import type { McpServer } from '@modelcontextprotocol/server'
import type { FactoryProvider, ModuleMetadata } from '@nestjs/common'
import type { Request } from 'express'
import type { McpAuthContext, McpCallerResolution } from './mcp-auth'
import type { McpOAuthRecordStore } from './mcp-oauth-store'
import type { McpClientRegistration, McpDefaultRegistrationValidator } from './mcp-registration'

/** Injection token for the resolved {@link McpModuleOptions}. */
export const MCP_MODULE_OPTIONS = Symbol('MCP_MODULE_OPTIONS')

/** The server identity reported by `initialize` and `server/discover`. */
export interface McpServerInfo {
  name: string
  version: string
}

/**
 * Adds tools (or prompts, or resources) to the server built for one request. The app creates its
 * registrars in its options factory, so they can close over the app's services; `register` runs
 * once per request, for that request's caller, and must not keep the server.
 */
export interface McpToolRegistrar<TAuth extends McpAuthContext = McpAuthContext> {
  register(server: McpServer, auth: TAuth): void
}

/**
 * The claims of a verified session token, as the app's session cookie carries them. Only these
 * fields are read; an app's own claims type may carry more.
 */
export interface McpSessionClaims {
  userId: string
  /**
   * The session the token belongs to. Required to authorize a client: a token without one is
   * treated as no session (the user is sent to sign in), because only a session can be revoked.
   */
  sessionId?: string
  /** The user's auth generation when the token was issued. Missing or malformed reads as 0. */
  authGeneration?: number
  /** A token for an admin acting as another user. Such a session never authorizes a client. */
  isEmulating?: boolean
}

/** A Dynamic Client Registration, as the store keeps it. */
export interface McpOAuthClientRecord {
  id: string
  clientName: string
  redirectUris: string[]
}

/**
 * Where Dynamic Client Registrations are kept. Registrations must be shared by every API instance
 * and survive a restart, so this is normally a database table with a nullable `lastUsedAt` and a
 * `createdAt`.
 */
export interface McpOAuthClientStore {
  /** Store a new registration and return it as stored. */
  create(record: McpOAuthClientRecord): Promise<McpOAuthClientRecord>
  /** The registration with this id, or null. */
  find(id: string): Promise<McpOAuthClientRecord | null>
  /** Record that the registration was used (its `lastUsedAt`). Unknown ids are ignored. */
  touch(id: string, usedAt: Date): Promise<void>
  /**
   * Delete registrations that were never used and were created before `neverUsedCreatedBefore`,
   * and those last used before `lastUsedBefore`. Returns how many were deleted.
   */
  prune(criteria: { neverUsedCreatedBefore: Date; lastUsedBefore: Date }): Promise<number>
}

/** An authorization code waiting to be exchanged at /token, as its store keeps it. */
export interface McpStoredAuthCode {
  userId: string
  /** The user's auth generation from the session that authorized the code. */
  authGeneration: number
  organizationId: string | null
  clientId: string
  redirectUri: string
  codeChallenge: string
  codeChallengeMethod: string
  scope: string
  /**
   * The canonical MCP resource URI the token will be bound to (RFC 8707). A row stored without one
   * (before resource binding existed, or in a table that allows null) is still redeemed: the token
   * is bound to this endpoint's resource for the request, never issued unbound.
   */
  resource: string
  expiresAt: Date
}

/**
 * An /authorize request waiting for the signed-in user to decide on the consent page, as its store
 * keeps it. The request id names the record (hashed, as its key) and is not stored.
 */
export interface McpStoredPendingAuthorization {
  /** Second secret, only handed to the session the record is bound to, and required to decide. */
  csrfToken: string
  userId: string
  /** The session that made the request. */
  sessionId: string | null
  authGeneration: number
  clientId: string
  clientName: string
  redirectUri: string
  state: string | null
  codeChallenge: string
  scope: string
  /** An organization the client asked for with `org=`, already checked for membership. */
  requestedOrganizationId: string | null
  /**
   * The issuer the client saw when it started (RFC 9207 `iss`). Recorded here because the decision
   * arrives from the web app's server, possibly through another host name.
   */
  issuer: string
  /**
   * The canonical MCP resource URI the token will be bound to (RFC 8707). For a row stored without
   * `issuer` or `resource`, each falls back to the other (they are the same URI); a row with
   * neither is answered as expired.
   */
  resource: string
  expiresAt: Date
}

/** Where authorization codes are kept between the consent decision and /token. */
export type McpOAuthCodeStore = McpOAuthRecordStore<McpStoredAuthCode>

/** Where /authorize requests are kept until the consent page decides them. */
export type McpOAuthPendingStore = McpOAuthRecordStore<McpStoredPendingAuthorization>

/** An organization a user can grant a client access to, as the consent page lists it. */
export interface McpConsentOrganization {
  id: string
  name: string
}

/**
 * Everything the OAuth authorization server needs from the app: who is signed in, what they may
 * grant, how a token is minted, and where registrations are stored.
 */
export interface McpOAuthHost<TClaims extends McpSessionClaims = McpSessionClaims> {
  /**
   * The session tokens the request carries (normally every value of the session cookie), in the
   * order they should be tried: newest first. Unverified; each is passed to
   * {@link verifySessionToken}, and the first that verifies and is current wins.
   */
  sessionTokens(req: Request): string[] | Promise<string[]>
  /** The token's claims when its signature and expiry verify; null (or a throw) when not. */
  verifySessionToken(token: string): TClaims | null | Promise<TClaims | null>
  /** Whether verified claims still hold: not revoked, not superseded, the account active. */
  isSessionCurrent(claims: TClaims): Promise<boolean>
  /** Whether the account exists and is not deactivated. Checked before a token is issued. */
  isUserActive(userId: string): Promise<boolean>
  /** The organizations the user can grant a client access to, oldest membership first. */
  listUserOrganizations(userId: string): Promise<McpConsentOrganization[]>
  /** Who is signed in, for the consent page. */
  getAccountSummary(userId: string): Promise<{ name: string | null; email: string | null }>
  /**
   * Whether the user belongs to the organization: an `org=` on /authorize, and again at /token
   * for the organization the code was approved for.
   */
  validateOrgMembership(userId: string, organizationId: string): Promise<boolean>
  /**
   * Mint the bearer credential the token endpoint returns. It must be accepted at the MCP endpoint
   * (and, being bound to `resource`, should be refused everywhere else).
   */
  createAccessToken(params: McpAccessTokenParams): Promise<string | McpIssuedAccessToken>
  /** Where Dynamic Client Registrations are stored. */
  clients: McpOAuthClientStore
  /**
   * Where authorization codes are kept until /token redeems them. Must be shared by every API
   * instance: the consent decision and the token exchange can reach different ones. Default: a
   * process-local {@link InMemoryMcpOAuthRecordStore}, correct for a single instance only.
   */
  codes?: McpOAuthCodeStore
  /**
   * Where /authorize requests are kept until the consent page decides them. Shared like
   * {@link codes}, with the same in-memory default.
   */
  pending?: McpOAuthPendingStore
  /**
   * The API origin, without a path or trailing `/api` (default `http://localhost:3000`). Used for
   * the MCP base URL only when no request is at hand.
   */
  apiUrl(): string | undefined
  /** The web app's origin, which serves `/login` and `/mcp-connect` (default `http://localhost:4200`). */
  siteUrl(): string | undefined
}

/** What {@link McpOAuthHost.createAccessToken} is asked to mint. */
export interface McpAccessTokenParams {
  userId: string
  organizationId: string | null
  authGeneration: number
  /** The canonical MCP resource URI (RFC 8707) the credential must be bound to. */
  resource: string
  /**
   * When the credential must stop working ({@link McpModuleOptions.accessTokenTtlDays} from
   * now). The token response's `expires_in` reports it, so honour it.
   */
  expiresAt: Date
  /**
   * The client the code was issued to, so the host can label (or key) the credential by it.
   * Added in 0.3.0; a host written for 0.2.0 ignores it.
   */
  client: McpTokenClient
  /** The scope the code was approved for (the token response's `scope`). Added in 0.3.0. */
  scope: string
}

/** The OAuth client a token is minted for. */
export interface McpTokenClient {
  /**
   * The `client_id`: a Dynamic Client Registration's id, or the HTTPS URL of a Client ID Metadata
   * Document. The stable identifier; prefer it for keying.
   */
  clientId: string
  /**
   * The client's self-asserted name, sanitised as the consent page showed it. Read again at
   * `/token`: a registration's stored name, or a metadata document's `client_name` (from the
   * resolver's cache, else fetched). When neither can be had (the registration was pruned, the
   * document's host is down), the `client_id` itself. Never verified: a label, not an identity.
   */
  clientName: string
  /** `registered` for a Dynamic Client Registration, `metadata-document` for a CIMD URL. */
  kind: 'registered' | 'metadata-document'
}

/** A credential the host minted, with the expiry it actually set when that differs. */
export interface McpIssuedAccessToken {
  token: string
  expiresAt?: Date | null
}

/** The options the MCP module runs with. */
export interface McpModuleOptions<TAuth extends McpAuthContext = McpAuthContext> {
  /** Reported by `initialize` and `server/discover`. */
  serverInfo: McpServerInfo
  /** The `realm` of the endpoint's `401` challenge. Default `MCP`. */
  realm?: string
  /** Registered, in order, on the server built for each request. */
  tools: McpToolRegistrar<TAuth>[]
  /**
   * Who a request is served for; null for nobody (a `401` challenge); or a denial,
   * `{ denied: 'forbidden', reason? }`, for a valid credential whose owner may not use MCP (a `403`
   * with `error="insufficient_scope"`). The default, {@link resolveMcpCaller}, reads `req.user` and
   * `req.apiTokenOrganizationId` as the app's bearer-token middleware leaves them, and never denies.
   */
  resolveCaller?: (req: Request) => McpCallerResolution<TAuth> | Promise<McpCallerResolution<TAuth>>
  /** The app side of the OAuth authorization server. */
  oauth: McpOAuthHost
  /**
   * Not set in these options: an app that runs its own authorization server passes
   * {@link McpExternalModuleOptions} instead.
   */
  externalAuthorizationServer?: undefined
  /** Optional fields of the RFC 9728 protected-resource metadata. */
  protectedResourceMetadata?: McpProtectedResourceMetadataOptions
  /**
   * Per-instance rate limits on the built-in authorization server's routes, on top of the
   * `signup` throttler on /register and GET /authorize. Each limit is a fixed window counted by
   * each API instance separately; over it the route answers `429` with `Retry-After` and an OAuth
   * error body (`temporarily_unavailable`). `false` turns all of them off; a route's own `false`
   * turns that one off. Defaults: see {@link DEFAULT_MCP_OAUTH_RATE_LIMITS}.
   */
  oauthRateLimits?: McpOAuthRateLimits | false
  /**
   * The API's trusted public origin (`https://api.example.com`: scheme, host and port only, no
   * path; a trailing `/` is allowed) for a request. When given, it is the only source of every URL
   * the package emits or compares: the discovery documents and issuer, the `resource` a token is
   * bound to, the `401`/`403` challenge's `resource_metadata`, the login and consent redirects, and
   * the URL the SDK handler sees. A forged `Host` or `X-Forwarded-Host` then changes none of them.
   * A value that is not an origin throws (the request fails with 500) rather than falling back.
   *
   * Default: the origin the request arrived at (`X-Forwarded-Proto`/`X-Forwarded-Host`, else the
   * request's protocol and `Host`), as 0.1.0 did, which is only as trustworthy as the proxy in front
   * of the API. Pass the same function to `requestMcpResource(req, resolveBaseUrl)` where the app's
   * bearer-token middleware checks a token's binding.
   */
  resolveBaseUrl?: (req: Request) => string
  /**
   * Accept native apps' private-use redirect URIs (RFC 8252 section 7.1): the recommended
   * reverse-domain form (`com.example.app:/callback`) and undotted schemes some desktop clients use
   * (`someapp://host/callback`). Default false. It governs
   * every path a redirect URI takes: the default Dynamic Client Registration policy (and the
   * `defaults` a `validateRegistration` hook is handed, and the floor its result is checked
   * against), the `redirect_uris` of a Client ID Metadata Document, and the re-check of the
   * requested `redirect_uri` at /authorize for every client, so a registration stored under 0.1.0
   * with a private-use URI is refused too while this is false. Network, browser and messaging
   * schemes (`REFUSED_PRIVATE_USE_SCHEMES`: `ftp:`, `ws:`, `wss:`, `view-source:`, `mailto:`,
   * `tel:`, `sms:`, ...), script and local-file schemes, fragments and credentials are refused
   * either way.
   */
  allowPrivateUseRedirectSchemes?: boolean
  /**
   * Checks and normalises a Dynamic Client Registration (`POST /api/mcp/register`, after its
   * throttle) before it is stored. It receives the request body and the package's default policy
   * (`validateMcpClientRegistration` bound to `allowPrivateUseRedirectSchemes`, to call and then
   * narrow), and returns `{ clientName, redirectUris }` or throws. Throw
   * `McpRegistrationError` (or a Nest `HttpException`) to refuse with a `400`. Whatever it
   * returns is checked again against `assertRegistrationFloor`, which it cannot relax.
   *
   * Default: `validateMcpClientRegistration(body, { allowPrivateUseSchemes })`: https or loopback
   * http redirect URIs only (plus private-use schemes when
   * `allowPrivateUseRedirectSchemes` is set), no fragment or credentials, 1-10 of them, `http(s)`
   * ones normalised, deduplicated, and a `client_name` of at most 100 characters. 0.1.0 also
   * accepted any other non-script scheme; see the README.
   */
  validateRegistration?: (
    body: Record<string, unknown>,
    defaults: McpDefaultRegistrationValidator,
  ) => McpClientRegistration | Promise<McpClientRegistration>
  /**
   * How many days a token issued by /token lives (the response's `expires_in`). Default 90. A
   * function is read for every token, so the value can come from a settings store. Anything but a
   * positive finite number falls back to the default. Tokens already issued keep their expiry.
   */
  accessTokenTtlDays?: number | (() => number | Promise<number>)
  /**
   * The largest request body the endpoint serves, in bytes; a larger one is answered `413`.
   * Default 1 MB. The app's JSON body parser has its own limit (Express's default is 100 kB), which
   * applies first: this only matters when that limit is higher.
   */
  maxBodyBytes?: number
  /**
   * Requests one caller (by user id) may make to the endpoint per minute, counted by each API
   * instance separately; over it the endpoint answers `429` with `Retry-After`. Default: no limit.
   */
  rateLimitPerMinute?: number
}

/** The options of the built-in authorization server, which an external one does not use. */
type McpBuiltInOnlyOption =
  | 'oauth'
  | 'resolveCaller'
  | 'externalAuthorizationServer'
  | 'allowPrivateUseRedirectSchemes'
  | 'validateRegistration'
  | 'accessTokenTtlDays'
  | 'oauthRateLimits'

/**
 * The options for an endpoint protected by an authorization server the app already runs (an
 * OIDC provider with its own registered clients and sign-in). The package then registers no OAuth
 * routes (no /register, /authorize, /authorize/pending, /authorize/decision, /token, /jwks or
 * authorization-server metadata, and so no Dynamic Client Registration or Client ID Metadata
 * Documents) and keeps the protected-resource side: the RFC 9728 document (listing the external
 * issuer in `authorization_servers`), the `401`/`403` challenges, the endpoint, the tools and the
 * per-caller rate limit. Bearer tokens are verified by `externalAuthorizationServer`'s
 * `verifyAccessToken`, which replaces `resolveCaller`. `resolveBaseUrl` is required: the audience
 * check compares with `requestMcpResource(req, resolveBaseUrl)`. Define the module with
 * `authorizationServer: 'external'` in `forRootAsync` (`forRoot` infers it).
 */
export type McpExternalModuleOptions<TAuth extends McpAuthContext = McpAuthContext> = Omit<
  McpModuleOptions<TAuth>,
  McpBuiltInOnlyOption
> & {
  externalAuthorizationServer: McpExternalAuthorizationServer<TAuth>
  oauth?: undefined
  resolveCaller?: undefined
}

/** Either form of the options: the built-in authorization server's, or an external one's. */
export type McpAnyModuleOptions<TAuth extends McpAuthContext = McpAuthContext> =
  McpModuleOptions<TAuth> | McpExternalModuleOptions<TAuth>

/**
 * Verifies the bearer tokens an external authorization server issued, for
 * {@link McpModuleOptions.externalAuthorizationServer}.
 */
export interface McpExternalAuthorizationServer<TAuth extends McpAuthContext = McpAuthContext> {
  /**
   * The authorization server's issuer identifier (RFC 8414 `issuer`), listed as the only entry of
   * the protected-resource metadata's `authorization_servers`. An absolute `https` URL (`http` on a
   * loopback host for development), no query or fragment (RFC 8414). A function is read per request, for an issuer
   * that depends on the request or on settings; a value that is not such a URL fails the request
   * (`500`) rather than publishing a wrong issuer.
   */
  issuer: string | ((req: Request) => string)
  /**
   * Who the bearer `token` on `req` belongs to: the caller, a denial (`{ denied: 'forbidden' }`,
   * answered `403` `insufficient_scope`), or null (`401` with `error="invalid_token"`). Called only
   * when the request carries a bearer token; a request without one is answered `401` without it.
   *
   * This is the endpoint's whole authentication, so it MUST check, before naming a caller:
   * - the token is genuine and live: signed by (or found at) the issuer above, not revoked, and not
   *   expired (`exp`, or the row's expiry);
   * - it was issued for this resource: its audience, `resource` binding or client is this MCP
   *   endpoint (`requestMcpResource(req, resolveBaseUrl)`, with the module's `resolveBaseUrl`,
   *   which external mode requires), never a token for another API or client of the same issuer
   *   (MCP authorization: servers must validate the audience);
   * - the account behind it is still active and its grant not revoked.
   * Return null for anything else; never throw for a bad token (a throw answers `500`).
   */
  verifyAccessToken(
    token: string,
    req: Request,
  ): McpCallerResolution<TAuth> | Promise<McpCallerResolution<TAuth>>
}

/** Optional fields of the protected-resource metadata document (RFC 9728). */
export interface McpProtectedResourceMetadataOptions {
  /**
   * `scopes_supported`. When set, the `401` challenge also carries `scope="<these, space
   * separated>"` (RFC 6750 section 3), the scope a client should request.
   */
  scopesSupported?: string[]
  /** `resource_name`, a human-readable name for the endpoint. */
  resourceName?: string
  /** `resource_documentation`, a URL of documentation for developers. */
  resourceDocumentation?: string
  /**
   * Where the `401`/`403` challenge's `resource_metadata` points. `root` (default):
   * `<origin>/.well-known/oauth-protected-resource/api/mcp`, the RFC 9728 location, served by
   * `mcpRootWellKnownRewrite`. `endpoint`: `<origin>/api/mcp/.well-known/oauth-protected-resource`,
   * which needs no rewrite (both URLs serve the same document).
   */
  location?: 'root' | 'endpoint'
  /**
   * Response headers for the document (`Cache-Control`, `Access-Control-Allow-Origin`, ...).
   * Default: none. The app's CORS layer runs first and may already answer for other origins.
   */
  headers?: Record<string, string>
}

/** A fixed-window limit: at most `limit` requests per `windowSeconds`. */
export interface McpRateLimitRule {
  limit: number
  windowSeconds: number
}

/** The built-in authorization server's rate limits; see {@link McpModuleOptions.oauthRateLimits}. */
export interface McpOAuthRateLimits {
  /** `POST /token` per client IP (`req.ip`). Default 30 a minute. */
  tokenPerIp?: McpRateLimitRule | false
  /**
   * `POST /token` per `client_id` from one client IP (the pair is the key, so a flood naming a
   * popular client cannot lock out its other users). Default 20 a minute.
   */
  tokenPerClient?: McpRateLimitRule | false
  /** `POST /register` per client IP. Default 20 an hour. */
  registerPerIp?: McpRateLimitRule | false
  /** `GET /authorize` per client IP. Default 60 a minute. */
  authorizePerIp?: McpRateLimitRule | false
  /** `GET /authorize` per `client_id` from one client IP, like `tokenPerClient`. Default 30 a minute. */
  authorizePerClient?: McpRateLimitRule | false
  /**
   * `POST /authorize/decision` per {@link consentDecisionKey}: by default per signed-in user, and
   * per client IP for a request without a session. Default 30 a minute.
   */
  consentDecision?: McpRateLimitRule | false
  /**
   * The bucket a consent decision counts against. `session` is the verified, current session of
   * the request, or null. Default: `user:<userId>` with a session, else `ip:<req.ip>`, so a web
   * server that posts every user's decision from one address does not put them in one bucket. A
   * function that returns no key (empty or not a string) gets the default key, never no limit.
   */
  consentDecisionKey?: (req: Request, session: McpSessionClaims | null) => string
}

/** The rate limits used for every {@link McpOAuthRateLimits} entry left unset. */
export const DEFAULT_MCP_OAUTH_RATE_LIMITS: Readonly<
  Record<Exclude<keyof McpOAuthRateLimits, 'consentDecisionKey'>, McpRateLimitRule>
> = Object.freeze({
  tokenPerIp: { limit: 30, windowSeconds: 60 },
  tokenPerClient: { limit: 20, windowSeconds: 60 },
  registerPerIp: { limit: 20, windowSeconds: 60 * 60 },
  authorizePerIp: { limit: 60, windowSeconds: 60 },
  authorizePerClient: { limit: 30, windowSeconds: 60 },
  consentDecision: { limit: 30, windowSeconds: 60 },
})

/** Which authorization server the module serves; see {@link McpModuleDefinitionOptions}. */
export type McpAuthorizationServerMode = 'built-in' | 'external'

/**
 * Set when the module is defined, not by the options factory: they decide which controllers exist
 * and what metadata they carry, which Nest reads before any provider is created.
 */
export interface McpModuleDefinitionOptions {
  /**
   * `external` registers no OAuth routes (see `externalAuthorizationServer`, which the options
   * must then set); `built-in` (default) registers them (and the options must set `oauth`).
   * `forRoot` infers it from the options; `forRootAsync` cannot, so an external-mode app passes it.
   */
  authorizationServer?: McpAuthorizationServerMode
  /**
   * Decorators applied to the package's controllers (the MCP endpoint and the OAuth routes), for
   * metadata the app's guards read. An app with a fail-closed global guard passes its "public"
   * marker here: the endpoint authenticates bearer tokens itself, and the OAuth routes are
   * pre-authentication by definition.
   */
  classDecorators?: ClassDecorator[]
}

export interface McpModuleAsyncOptions<
  TAuth extends McpAuthContext = McpAuthContext,
> extends McpModuleDefinitionOptions {
  /** Modules whose providers `inject` names. */
  imports?: ModuleMetadata['imports']
  /** Providers passed to `useFactory`, in order. */
  inject?: FactoryProvider['inject']
  useFactory: (
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Nest's own factory signature
    ...args: any[]
  ) => McpAnyModuleOptions<TAuth> | Promise<McpAnyModuleOptions<TAuth>>
}
