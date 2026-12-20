import { Controller, All, Inject, Req, Res, Logger, OnModuleDestroy } from '@nestjs/common'
import { Request, Response } from 'express'
import {
  createMcpHandler,
  isLegacyRequest,
  type AuthInfo,
  type McpHttpHandler,
  type McpRequestContext,
  type McpServer,
} from '@modelcontextprotocol/server'
import { McpServerFactory } from './mcp-server.factory'
import {
  isMcpCallerDenial,
  McpAuthContext,
  resolveMcpCaller,
  type McpCallerDenial,
  type McpCallerResolution,
} from './mcp-auth'
import {
  InvalidJsonRpcBodyError,
  JsonRequestTransport,
  McpResponseTimeoutError,
  sendWebResponse,
  toWebRequest,
} from './mcp-transport'
import { mcpPublicOrigin } from './mcp-resource'
import { mcpResourceMetadataUrl } from './mcp-protected-resource'
import { isMcpOutage, MCP_OUTAGE_RETRY_AFTER_SECONDS } from './mcp-outage'
import { McpRateLimiter } from './mcp-rate-limit'
import { MCP_MODULE_OPTIONS, type McpAnyModuleOptions } from './mcp-options'

/** The `realm` of the `401` challenge when the options name none. */
export const DEFAULT_MCP_REALM = 'MCP'

/** The largest request body served when the options name no `maxBodyBytes`: 1 MB. */
export const DEFAULT_MCP_MAX_BODY_BYTES = 1024 * 1024

/**
 * The request body's size in bytes: its declared Content-Length, or, for a body sent without one
 * (chunked), the size of the parsed body serialised again.
 */
function requestBodyBytes(req: Request): number {
  const declared = Number(req.headers?.['content-length'])
  if (Number.isFinite(declared) && declared >= 0) return declared
  return req.body === undefined ? 0 : Buffer.byteLength(JSON.stringify(req.body) ?? '', 'utf8')
}

/** A positive whole number from the options, or undefined for unset or unusable. */
function positiveInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : undefined
}

/** Key under `AuthInfo.extra` that carries the caller into the per-request server factory. */
const MCP_AUTH_EXTRA_KEY = 'nestledMcpAuth'

/** Key under `AuthInfo.extra` for the object the server factory reports its failure in. */
const MCP_FAILURE_EXTRA_KEY = 'nestledMcpFailure'

/** The bearer credential on the request (`Authorization: Bearer <token>`), or ''. */
function bearerToken(req: Request): string {
  const header = (req.headers?.authorization ?? '').trimStart()
  const scheme = /^bearer\s+/i.exec(header)
  return scheme ? header.slice(scheme[0].length).trim() : ''
}

/** A challenge parameter's value as an RFC 7235 quoted string. */
function quoted(value: string): string {
  return `"${value.replace(/["\\]/g, String.raw`\$&`)}"`
}

/**
 * The MCP endpoint. Every POST is served by a server built for that request and caller, and closed
 * when it has answered: no sessions, no `Mcp-Session-Id`, no long-lived connections, so any API
 * instance can answer any request and nothing is lost when one restarts.
 *
 * Two protocol eras share the endpoint:
 *
 * - 2026-07-28 requests (they carry the per-request `_meta` envelope) go to the v2 SDK's
 *   `createMcpHandler`, which implements `server/discover`, per-request version negotiation, the
 *   `Mcp-Method`/`Mcp-Name` header checks, `resultType` and the cache fields. It answers with one
 *   JSON body (`responseMode: 'json'`) and refuses `subscriptions/listen` (`maxSubscriptions: 0`),
 *   so no response is ever a held-open stream.
 * - 2025-era requests (`initialize`, then plain JSON-RPC) keep the behaviour existing clients
 *   already depend on, through {@link JsonRequestTransport}.
 */
// Authenticates via the MCP bearer token, not a session. The app marks it public for its own
// guards through `classDecorators` (see McpModule).
@Controller('mcp')
export class McpController implements OnModuleDestroy {
  private readonly logger = new Logger(McpController.name)
  private readonly modernHandler: McpHttpHandler
  private readonly maxBodyBytes: number
  private readonly rateLimiter: McpRateLimiter | null

  constructor(
    private readonly factory: McpServerFactory,
    @Inject(MCP_MODULE_OPTIONS) private readonly options: McpAnyModuleOptions,
  ) {
    this.maxBodyBytes = positiveInteger(options.maxBodyBytes) ?? DEFAULT_MCP_MAX_BODY_BYTES
    const perMinute = positiveInteger(options.rateLimitPerMinute)
    this.rateLimiter = perMinute ? new McpRateLimiter(perMinute) : null
    this.modernHandler = createMcpHandler((ctx: McpRequestContext) => this.buildModernServer(ctx), {
      legacy: 'reject',
      responseMode: 'json',
      maxSubscriptions: 0,
      onerror: err => this.logger.debug(`MCP request rejected: ${err.message}`),
    })
  }

