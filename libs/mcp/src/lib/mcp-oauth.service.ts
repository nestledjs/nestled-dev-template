import { Inject, Injectable, Logger } from '@nestjs/common'
import { randomBytes, createHash, timingSafeEqual } from 'node:crypto'
import type { Request } from 'express'
import {
  ClientMetadataError,
  ClientMetadataResolver,
  ClientMetadataUnavailableError,
  isAcceptableRedirectUri,
  isClientMetadataDocumentUrl,
  isRegisteredRedirectUri,
} from './mcp-client-metadata'
import {
  canonicalResource,
  MCP_RESOURCE_PATH,
  mcpPublicOrigin,
  type RequestLike,
} from './mcp-resource'
import {
  assertRegistrationFloor,
  DEFAULT_CLIENT_NAME,
  MAX_CLIENT_NAME_LENGTH,
  MAX_REDIRECT_URI_BYTES,
  MAX_REDIRECT_URI_LENGTH,
  MAX_REGISTERED_REDIRECT_URIS,
  validateMcpClientRegistration,
  type McpClientRegistration,
  type McpRegistrationPolicy,
} from './mcp-registration'
import {
  MCP_MODULE_OPTIONS,
  type McpConsentOrganization,
  type McpModuleOptions,
  type McpOAuthCodeStore,
  type McpOAuthHost,
  type McpOAuthPendingStore,
  type McpSessionClaims,
  type McpStoredAuthCode,
  type McpStoredPendingAuthorization,
  type McpTokenClient,
} from './mcp-options'
import { buildProtectedResourceMetadata } from './mcp-protected-resource'
import { McpOAuthRateLimiter } from './mcp-oauth-rate-limit'
import {
  InMemoryMcpOAuthRecordStore,
  mcpOAuthKey,
  type McpOAuthPruneCriteria,
  type McpOAuthRecord,
  type McpOAuthRecordStore,
} from './mcp-oauth-store'
import { stripReservedScopes } from './admin-data/admin-data.scopes'

/** The generation a token was issued under. Missing or malformed reads as 0. */
export function claimedAuthGeneration(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : 0
}

export type StoredAuthCode = McpStoredAuthCode

export interface OAuthClient {
  clientId: string
  clientName: string
  redirectUris: string[]
}

/**
 * A client_id that cannot be used, with the OAuth error to answer it with. `temporarily_unavailable`
 * means it could not be checked right now (its metadata document's host is down), not that it is
 * wrong.
 */
export class OAuthClientError extends Error {
  constructor(
    readonly error: 'invalid_client' | 'invalid_request' | 'temporarily_unavailable',
    message: string,
  ) {
    super(message)
  }
}

/** The client `createAccessToken` names when a direct caller passes none. */
const UNKNOWN_TOKEN_CLIENT: McpTokenClient = Object.freeze({
  clientId: 'unknown',
  clientName: DEFAULT_CLIENT_NAME,
  kind: 'registered',
})

/** How long a token issued by /token lives unless `accessTokenTtlDays` says otherwise. */
export const DEFAULT_ACCESS_TOKEN_TTL_DAYS = 90
// C0 and C1 controls (newlines, tabs, escape sequences) and the bidirectional embedding, override
// and isolate characters, which can make a name read differently from what it is.
// eslint-disable-next-line no-control-regex -- control characters, matched on purpose
const UNSAFE_NAME_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g

/**
 * A client's self-asserted name made safe to store and show on the consent page: control and
 * bidi-override characters become spaces, runs of whitespace collapse, and the result is trimmed
 * and capped at {@link MAX_CLIENT_NAME_LENGTH} (100) characters. An empty result is
 * {@link DEFAULT_CLIENT_NAME}.
 */
