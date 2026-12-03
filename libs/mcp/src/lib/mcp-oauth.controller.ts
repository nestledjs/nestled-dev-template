import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  HttpStatus,
  Logger,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common'
import { Throttle, ThrottlerGuard } from '@nestjs/throttler'
import { Request, Response } from 'express'
import {
  claimedAuthGeneration,
  McpOAuthService,
  OAuthClientError,
  PKCE_METHOD,
  type PendingAuthorization,
} from './mcp-oauth.service'
import type { McpSessionClaims } from './mcp-options'
import { McpRegistrationError } from './mcp-registration'
import { stripReservedScopes } from './admin-data/admin-data.scopes'
import { mcpClientIp, oauthRateLimitedBody, sendOAuthRateLimited } from './mcp-oauth-rate-limit'
import { setProtectedResourceHeaders } from './mcp-protected-resource'

interface AuthorizeQuery {
  client_id: string
  redirect_uri: string
  state?: string
  code_challenge: string
  code_challenge_method?: string
  scope?: string
  org?: string
  /** RFC 8707: the resource the client wants a token for. Must be this MCP endpoint. */
  resource?: string
}

const EMULATION_REFUSED = {
  error: 'access_denied',
  error_description: 'Clients cannot be authorized while emulating a user',
}
const EXPIRED_REQUEST = {
  error: 'invalid_request',
  error_description: 'This authorization request has expired or was already used',
}
const OTHER_SESSION = {
  error: 'access_denied',
  error_description: 'This authorization request belongs to a different session',
}
/** Dynamic client registrations allowed per client IP per window. */
export const MCP_REGISTER_LIMIT = 10
export const MCP_REGISTER_WINDOW_MS = 60 * 60 * 1000
/**
 * GET /authorize per client IP per window (the `signup` throttler). Every /authorize call by a
 * signed-in user stores a consent request, so it is bounded; a person connecting a client makes a
 * few. Until 0.3.0 POST /authorize/decision had the same per-IP limit; it is now limited per user
 * by the package (`oauthRateLimits.consentDecision`).
 */
export const MCP_AUTHORIZE_LIMIT = 30
export const MCP_AUTHORIZE_WINDOW_MS = 60 * 1000

const INVALID_TARGET = {
  error: 'invalid_target',
  error_description: 'resource must be this MCP endpoint',
}

/** Seconds a client is asked to wait before retrying when its metadata could not be checked. */
export const CLIENT_CHECK_RETRY_AFTER_SECONDS = 30

/** A client or redirect check that failed, as the status and OAuth error body to answer with. */
interface ClientCheckFailure {
  status: number
  body: Record<string, string>
}

/**
 * The answer for a client or redirect check that failed; anything else is rethrown. An outage
 * (`temporarily_unavailable`) is a 503, so the client retries instead of looking misconfigured;
 * every other client error is a 400.
 */
function clientCheckFailure(err: unknown): ClientCheckFailure {
  if (!(err instanceof OAuthClientError)) throw err
  return {
    status: err.error === 'temporarily_unavailable' ? 503 : 400,
    body: { error: err.error, error_description: err.message },
  }
}

/** A 400 for an /authorize request that is malformed whoever the client is. */
function invalidAuthorizeRequest(body: Record<string, string>): { failure: ClientCheckFailure } {
  return { failure: { status: 400, body } }
}

function sendClientCheckFailure(res: Response, failure: ClientCheckFailure): Response {
  if (failure.status === 503) {
    res.setHeader('Retry-After', String(CLIENT_CHECK_RETRY_AFTER_SECONDS))
  }
  return res.status(failure.status).json(failure.body)
}

/** The host a redirect URI points at, or its scheme for a private-use URI with no host. */
function redirectHostOf(redirectUri: string): string {
  const url = new URL(redirectUri)
  return url.host || url.protocol
}

/**
 * `redirectUri` with `params`, the RFC 9207 `iss` (on approvals and denials alike, so a client
 * talking to several authorization servers can tell which one answered) and `state` (when the
 * client sent one) added to its query.
 */
function withParams(
  redirectUri: string,
  params: Record<string, string>,
  state: string | null,
  issuer: string,
): string {
  // Built as a URL, not by concatenation: each parameter is set exactly once, even when the
  // registered redirect URI's own query already names it, and the rest of that query is kept.
  const callback = new URL(redirectUri)
  for (const [name, value] of Object.entries(params)) callback.searchParams.set(name, value)
  callback.searchParams.set('iss', issuer)
  if (state) callback.searchParams.set('state', state)
  return callback.toString()
}