  /** See McpOAuthService.getMcpBaseUrl: `resolveBaseUrl` when given, else the request's origin. */
  private publicOrigin(req: Request): string {
    return mcpPublicOrigin(req, this.options.resolveBaseUrl)
  }

  async onModuleDestroy() {
    await this.modernHandler.close()
  }

  @All()
  async handle(@Req() req: Request, @Res() res: Response) {
    const method = req.method.toUpperCase()

    if (method === 'DELETE') {
      res.status(200).json({ ok: true })
      return
    }

    if (method !== 'POST') {
      res.status(405).header('Allow', 'POST, DELETE').json({ error: 'Method not allowed' })
      return
    }

    // The app's trusted origin when it supplies `resolveBaseUrl` (a forged Host cannot change the
    // challenge or the URL the SDK sees); otherwise the origin the request arrived at, which may be
    // unparseable and is checked where the URL is built below.
    const origin = this.publicOrigin(req)
    let resolved: McpCallerResolution<McpAuthContext>
    try {
      resolved = await this.resolveCaller(req)
    } catch (err) {
      // Only an outage is answered here; any other failure stays with the app's exception filters.
      if (!isMcpOutage(err)) throw err
      this.handleRequestError(err, res)
      return
    }
    const resourceMetadataUrl = mcpResourceMetadataUrl(
      origin,
      this.options.protectedResourceMetadata?.location,
    )
    if (isMcpCallerDenial(resolved)) {
      this.sendForbidden(res, resolved, resourceMetadataUrl)
      return
    }
    const auth: McpAuthContext | null = resolved
    if (!auth) {
      this.sendUnauthorized(req, res, resourceMetadataUrl)
      return
    }

    if (requestBodyBytes(req) > this.maxBodyBytes) {
      res.status(413).json({
        error: 'Payload Too Large',
        message: `The request body is over ${this.maxBodyBytes} bytes`,
      })
      return
    }

    const retryAfter = this.rateLimiter?.take(auth.userId) ?? 0
    if (retryAfter > 0) {
      res
        .status(429)
        .header('Retry-After', String(retryAfter))
        .json({
          error: 'Too Many Requests',
          message: `Over ${this.options.rateLimitPerMinute} MCP requests a minute`,
        })
      return
    }

    // Neither era can serve a body that is not a JSON-RPC message or batch (a non-JSON body leaves
    // the parser's `req.body` unset): answer it as a bad request rather than building a server.
    if (!req.body || typeof req.body !== 'object') {
      this.handleRequestError(new InvalidJsonRpcBodyError(), res)
      return
    }

    let webRequest: globalThis.Request
    try {
      webRequest = toWebRequest(req, origin)
    } catch {
      // A Host or X-Forwarded-Host that cannot form a URL (spaces, a bad port, ...).
      res.status(400).json({ error: 'Bad Request', message: 'Invalid request host' })
      return
    }

    try {
      if (await isLegacyRequest(webRequest, req.body)) {
        await this.handleLegacy(req, res, auth)
        return
      }

      const failure: { error?: unknown } = {}
      const authInfo: AuthInfo = {
        token: bearerToken(req),
        clientId: auth.userId,
        scopes: [],
        extra: { [MCP_AUTH_EXTRA_KEY]: auth, [MCP_FAILURE_EXTRA_KEY]: failure },
      }
      const webResponse = await this.modernHandler.fetch(webRequest, {
        authInfo,
        parsedBody: req.body,
      })
      // The SDK answers 500 whatever the server factory threw, so an outage is picked up here.
      if (isMcpOutage(failure.error)) {
        this.handleRequestError(failure.error, res)
        return
      }
      await sendWebResponse(webResponse, res)
    } catch (err) {
      this.handleRequestError(err, res)
    }
  }

  /**
   * RFC 6750 section 3.1: a valid token without the access the request needs is
   * `insufficient_scope` with a 403, not `invalid_token` with a 401, which would make the client
   * throw away a good token and authorize again, only to be refused again.
   */
  private sendForbidden(res: Response, denial: McpCallerDenial, resourceMetadataUrl: string): void {
    const realm = this.options.realm ?? DEFAULT_MCP_REALM
    res
      .status(403)
      .header(
        'WWW-Authenticate',
        `Bearer realm="${realm}", resource_metadata="${resourceMetadataUrl}", error="insufficient_scope"`,
      )
      .json({
        error: 'Forbidden',
        message: denial.reason ?? 'This credential cannot use the MCP endpoint.',
        ...(denial.code ? { code: denial.code } : {}),
      })
  }