export function sanitizeClientName(name: string): string {
  const cleaned = name.replace(UNSAFE_NAME_CHARACTERS, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.slice(0, MAX_CLIENT_NAME_LENGTH).trim() || DEFAULT_CLIENT_NAME
}

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * HOUR_MS
/** A registration never used for an authorization within this long is pruned. */
export const UNUSED_CLIENT_TTL_MS = DAY_MS
/** A registration not used for this long is pruned. */
export const IDLE_CLIENT_TTL_MS = 30 * DAY_MS
/** How often (per API instance) a registration may trigger the prune. */
const CLIENT_PRUNE_INTERVAL_MS = HOUR_MS
const DCR_CLIENT_ID_PATTERN = /^[a-f0-9]{32}$/

/**
 * An /authorize request waiting for the signed-in user to approve or deny it on the consent page.
 * Bound to the session that made the request; single use; short-lived.
 */
export interface PendingAuthorization extends McpStoredPendingAuthorization {
  /** Opaque, unguessable id carried in the consent page URL. Stored only as its hash. */
  id: string
}

/**
 * Unredeemed authorization codes one user may hold; past it, that user's oldest are dropped. A
 * code lives for minutes and a client redeems it at once, so a handful is plenty.
 */
export const MAX_PENDING_AUTH_CODES_PER_USER = 20
/** Open consent requests one user may hold; past it, that user's oldest are dropped. */
export const MAX_PENDING_AUTHORIZATIONS_PER_USER = 20
/**
 * Authorization codes held at once across all users, a last-resort backstop behind the per-user
 * cap (it is only reached by many accounts at once); past it, the oldest are dropped.
 */
export const MAX_PENDING_AUTH_CODES = 10_000
/** Consent requests held at once across all users, the backstop behind the per-user cap. */
export const MAX_PENDING_AUTHORIZATIONS = 10_000

export type ConsentOrganization = McpConsentOrganization

/** The only PKCE method accepted: RFC 7636 S256. `plain` and a missing method are refused. */
export const PKCE_METHOD = 'S256'

// RFC 7636 section 4.2: an S256 challenge is the unpadded base64url SHA-256 of the verifier, so
// exactly 43 characters of the base64url alphabet. (43-128 unreserved characters is the shape of
// a `plain` challenge, which is refused.)
const PKCE_S256_CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
// RFC 7636 section 4.1: a code verifier is 43-128 characters of the unreserved set.
const PKCE_VERIFIER_PATTERN = /^[A-Za-z0-9\-._~]{43,128}$/

@Injectable()
export class McpOAuthService {
  private readonly logger = new Logger(McpOAuthService.name)
  private readonly CODE_TTL_MS = 5 * 60 * 1000 // 5 minutes
  private readonly clientMetadata: ClientMetadataResolver
  private lastClientPruneAt = 0
  /** How long the consent page stays usable before the client must start again. */
  readonly PENDING_TTL_MS = 10 * 60 * 1000 // 10 minutes

  private readonly host: McpOAuthHost
  private readonly accessTokenTtlDays: McpModuleOptions['accessTokenTtlDays']
  private readonly resolveBaseUrl: McpModuleOptions['resolveBaseUrl']
  private readonly validateRegistrationHook: McpModuleOptions['validateRegistration']
  /** `allowPrivateUseRedirectSchemes`, applied to DCR, metadata documents and /authorize alike. */
  private readonly redirectPolicy: McpRegistrationPolicy
  private readonly codes: McpOAuthCodeStore
  private readonly pending: McpOAuthPendingStore
  /** `protectedResourceMetadata`, for the document's optional fields and headers. */
  readonly protectedResourceMetadataOptions: McpModuleOptions['protectedResourceMetadata']
  /** The per-instance limits on the OAuth routes (`oauthRateLimits`). */
  readonly rateLimits: McpOAuthRateLimiter

  constructor(@Inject(MCP_MODULE_OPTIONS) options: McpModuleOptions) {
    if (!options.oauth) {
      throw new Error(
        '@nestledjs/mcp: the built-in authorization server needs the `oauth` option (or set ' +
          "`externalAuthorizationServer` and `authorizationServer: 'external'`)",
      )
    }
    this.host = options.oauth
    this.protectedResourceMetadataOptions = options.protectedResourceMetadata
    this.rateLimits = new McpOAuthRateLimiter(options.oauthRateLimits)
    this.accessTokenTtlDays = options.accessTokenTtlDays
    this.resolveBaseUrl = options.resolveBaseUrl
    this.validateRegistrationHook = options.validateRegistration
    this.redirectPolicy = {
      allowPrivateUseSchemes: options.allowPrivateUseRedirectSchemes === true,
    }
    this.clientMetadata = new ClientMetadataResolver(
      undefined,
      undefined,
      undefined,
      this.redirectPolicy,
    )
    this.codes = this.host.codes ?? new InMemoryMcpOAuthRecordStore()
    this.pending = this.host.pending ?? new InMemoryMcpOAuthRecordStore()
    if (!this.host.codes || !this.host.pending) {
      this.logger.warn(
        'MCP OAuth codes and consent requests are held in memory: correct for one API instance ' +
          'only. Give the OAuth host `codes` and `pending` stores to run more than one.',
      )
    }
  }

  /**
   * The same check the app applies to a session on every request, for the session cookie
   * /authorize reads directly: pass claims only from a verified token. A deactivated account's
   * session is not current.
   */
  async isSessionTokenCurrent(claims: McpSessionClaims): Promise<boolean> {
    return this.host.isSessionCurrent(claims)
  }

  /**
   * The verified, still-current session from the request's session tokens, or null. Only a token
   * that names its session (`sessionId`) counts. The tokens
   * are tried in the order the host gives them (newest first) and the first that verifies and is
   * still current wins, so neither a stale token that comes first nor a forged one with a
   * far-future `iat` can shadow the valid session.
   */
  async getSession(req: Request): Promise<McpSessionClaims | null> {
    const candidates = await this.host.sessionTokens(req)
    for (const token of candidates) {
      let payload: McpSessionClaims | null
      try {
        payload = await this.host.verifySessionToken(token)
      } catch {
        continue
      }
      if (typeof payload?.userId !== 'string' || !payload.userId) continue
      // Only a session-bound token can authorize a client: a session is what the user can see and
      // revoke, so a token naming none must not mint a long-lived credential.
      if (typeof payload.sessionId !== 'string' || !payload.sessionId) continue
      // A genuine but revoked session must not authorize a new client, any more than it can make
      // an API request.
      if (await this.isSessionTokenCurrent(payload)) return payload
    }
    return null
  }

  /**
   * Whether the account exists and is not deactivated: the check the app applies to every session
   * and API token, applied by /token before it issues one.
   */
  async isUserActive(userId: string): Promise<boolean> {
    return this.host.isUserActive(userId)
  }

  /** The web app's origin, which serves the login and consent pages. */
  getSiteUrl(): string {
    return this.host.siteUrl() || 'http://localhost:4200'
  }

  /**
   * The MCP endpoint's URL (`<origin>/api/mcp`): the issuer, the resource and the base of every
   * OAuth URL. The origin is `resolveBaseUrl(req)` when the app supplies it, so a forged `Host` or
   * `X-Forwarded-Host` cannot change it; otherwise the origin the request arrived at.
   */
  getMcpBaseUrl(req?: RequestLike): string {
    if (req) {
      return `${this.publicOrigin(req)}${MCP_RESOURCE_PATH}`
    }
    // The host's API URL is the origin only (no `/api` suffix), so the `/api/mcp` prefix is
    // appended directly. Trim any trailing slashes defensively (env vars are often set with one)
    // so we never produce `//api/mcp` — string ops avoid regex backtracking.
    let apiUrl = this.host.apiUrl() || 'http://localhost:3000'
    while (apiUrl.endsWith('/')) {
      apiUrl = apiUrl.slice(0, -1)
    }
    return `${apiUrl}/api/mcp`
  }

  /** The API's public origin for this request; see {@link getMcpBaseUrl}. */
  private publicOrigin(req: RequestLike): string {
    // The option is typed for an Express request, which is what every caller passes.
    const resolve = this.resolveBaseUrl as ((r: RequestLike) => string) | undefined
    return mcpPublicOrigin(req, resolve)
  }

  /** The canonical MCP resource URI (RFC 8707) a token issued for this request is bound to. */
  getMcpResource(req?: RequestLike): string {
    const base = this.getMcpBaseUrl(req)
    return canonicalResource(base) ?? base
  }

  /** RFC 8414 / OIDC discovery metadata for the authorization server at `/api/mcp`. */
  buildAuthorizationServerMetadata(req: {
    protocol: string
    get: (name: string) => string | undefined
  }) {
    const base = this.getMcpBaseUrl(req)
    return {
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      // Dynamic Client Registration: deprecated by MCP 2026-07-28, kept for older clients.
      registration_endpoint: `${base}/register`,
      jwks_uri: `${base}/jwks`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      subject_types_supported: ['public'],
      id_token_signing_alg_values_supported: ['RS256'],
      code_challenge_methods_supported: [PKCE_METHOD],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['openid'],
      // Client ID Metadata Documents: a client may use the HTTPS URL of its metadata as client_id.
      client_id_metadata_document_supported: true,
      // RFC 9207: authorization responses carry `iss`.
      authorization_response_iss_parameter_supported: true,
    }
  }

  /** RFC 9728 Protected Resource Metadata for the MCP endpoint at `/api/mcp`. */
  buildProtectedResourceMetadata(req: {
    protocol: string
    get: (name: string) => string | undefined
  }) {
    const base = this.getMcpBaseUrl(req)
    return buildProtectedResourceMetadata(base, base, this.protectedResourceMetadataOptions)
  }

  /**
   * The client a token is being minted for, as `createAccessToken` is told it: a registration's
   * stored name, or a metadata document's (the resolver's cache, else fetched). Never fails the
   * exchange: a pruned registration or an unreachable document leaves the `client_id` as the name.
   */
  async describeTokenClient(clientId: string): Promise<McpTokenClient> {
    if (isClientMetadataDocumentUrl(clientId)) {
      try {
        const document = await this.clientMetadata.resolve(clientId)
        return {
          clientId,
          clientName: sanitizeClientName(document.clientName),
          kind: 'metadata-document',
        }
      } catch (err) {
        this.logger.warn(
          `MCP client metadata document unavailable at /token (${clientId}); ` +
            `naming the token by its client_id: ${(err as Error)?.message ?? err}`,
        )
        return { clientId, clientName: clientId, kind: 'metadata-document' }
      }
    }
    try {
      const client = await this.getClient(clientId)
      return { clientId, clientName: client?.clientName ?? clientId, kind: 'registered' }
    } catch (err) {
      this.logger.warn(
        `MCP client registration lookup failed at /token (${clientId}); ` +
          `naming the token by its client_id: ${(err as Error)?.message ?? err}`,
      )
      return { clientId, clientName: clientId, kind: 'registered' }
    }
  }

  /**
   * The resource a token for this request is bound to: this server's MCP endpoint. A client may
   * name it with `resource` (RFC 8707); naming anything else is refused (null).
   */
  resolveResource(requested: string | undefined, mcpBase: string): string | null {
    const ours = canonicalResource(mcpBase)
    if (!ours) return null
    if (requested === undefined || requested === '') return ours
    return canonicalResource(requested) === ours ? ours : null
  }

  /**
   * Store a Dynamic Client Registration. Registrations are kept by the host's client store, so
   * they survive restarts and are shared by every API instance.
   */
  async registerClient(clientName: string, redirectUris: string[]): Promise<OAuthClient> {
    const clientId = randomBytes(16).toString('hex')
    const name = sanitizeClientName(clientName)
    const row = await this.host.clients.create({ id: clientId, clientName: name, redirectUris })
    this.logger.log(`Registered MCP OAuth client: ${row.clientName} (${row.id})`)
    // There is no scheduler: registration, the only way rows are added, also clears out stale
    // ones, at most once an hour per instance and without delaying the response.
    if (Date.now() - this.lastClientPruneAt >= CLIENT_PRUNE_INTERVAL_MS) {
      this.lastClientPruneAt = Date.now()
      this.pruneStaleClients().catch(err =>
        this.logger.error('Pruning stale MCP OAuth clients failed', err),
      )
    }
    return { clientId: row.id, clientName: row.clientName, redirectUris: row.redirectUris }
  }

  /**
   * Delete registrations that were never used within a day of being made, or not used for 30
   * days. A pruned client gets `invalid_client` and registers again. Returns how many went.
   */
  async pruneStaleClients(now = Date.now()): Promise<number> {
    const count = await this.host.clients.prune({
      neverUsedCreatedBefore: new Date(now - UNUSED_CLIENT_TTL_MS),
      lastUsedBefore: new Date(now - IDLE_CLIENT_TTL_MS),
    })
    if (count > 0) this.logger.log(`Pruned ${count} stale MCP OAuth client registration(s)`)
    return count
  }

  /** Record that a DCR client was used, which keeps it from being pruned. */
  async touchClient(clientId: string): Promise<void> {
    if (!DCR_CLIENT_ID_PATTERN.test(clientId)) return
    await this.host.clients.touch(clientId, new Date())
  }

  async getClient(clientId: string): Promise<OAuthClient | undefined> {
    // DCR ids are 32 hex characters; anything else cannot be a row, so skip the query.
    if (!DCR_CLIENT_ID_PATTERN.test(clientId)) return undefined
    const row = await this.host.clients.find(clientId)
    return row
      ? { clientId: row.id, clientName: row.clientName, redirectUris: row.redirectUris }
      : undefined
  }

  /**
   * The checks /authorize can make before the caller has signed in, without a network request:
   * a DCR client must exist and `redirectUri` must be one it registered; a Client ID Metadata
   * Document URL must be well-formed and `redirectUri` acceptable in form (its document is fetched
   * only after sign-in, by {@link resolveClientForRedirect}).
   */
  async precheckClient(clientId: string, redirectUri: string): Promise<void> {
    if (isClientMetadataDocumentUrl(clientId)) {
      if (!isAcceptableRedirectUri(redirectUri, this.redirectPolicy)) {
        throw new OAuthClientError('invalid_request', 'Unacceptable redirect_uri')
      }
      return
    }
    await this.resolveClientForRedirect(clientId, redirectUri)
  }

  /**
   * The client behind `clientId`, after checking that `redirectUri` is one it registered (exact
   * match; a loopback redirect may use any port). A URL-shaped client_id is resolved by fetching
   * its Client ID Metadata Document; anything else must be a stored DCR registration.
   */
  async resolveClientForRedirect(clientId: string, redirectUri: string): Promise<OAuthClient> {
    // Checked for every client, before the registration is consulted: a stored row written by an
    // older version, by hand or by another tool may list a URI registration would refuse now (a
    // script scheme, a fragment, plain http to a remote host), and a code must never go there.
    if (!isAcceptableRedirectUri(redirectUri, this.redirectPolicy)) {
      throw new OAuthClientError('invalid_request', 'Unacceptable redirect_uri')
    }
    let client: OAuthClient | undefined
    if (isClientMetadataDocumentUrl(clientId)) {
      try {
        const resolved = await this.clientMetadata.resolve(clientId)
        client = { ...resolved, clientName: sanitizeClientName(resolved.clientName) }
      } catch (err) {
        throw this.clientMetadataFailure(clientId, err)
      }
    } else {
      client = await this.getClient(clientId)
    }
    if (!client) throw new OAuthClientError('invalid_client', 'Unknown client_id')
    if (!isRegisteredRedirectUri(client.redirectUris, redirectUri)) {
      throw new OAuthClientError(
        'invalid_request',
        'redirect_uri is not registered for this client',
      )
    }
    // Not counted as use: /authorize runs this before sign-in (precheckClient), so anyone holding
    // a client id and its redirect URI could otherwise keep the client from ever being pruned.
    // Use is recorded when /token redeems a code issued to the client.
    return client
  }

  /**
   * The OAuth error for a metadata document that could not be resolved: `invalid_client` when the
   * document was fetched and refused (or its host answered 4xx, or does not exist), and
   * `temporarily_unavailable` when it could not be had (network, timeout, 5xx) or our own lookup
   * failed in a way that says nothing about the client.
   */
  private clientMetadataFailure(clientId: string, err: unknown): OAuthClientError {
    if (err instanceof ClientMetadataUnavailableError) {
      this.logger.warn(`MCP client metadata document unavailable (${clientId}): ${err.message}`)
      return new OAuthClientError('temporarily_unavailable', err.message)
    }
    if (err instanceof ClientMetadataError) {
      this.logger.warn(`MCP client metadata document rejected (${clientId}): ${err.message}`)
      return new OAuthClientError('invalid_client', err.message)
    }
    this.logger.error(`MCP client metadata lookup failed (${clientId})`, err)
    return new OAuthClientError(
      'temporarily_unavailable',
      'Client metadata lookup failed; try again later',
    )
  }

  /**
   * The registration to store for a `POST /register` body: the app's `validateRegistration` hook
   * when it has one (handed the default policy, bound to `allowPrivateUseRedirectSchemes`), else
   * {@link validateMcpClientRegistration}; then {@link assertRegistrationFloor} under the same
   * policy, which no hook can relax. Throws `McpRegistrationError`
   * (answered 400) when the registration is refused.
   */
  async validateRegistration(body: Record<string, unknown>): Promise<McpClientRegistration> {
    const input = body && typeof body === 'object' ? body : {}
    const defaults = (raw: Record<string, unknown>) =>
      validateMcpClientRegistration(raw, this.redirectPolicy)
    const registration = this.validateRegistrationHook
      ? await this.validateRegistrationHook(input, defaults)
      : defaults(input)
    return assertRegistrationFloor(registration, this.redirectPolicy)
  }

  /**
   * The redirect URIs a DCR request may register (each acceptable under the module's redirect
   * policy, within the count and size limits, not normalised), or null when any of them is
   * unacceptable. Kept for apps that called it; `POST /register` now uses
   * {@link validateRegistration}.
   * @deprecated Use {@link validateRegistration}.
   */
  validateRedirectUris(redirectUris: unknown): string[] | null {
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) return null
    if (redirectUris.length > MAX_REGISTERED_REDIRECT_URIS) return null
    const acceptable = (uri: unknown) =>
      typeof uri === 'string' &&
      uri.length <= MAX_REDIRECT_URI_LENGTH &&
      isAcceptableRedirectUri(uri, this.redirectPolicy)
    if (!redirectUris.every(acceptable)) return null
    const totalBytes = redirectUris.reduce(
      (sum: number, uri: string) => sum + Buffer.byteLength(uri, 'utf8'),
      0,
    )
    if (totalBytes > MAX_REDIRECT_URI_BYTES) return null
    return redirectUris as string[]
  }

  /**
   * Issue a single-use authorization code. Only its hash is stored, with everything /token needs,
   * so any API instance can redeem it.
   */
  async createAuthCode(params: Omit<StoredAuthCode, 'expiresAt'>): Promise<string> {
    const code = randomBytes(32).toString('hex')
    await this.codes.create(mcpOAuthKey(code), {
      ...params,
      expiresAt: new Date(Date.now() + this.CODE_TTL_MS),
    })
    await this.pruneStore(this.codes, 'authorization codes', {
      keepNewest: MAX_PENDING_AUTH_CODES,
      user: { userId: params.userId, keepNewest: MAX_PENDING_AUTH_CODES_PER_USER },
    })
    return code
  }

  /** The code's record without using it up, or null when it is unknown, expired or used. */
  async findAuthCode(code: string): Promise<StoredAuthCode | null> {
    if (typeof code !== 'string' || code.length === 0) return null
    return this.codes.find(mcpOAuthKey(code), new Date(Date.now()))
  }

  /**
   * Use up the code and return what it was issued for, or null when it is unknown, expired or
   * already used. Of concurrent redemptions of one code, on any instance, at most one succeeds.
   */
  async consumeAuthCode(code: string): Promise<StoredAuthCode | null> {
    if (typeof code !== 'string' || code.length === 0) return null
    return this.codes.take(mcpOAuthKey(code), new Date(Date.now()))
  }

  /** Whether `method` and `challenge` are an acceptable PKCE request: S256 only. */
  isAcceptablePkce(challenge: string | undefined, method: string | undefined): boolean {
    return (
      method === PKCE_METHOD &&
      typeof challenge === 'string' &&
      PKCE_S256_CHALLENGE_PATTERN.test(challenge)
    )
  }

  verifyPkce(codeVerifier: string, codeChallenge: string, method: string): boolean {
    if (method !== PKCE_METHOD || typeof codeVerifier !== 'string') return false
    // A verifier outside RFC 7636 is refused before hashing: a client sending one is broken, and
    // a short one would make the challenge guessable.
    if (!PKCE_VERIFIER_PATTERN.test(codeVerifier)) return false
    const hash = createHash('sha256').update(codeVerifier).digest('base64url')
    return hash === codeChallenge
  }

  /**
   * Store a request for the consent page. Nothing is issued until the bound session approves it
   * through {@link takePendingAuthorization}. Only the id's hash is stored.
   */
  async createPendingAuthorization(
    params: Omit<PendingAuthorization, 'id' | 'csrfToken' | 'expiresAt'>,
  ): Promise<PendingAuthorization> {
    const id = randomBytes(32).toString('base64url')
    const record: McpStoredPendingAuthorization = {
      ...params,
      csrfToken: randomBytes(32).toString('base64url'),
      expiresAt: new Date(Date.now() + this.PENDING_TTL_MS),
    }
    await this.pending.create(mcpOAuthKey(id), record)
    await this.pruneStore(this.pending, 'consent requests', {
      keepNewest: MAX_PENDING_AUTHORIZATIONS,
      user: { userId: params.userId, keepNewest: MAX_PENDING_AUTHORIZATIONS_PER_USER },
    })
    return { ...record, id }
  }

  /** The pending request, without using it up, or null when it is unknown or expired. */
  async getPendingAuthorization(id: string): Promise<PendingAuthorization | null> {
    if (typeof id !== 'string' || id.length === 0) return null
    const record = await this.pending.find(mcpOAuthKey(id), new Date(Date.now()))
    return record ? { ...record, id } : null
  }

  /**
   * Remove and return the pending request. Every decision attempt uses the record up, whether or
   * not it then succeeds, so a record can be decided at most once, even across API instances.
   */
  async takePendingAuthorization(id: string): Promise<PendingAuthorization | null> {
    if (typeof id !== 'string' || id.length === 0) return null
    const record = await this.pending.take(mcpOAuthKey(id), new Date(Date.now()))
    return record ? { ...record, id } : null
  }

  /**
   * The issuer and resource a pending request was made under. A record written before resource
   * binding existed, or by a host whose table allows null, may lack one of them: each then falls
   * back to the other (they are the same URI, `<origin>/api/mcp`), so the code is still bound to the
   * endpoint the client started at. Null when the record has neither: it cannot be completed
   * safely, and is answered like an expired request (the client starts again).
   */
  pendingBinding(pending: PendingAuthorization): { issuer: string; resource: string } | null {
    const stored = (value: unknown) => (typeof value === 'string' && value ? value : null)
    const issuer = stored(pending.issuer)
    const resource = stored(pending.resource)
    if (resource) {
      // The stored resource is getMcpResource's output, the issuer in its canonical form; with
      // resolveBaseUrl (an origin from URL) the two are the same string.
      return { issuer: issuer ?? resource, resource }
    }
    const fromIssuer = canonicalResource(issuer ?? '')
    return issuer && fromIssuer ? { issuer, resource: fromIssuer } : null
  }

  /**
   * The resource a token for this code is bound to: the code's own, or, for a code stored without
   * one (written before resource binding existed, or by a host whose table allows null), this
   * endpoint's resource for the request. A token is never issued unbound.
   */
  codeResource(code: StoredAuthCode, req?: RequestLike): string {
    const stored = code.resource as unknown
    return typeof stored === 'string' && stored ? stored : this.getMcpResource(req)
  }

  /** Whether the verified session `claims` are the session the pending request is bound to. */
  isPendingBoundTo(pending: PendingAuthorization, claims: McpSessionClaims): boolean {
    return (
      pending.userId === claims.userId &&
      pending.sessionId === (claims.sessionId ?? null) &&
      pending.authGeneration === claimedAuthGeneration(claims.authGeneration)
    )
  }

  /** Constant-time comparison of the submitted CSRF token with the record's. */
  isCsrfTokenValid(pending: PendingAuthorization, submitted: unknown): boolean {
    if (typeof submitted !== 'string' || submitted.length === 0) return false
    const expected = Buffer.from(pending.csrfToken)
    const actual = Buffer.from(submitted)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  }

  /**
   * Sweep expired records, the writing user's oldest past its own cap, and the oldest of all past
   * the backstop, after each write: there is no scheduler, and every abandoned authorization would
   * otherwise leave a row behind. A failed sweep is logged, never failing the request.
   */
  private async pruneStore<T extends McpOAuthRecord>(
    store: McpOAuthRecordStore<T>,
    what: string,
    caps: Omit<McpOAuthPruneCriteria, 'expiredBefore'>,
  ): Promise<void> {
    try {
      await store.prune({ expiredBefore: new Date(Date.now()), ...caps })
    } catch (err) {
      this.logger.error(`Pruning MCP OAuth ${what} failed`, err)
    }
  }

  /** The organizations the user can grant a client access to, oldest membership first. */
  async listUserOrganizations(userId: string): Promise<ConsentOrganization[]> {
    return this.host.listUserOrganizations(userId)
  }

  /** Who is signed in, for the consent page: display name and primary email. */
  async getAccountSummary(userId: string): Promise<{ name: string | null; email: string | null }> {
    return this.host.getAccountSummary(userId)
  }

  async validateOrgMembership(userId: string, organizationId: string): Promise<boolean> {
    return this.host.validateOrgMembership(userId, organizationId)
  }

  /** The lifetime of a token issued now, in milliseconds. */
  private async accessTokenTtlMs(): Promise<number> {
    const configured = this.accessTokenTtlDays
    const days = typeof configured === 'function' ? await configured() : configured
    if (days === undefined) return DEFAULT_ACCESS_TOKEN_TTL_DAYS * DAY_MS
    if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
      this.logger.warn(
        `MCP accessTokenTtlDays must be a positive number; using ${DEFAULT_ACCESS_TOKEN_TTL_DAYS}`,
      )
      return DEFAULT_ACCESS_TOKEN_TTL_DAYS * DAY_MS
    }
    return days * DAY_MS
  }

  /**
   * A bearer credential for the MCP client, bound to `resource` (the MCP endpoint): it is accepted
   * at `/api/mcp` and nowhere else. It expires {@link McpModuleOptions.accessTokenTtlDays} from now.
   */
  async createAccessToken(
    userId: string,
    organizationId: string | null,
    authGeneration: number,
    resource: string,
    /**
     * The client and scope the code was issued for, handed to the host (0.3.0). /token always
     * passes them; a direct caller that does not gets an `unknown` client and the `openid` scope.
     */
    grant?: { client: McpTokenClient; scope: string },
  ): Promise<{ token: string; expiresAt: Date }> {
    const client = grant?.client ?? UNKNOWN_TOKEN_CLIENT
    // Never an `admin:` scope: those are only on credentials the app mints itself (0.4.0).
    const scope = stripReservedScopes(grant?.scope)
    const expiresAt = new Date(Date.now() + (await this.accessTokenTtlMs()))
    const issued = await this.host.createAccessToken({
      userId,
      organizationId,
      authGeneration,
      resource,
      expiresAt,
      client,
      scope,
    })
    if (typeof issued === 'string') return { token: issued, expiresAt }
    return { token: issued.token, expiresAt: issued.expiresAt ?? expiresAt }
  }
}