/** `path` on the web app at `siteUrl` (which may carry a path of its own), with `params`. */
function siteUrlFor(siteUrl: string, path: string, params: Record<string, string>): string {
  const base = siteUrl.endsWith('/') ? siteUrl : `${siteUrl}/`
  const url = new URL(path, base)
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value)
  return url.toString()
}

// OAuth discovery, authorization and token exchange, by definition pre-auth. The consent
// endpoints (authorize/pending, authorize/decision) authenticate the session cookie themselves
// and bind every decision to the session that made the request. The app marks it public for its
// own guards through `classDecorators` (see McpModule).
@Controller('mcp')
export class McpOAuthController {
  private readonly logger = new Logger(McpOAuthController.name)

  constructor(private readonly oauth: McpOAuthService) {}

  /** OIDC / OAuth 2.0 Authorization Server Metadata */
  @Get('.well-known/openid-configuration')
  getOidcConfig(@Req() req: Request) {
    return this.buildMetadata(req)
  }

  @Get('.well-known/oauth-authorization-server')
  getOAuthServerMetadata(@Req() req: Request) {
    return this.buildMetadata(req)
  }

  /** Protected Resource Metadata — tells clients which auth server protects this resource */
  @Get('.well-known/oauth-protected-resource')
  getProtectedResourceMetadata(@Req() req: Request, @Res({ passthrough: true }) res?: Response) {
    setProtectedResourceHeaders(res, this.oauth.protectedResourceMetadataOptions)
    return this.oauth.buildProtectedResourceMetadata(req)
  }

  /** JWKS endpoint — no JWTs issued but some clients validate jwks_uri exists */
  @Get('jwks')
  getJwks() {
    return { keys: [] }
  }

  /**
   * Dynamic Client Registration (RFC 7591). Deprecated by MCP 2026-07-28 in favour of Client ID
   * Metadata Documents, and kept for clients that predate them. Registrations are stored, so they
   * survive restarts and work on every API instance.
   */
  // Unauthenticated, and every call stores a row, so it is rate limited per client IP: the
  // `signup` throttler AuthModule configures (SIGNUP_THROTTLE_ENABLED turns it off), with its own
  // bucket and limit for this route. Keyed on req.ip, which depends on TRUST_PROXY_HOPS being set
  // correctly (see main.ts and GqlThrottlerGuard). The package's own per-IP limit
  // (`oauthRateLimits.registerPerIp`) applies too, whether or not the app has that throttler.
  @Post('register')
  @UseGuards(ThrottlerGuard)
  @Throttle({ signup: { limit: MCP_REGISTER_LIMIT, ttl: MCP_REGISTER_WINDOW_MS } })
  @HttpCode(201)
  async register(
    @Body() body: Record<string, unknown>,
    @Req() req?: Request,
    @Res({ passthrough: true }) res?: Response,
  ) {
    if (req) {
      const retryAfter = this.oauth.rateLimits.take('registerPerIp', mcpClientIp(req))
      if (retryAfter > 0) {
        res?.setHeader('Retry-After', String(retryAfter))
        throw new HttpException(oauthRateLimitedBody(retryAfter), HttpStatus.TOO_MANY_REQUESTS)
      }
    }
    // Checked after the throttle (the guard runs first): the app's validateRegistration hook, or
    // the package's default policy, then the floor no hook can relax.
    let registration
    try {
      registration = await this.oauth.validateRegistration(body)
    } catch (err) {
      if (err instanceof McpRegistrationError) {
        throw new BadRequestException({ error: err.error, error_description: err.message })
      }
      throw err
    }
    const client = await this.oauth.registerClient(
      registration.clientName,
      registration.redirectUris,
    )
    return {
      client_id: client.clientId,
      client_name: client.clientName,
      redirect_uris: client.redirectUris,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }
  }