  /**
   * The `401` challenge. A bearer token that authenticated no one (unknown, revoked or expired) is
   * named `invalid_token`, so the client re-authorizes instead of retrying it (RFC 6750 section
   * 3.1); with published scopes, `scope` says what to ask for (section 3).
   */
  private sendUnauthorized(req: Request, res: Response, resourceMetadataUrl: string): void {
    const realm = this.options.realm ?? DEFAULT_MCP_REALM
    const tokenError = bearerToken(req) ? ', error="invalid_token"' : ''
    const scopes = this.options.protectedResourceMetadata?.scopesSupported
    const scope = scopes?.length ? `, scope=${quoted(scopes.join(' '))}` : ''
    res
      .status(401)
      .header(
        'WWW-Authenticate',
        `Bearer realm="${realm}", resource_metadata="${resourceMetadataUrl}"${tokenError}${scope}`,
      )
      .json({
        error: 'Unauthorized',
        message: 'Authentication required. Use MCP OAuth or provide a Bearer API token.',
      })
  }

  /**
   * Who the request is for. With an external authorization server, its `verifyAccessToken` decides
   * for a request carrying a bearer token, and a request without one is nobody. Otherwise the
   * app's `resolveCaller` (default: what its bearer-token middleware put on the request).
   */
  private async resolveCaller(req: Request): Promise<McpCallerResolution<McpAuthContext>> {
    const external = this.options.externalAuthorizationServer
    let resolved: McpCallerResolution<McpAuthContext>
    if (external) {
      const token = bearerToken(req)
      resolved = token ? await external.verifyAccessToken(token, req) : null
    } else {
      resolved = await (this.options.resolveCaller ?? resolveMcpCaller)(req)
    }
    // A caller must name a user: anything else (a resolver that returned `{}`, `true`, or a
    // caller with an empty or non-string `userId`) authenticates nobody.
    if (isMcpCallerDenial(resolved)) return resolved
    const userId = (resolved as { userId?: unknown } | null)?.userId
    return typeof userId === 'string' && userId ? resolved : null
  }

  /** The caller rides in on `authInfo`; a request without it never reaches here (401 above). */
  private buildModernServer(ctx: McpRequestContext): McpServer {
    const auth = ctx.authInfo?.extra?.[MCP_AUTH_EXTRA_KEY] as McpAuthContext | undefined
    if (!auth)
      throw new Error('MCP request reached the server factory without an authenticated caller')
    try {
      return this.factory.create(auth)
    } catch (err) {
      const failure = ctx.authInfo?.extra?.[MCP_FAILURE_EXTRA_KEY] as
        { error?: unknown } | undefined
      if (failure) failure.error = err
      throw err
    }
  }

  private async handleLegacy(req: Request, res: Response, auth: McpAuthContext) {
    let server: McpServer | null = null
    const transport = new JsonRequestTransport()

    try {
      server = this.factory.create(auth)
      await server.connect(transport)
      const response = await transport.handleBody(req.body)
      if (response === null) {
        res.status(204).send()
      } else {
        res.status(200).header('Content-Type', 'application/json').json(response)
      }
    } catch (err) {
      this.handleRequestError(err, res)
    } finally {
      server?.close().catch(err => this.logger.error('MCP close error', err))
    }
  }

  /**
   * A malformed body is a 400, a server that did not answer in time a 504 carrying a JSON-RPC error
   * for each request (so the client sees which calls failed), an outage (see isMcpOutage) a 503 with
   * `Retry-After`, so the client tries again, and anything else a 500.
   */
  private handleRequestError(err: unknown, res: Response): void {
    if (res.headersSent) return
    if (err instanceof InvalidJsonRpcBodyError) {
      res.status(400).json({ error: 'Bad Request', message: err.message })
      return
    }
    if (err instanceof McpResponseTimeoutError) {
      this.logger.warn(err.message)
      res.status(504).header('Content-Type', 'application/json').json(err.responseBody)
      return
    }
    if (isMcpOutage(err)) {
      this.logger.error('MCP request failed: a dependency is unavailable', err)
      res
        .status(503)
        .header('Retry-After', String(MCP_OUTAGE_RETRY_AFTER_SECONDS))
        .json({ error: 'Service Unavailable', message: 'Temporarily unavailable. Try again.' })
      return
    }
    this.logger.error('MCP request handling error', err)
    res.status(500).json({ error: 'Internal server error' })
  }
}