  /**
   * OAuth 2.0 Authorization Endpoint.
   *
   * Never issues a code. A signed-in caller's request is stored as a pending authorization bound
   * to their session, and they are sent to the web app's consent page (/mcp-connect), which shows
   * who is asking, where the code would go and what would be granted. Only an explicit approval
   * there, through POST authorize/decision, issues a code. A caller without a session is sent to
   * login first and comes back here.
   *
   * `client_id` is either a client registered through /register (DCR) or the HTTPS URL of a Client
   * ID Metadata Document, fetched only once the caller has signed in. Either way `redirect_uri`
   * must be one the client registered, checked before the pending authorization is created.
   */
  // Stores a consent request per call for a signed-in user: rate limited per client IP like
  // registration (the `signup` throttler), on top of the per-user cap on stored requests.
  @Get('authorize')
  @UseGuards(ThrottlerGuard)
  @Throttle({ signup: { limit: MCP_AUTHORIZE_LIMIT, ttl: MCP_AUTHORIZE_WINDOW_MS } })
  async authorize(@Query() query: AuthorizeQuery, @Req() req: Request, @Res() res: Response) {
    // Before any lookup: per client IP, then per client_id from that IP.
    const retryAfter =
      this.oauth.rateLimits.take('authorizePerIp', mcpClientIp(req)) ||
      this.oauth.rateLimits.takeClient('authorizePerClient', query?.client_id, req)
    if (retryAfter > 0) return sendOAuthRateLimited(res, retryAfter)

    const siteUrl = this.oauth.getSiteUrl()
    const mcpBase = this.oauth.getMcpBaseUrl(req)

    const checked = await this.checkAuthorizeRequest(query, mcpBase)
    if ('failure' in checked) {
      return sendClientCheckFailure(res, checked.failure)
    }
    const { client_id: clientId, redirect_uri: redirectUri, state, scope, org: orgId } = query

    const session = await this.getSessionFromCookie(req)
    const userId = session?.userId

    if (!session || !userId) {
      return res.redirect(this.loginRedirectFor(query, siteUrl, mcpBase))
    }

    // A client authorized here gets a long-lived credential of its own. Under emulation that would
    // be a credential for the emulated user that outlives the emulation, so it is refused.
    if (session.isEmulating) {
      return res.status(403).json(EMULATION_REFUSED)
    }

    if (orgId && !(await this.oauth.validateOrgMembership(userId, orgId))) {
      return res.status(400).json({
        error: 'invalid_request',
        error_description: 'Not a member of that organization',
      })
    }

    let client
    try {
      client = await this.oauth.resolveClientForRedirect(clientId, redirectUri)
    } catch (err) {
      return sendClientCheckFailure(res, clientCheckFailure(err))
    }

    const pending = await this.oauth.createPendingAuthorization({
      userId,
      sessionId: session.sessionId ?? null,
      authGeneration: claimedAuthGeneration(session.authGeneration),
      clientId,
      clientName: client.clientName,
      redirectUri,
      state: state ?? null,
      codeChallenge: query.code_challenge,
      // An `admin:` scope is never granted through OAuth consent (0.4.0): dropped before it is
      // stored, so the consent page, the code and the token never carry it.
      scope: stripReservedScopes(scope),
      requestedOrganizationId: orgId ?? null,
      issuer: mcpBase,
      resource: checked.resource,
    })

    return res.redirect(siteUrlFor(siteUrl, 'mcp-connect', { request: pending.id }))
  }

  /**
   * Everything /authorize can check before it knows who is asking: required and single-valued
   * parameters, S256 PKCE, the RFC 8707 resource, and the client and redirect URI without a
   * network request (a metadata document is fetched only after sign-in). Returns the failure to
   * answer with, or the resource the token will be bound to.
   */
  private async checkAuthorizeRequest(
    query: AuthorizeQuery,
    mcpBase: string,
  ): Promise<{ failure: ClientCheckFailure } | { resource: string }> {
    const { client_id: clientId, redirect_uri: redirectUri, code_challenge: codeChallenge } = query

    if (!clientId || !redirectUri || !codeChallenge) {
      return invalidAuthorizeRequest({
        error: 'invalid_request',
        error_description: 'Missing required parameters',
      })
    }

    // A repeated query parameter arrives as an array; every parameter here must be a single value.
    if (Object.values(query).some(value => value !== undefined && typeof value !== 'string')) {
      return invalidAuthorizeRequest({
        error: 'invalid_request',
        error_description: 'Repeated parameters',
      })
    }

    // PKCE is mandatory for every client and only S256 is accepted. A missing method means
    // `plain` (RFC 7636 section 4.3), so it is refused too.
    if (!this.oauth.isAcceptablePkce(codeChallenge, query.code_challenge_method)) {
      return invalidAuthorizeRequest({
        error: 'invalid_request',
        error_description: 'code_challenge_method must be S256 with a valid code_challenge',
      })
    }

    const resource = this.oauth.resolveResource(query.resource, mcpBase)
    if (!resource) {
      return invalidAuthorizeRequest(INVALID_TARGET)
    }

    try {
      await this.oauth.precheckClient(clientId, redirectUri)
    } catch (err) {
      return { failure: clientCheckFailure(err) }
    }
    return { resource }
  }

  /** The login page, coming back to this same authorization request once signed in. */
  private loginRedirectFor(query: AuthorizeQuery, siteUrl: string, mcpBase: string): string {
    const optional: Record<string, string | undefined> = {
      state: query.state,
      scope: query.scope,
      org: query.org,
      resource: query.resource,
    }
    const authorizeParams = new URLSearchParams({
      client_id: query.client_id,
      redirect_uri: query.redirect_uri,
      code_challenge: query.code_challenge,
      code_challenge_method: PKCE_METHOD,
    })
    for (const [name, value] of Object.entries(optional)) {
      if (value) authorizeParams.set(name, value)
    }
    const authorizeUrl = new URL(`${mcpBase}/authorize`)
    authorizeUrl.search = authorizeParams.toString()
    return siteUrlFor(siteUrl, 'login', { redirect: authorizeUrl.toString() })
  }

  /**
   * What the consent page shows for a pending authorization, and the CSRF token its form must
   * send back. Called server-side by the web app with the browser's session cookie. Only the
   * session the request is bound to can read it, and CORS keeps other origins from reading it.
   */
  @Get('authorize/pending')
  async getPendingAuthorization(
    @Query('request') requestId: string | undefined,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store')

    const session = await this.getSessionFromCookie(req)
    if (!session) {
      return res
        .status(401)
        .json({ error: 'login_required', error_description: 'Sign in to continue' })
    }
    if (session.isEmulating) {
      return res.status(403).json(EMULATION_REFUSED)
    }

    const pending = requestId ? await this.oauth.getPendingAuthorization(requestId) : null
    if (!pending) {
      return res.status(404).json(EXPIRED_REQUEST)
    }
    if (!this.oauth.isPendingBoundTo(pending, session)) {
      return res.status(403).json(OTHER_SESSION)
    }

    const [account, organizations] = await Promise.all([
      this.oauth.getAccountSummary(pending.userId),
      this.oauth.listUserOrganizations(pending.userId),
    ])

    return res.json({
      request: pending.id,
      csrfToken: pending.csrfToken,
      expiresAt: pending.expiresAt.toISOString(),
      client: {
        name: pending.clientName,
        // Self-asserted on both paths: a DCR client named itself, and a Client ID Metadata
        // Document's name is whatever its author wrote (nothing checks the document's origin
        // against a trust list), so neither is shown as verified.
        verified: false,
      },
      redirectUri: pending.redirectUri,
      redirectHost: redirectHostOf(pending.redirectUri),
      account,
      organizations,
      selectedOrganizationId: pending.requestedOrganizationId,
    })
  }

  /**
   * The consent decision. Uses the pending record up whatever the outcome, then requires the
   * same session that made the request and the record's CSRF token. Deny answers the client with
   * `access_denied`; approve issues a single-use authorization code for the chosen organization.
   * Returns the URL to send the browser to rather than redirecting, because the web app's consent
   * page calls it server-side.
   */
  // Issues a code per approval: rate limited per signed-in user (per client IP without a session;
  // `oauthRateLimits.consentDecision` and `consentDecisionKey`). Not per IP: the web app's consent
  // page posts every user's decision from its own server, so an IP bucket would be shared by all
  // of them. The decision also needs the user's session, a CSRF token bound to it and a pending
  // request that is used up by the first attempt.
  @Post('authorize/decision')
  @HttpCode(200)
  async decideAuthorization(
    @Body() body: Record<string, unknown>,
    @Req() req: Request,
    @Res() res: Response,
  ) {
    res.setHeader('Cache-Control', 'no-store')

    // The session is read first, to key the limit, and checked below after the pending record is
    // taken, so a decision without a session still uses the record up.
    const session = await this.getSessionFromCookie(req)
    const retryAfter = this.oauth.rateLimits.take(
      'consentDecision',
      this.oauth.rateLimits.consentDecisionKey(req, session),
    )
    if (retryAfter > 0) return sendOAuthRateLimited(res, retryAfter)

    const requestId = typeof body?.['request'] === 'string' ? body['request'] : ''
    const pending = requestId ? await this.oauth.takePendingAuthorization(requestId) : null
    // A record with neither an issuer nor a resource (stored by an older version) cannot be bound
    // to this endpoint, so it is answered like an expired one and the client starts again.
    const binding = pending ? this.oauth.pendingBinding(pending) : null
    if (!pending || !binding) {
      return res.status(400).json(EXPIRED_REQUEST)
    }

    const refusal = this.decisionRefusal(session, pending, body['csrf_token'])
    if (refusal) return res.status(refusal.status).json(refusal.body)

    const decision = body['decision']
    if (decision === 'deny') {
      this.logger.log(`MCP OAuth consent denied by user ${pending.userId} for ${pending.clientId}`)
      return res.json({
        redirect_to: withParams(
          pending.redirectUri,
          { error: 'access_denied' },
          pending.state,
          binding.issuer,
        ),
      })
    }
    if (decision !== 'approve') {
      return res
        .status(400)
        .json({ error: 'invalid_request', error_description: 'decision must be approve or deny' })
    }

    const organizations = await this.oauth.listUserOrganizations(pending.userId)
    let organizationId: string | null = null
    if (organizations.length > 0) {
      const chosen = typeof body['organization_id'] === 'string' ? body['organization_id'] : ''
      if (!organizations.some(org => org.id === chosen)) {
        return res.status(400).json({
          error: 'invalid_request',
          error_description: 'Choose an organization you belong to',
        })
      }
      organizationId = chosen
    }

    const code = await this.oauth.createAuthCode({
      userId: pending.userId,
      authGeneration: pending.authGeneration,
      organizationId,
      clientId: pending.clientId,
      redirectUri: pending.redirectUri,
      codeChallenge: pending.codeChallenge,
      codeChallengeMethod: PKCE_METHOD,
      scope: pending.scope,
      resource: binding.resource,
    })
    this.logger.log(
      `MCP OAuth consent approved by user ${pending.userId} for ${pending.clientId} org=${organizationId}`,
    )

    return res.json({
      redirect_to: withParams(pending.redirectUri, { code }, pending.state, binding.issuer),
    })
  }

  /**
   * Why a decision on `pending` may not go ahead, or null: no session (401), an emulation session or
   * another session than the request's (403), or a missing or wrong CSRF token (403).
   */
  private decisionRefusal(
    session: McpSessionClaims | null,
    pending: PendingAuthorization,
    csrfToken: unknown,
  ): { status: number; body: Record<string, string> } | null {
    if (!session) {
      return {
        status: 401,
        body: { error: 'login_required', error_description: 'Sign in to continue' },
      }
    }
    if (session.isEmulating) return { status: 403, body: EMULATION_REFUSED }
    if (!this.oauth.isPendingBoundTo(pending, session)) return { status: 403, body: OTHER_SESSION }
    if (!this.oauth.isCsrfTokenValid(pending, csrfToken)) {
      return {
        status: 403,
        body: { error: 'access_denied', error_description: 'Invalid or missing CSRF token' },
      }
    }
    return null
  }

  /**
   * OAuth 2.0 Token Endpoint — exchanges auth code for an API token.
   *
   * The code is used up by the first attempt to redeem it, whether or not that attempt succeeds
   * (a wrong code_verifier, client_id or redirect_uri burns it too). Codes are single use (RFC 6749
   * section 4.1.2, OAuth 2.1 section 4.1.3), and an attempt that fails PKCE is exactly the attempt
   * of someone who intercepted the code: letting them retry would let them guess. The client starts
   * a new authorization.
   */
  // Rate limited per client IP and per client_id (`oauthRateLimits.tokenPerIp`/`tokenPerClient`)
  // before the code is looked at, so a limited request does not use the code up.
  @Post('token')
  @HttpCode(200)
  async token(@Body() body: Record<string, string>, @Res() res: Response, @Req() req?: Request) {
    // RFC 6749 section 5.1: a response that can carry a token must not be cached.
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Pragma', 'no-cache')
    const retryAfter =
      (req ? this.oauth.rateLimits.take('tokenPerIp', mcpClientIp(req)) : 0) ||
      this.oauth.rateLimits.takeClient('tokenPerClient', body?.['client_id'], req)
    if (retryAfter > 0) return sendOAuthRateLimited(res, retryAfter)

    const { grant_type, code, redirect_uri, code_verifier, client_id, resource } = body ?? {}

    if (grant_type !== 'authorization_code') {
      return res.status(400).json({ error: 'unsupported_grant_type' })
    }

    if (!code || !code_verifier || !client_id) {
      return res
        .status(400)
        .json({ error: 'invalid_request', error_description: 'Missing required parameters' })
    }

    // The client's name is looked up (a registration read, or a metadata document that may be
    // fetched) before the code is used up, and only for a code that exists and was issued to this
    // client_id, so a slow or failed lookup can neither burn the code nor fail after it is spent,
    // and an unknown code never causes an outbound fetch.
    const peeked = await this.oauth.findAuthCode(code)
    const client =
      peeked && peeked.clientId === client_id
        ? await this.oauth.describeTokenClient(peeked.clientId)
        : null
    const authCode = await this.oauth.consumeAuthCode(code)
    if (!authCode) {
      return res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Invalid or expired authorization code',
      })
    }

    if (authCode.clientId !== client_id) {
      return res.status(400).json({ error: 'invalid_client' })
    }

    if (authCode.redirectUri !== redirect_uri) {
      return res
        .status(400)
        .json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' })
    }

    if (
      !this.oauth.verifyPkce(code_verifier, authCode.codeChallenge, authCode.codeChallengeMethod)
    ) {
      return res
        .status(400)
        .json({ error: 'invalid_grant', error_description: 'PKCE verification failed' })
    }

    // RFC 8707: a resource named here must be the one the code was issued for. A code stored
    // without one is bound to this endpoint (see McpOAuthService.codeResource), never left unbound.
    const boundResource = this.oauth.codeResource(authCode, req)
    if (resource && this.oauth.resolveResource(resource, boundResource) !== boundResource) {
      return res.status(400).json(INVALID_TARGET)
    }

    // The same rule JwtStrategy applies: a deactivated account gets no new token, even from a code
    // issued before it was deactivated.
    if (!(await this.oauth.isUserActive(authCode.userId))) {
      return res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Invalid or expired authorization code',
      })
    }

    // Membership is checked again here: the user may have left (or been removed from) the
    // organization between approving and the exchange, and the token would carry its access.
    if (
      authCode.organizationId &&
      !(await this.oauth.validateOrgMembership(authCode.userId, authCode.organizationId))
    ) {
      return res.status(400).json({
        error: 'invalid_grant',
        error_description: 'Organization access has been revoked',
      })
    }

    await this.oauth.touchClient(authCode.clientId)
    // A code issued to this client_id (checked above), so `client` was looked up for it; the
    // fallback only covers a code that appeared between the look and the take.
    const tokenClient = client ?? {
      clientId: authCode.clientId,
      clientName: authCode.clientId,
      kind: 'registered' as const,
    }
    // Dropped again here, for a code stored before 0.4.0 (or by a store that kept it).
    const scope = stripReservedScopes(authCode.scope)
    const { token: accessToken, expiresAt } = await this.oauth.createAccessToken(
      authCode.userId,
      authCode.organizationId,
      authCode.authGeneration,
      boundResource,
      { client: tokenClient, scope },
    )
    this.logger.log(
      `MCP OAuth token issued for user ${authCode.userId} org=${authCode.organizationId}`,
    )

    return res.json({
      access_token: accessToken,
      token_type: 'bearer',
      // Without this a finite credential reads to the client as a surprise 401.
      expires_in: Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1000)),
      scope,
    })
  }

  /**
   * The verified, still-current session from the session cookie, or null. With several same-name
   * session cookies (host-only and parent-domain, say) the host orders them newest first and the
   * first that verifies and is still current wins (McpOAuthService.getSession).
   */
  private async getSessionFromCookie(req: Request): Promise<McpSessionClaims | null> {
    return this.oauth.getSession(req)
  }

  private buildMetadata(req: Request) {
    return this.oauth.buildAuthorizationServerMetadata(req)
  }
}
