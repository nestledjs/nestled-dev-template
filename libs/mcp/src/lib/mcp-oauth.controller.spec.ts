import { createHash } from 'node:crypto'
import { McpOAuthController } from './mcp-oauth.controller'
import { McpOAuthService } from './mcp-oauth.service'
import { BadRequestException } from '@nestjs/common'
import { ClientMetadataError, ClientMetadataUnavailableError } from './mcp-client-metadata'
import { createSpecOptions } from '../testing/prisma-shaped-host'
import { InMemoryMcpOAuthRecordStore, mcpOAuthKey } from './mcp-oauth-store'
import type {
  McpModuleOptions,
  McpStoredAuthCode,
  McpStoredPendingAuthorization,
} from './mcp-options'
import { McpRegistrationError } from './mcp-registration'

// Obviously fake placeholders: the session "cookie" is never a real token, the JWT service is
// mocked to map it to claims.
const SESSION_COOKIE = 'fake-session'
const OTHER_SESSION_COOKIE = 'fake-other-session'
const VERIFIER = 'fake-pkce-verifier-for-tests-only-0000000000000'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const REDIRECT_URI = 'https://client.example.com/callback'
const MCP_BASE = 'https://api.example.com/api/mcp'
const CIMD_CLIENT_ID = 'https://client.example.com/oauth/client.json'

/** The McpOAuthClient table, in memory: what DCR registrations are stored in. */
function createClientTable() {
  const rows = new Map<string, { id: string; clientName: string; redirectUris: string[] }>()
  return {
    rows,
    create: jest.fn(async ({ data }: any) => {
      rows.set(data.id, {
        id: data.id,
        clientName: data.clientName,
        redirectUris: data.redirectUris,
      })
      return rows.get(data.id)
    }),
    findUnique: jest.fn(async ({ where }: any) => rows.get(where.id) ?? null),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const row = rows.get(where.id)
      if (row) Object.assign(row, data)
      return { count: row ? 1 : 0 }
    }),
    deleteMany: jest.fn(async () => ({ count: 0 })),
  }
}

type Claims = {
  userId: string
  sessionId?: string
  authGeneration?: number
  isEmulating?: boolean
  originalAdminId?: string
}

describe('McpOAuthController', () => {
  let controller: McpOAuthController
  let oauth: McpOAuthService
  let data: any
  let apiTokens: { generateApiToken: jest.Mock }
  let jwtService: { verify: jest.Mock }
  let sessions: Record<string, Claims>
  let memberships: Array<{ organization: { id: string; name: string } }>
  let clientId: string
  let siteUrl: string

  const createResponse = () => {
    const res: any = {
      status: jest.fn(() => res),
      json: jest.fn(() => res),
      redirect: jest.fn(() => res),
      setHeader: jest.fn(() => res),
    }
    return res
  }

  const requestWith = (cookie?: string) =>
    ({
      cookies: cookie ? { __session: cookie } : {},
      protocol: 'https',
      get: (name: string) => (name === 'host' ? 'api.example.com' : undefined),
    }) as any

  const authorizeQuery = (overrides: Record<string, string | undefined> = {}) =>
    ({
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      code_challenge: CHALLENGE,
      code_challenge_method: 'S256',
      state: 'state-123',
      ...overrides,
    }) as any

  /** Runs /authorize for the signed-in session and returns the pending request id it created. */
  async function startAuthorization(cookie = SESSION_COOKIE, overrides = {}): Promise<string> {
    const res = createResponse()
    await controller.authorize(authorizeQuery(overrides), requestWith(cookie), res)
    const location = res.redirect.mock.calls[0]?.[0] as string
    expect(location).toMatch(/^https:\/\/app\.example\.com\/mcp-connect\?request=/)
    return new URL(location).searchParams.get('request') as string
  }

  async function readPending(requestId: string, cookie = SESSION_COOKIE) {
    const res = createResponse()
    await controller.getPendingAuthorization(requestId, requestWith(cookie), res)
    return res
  }

  async function decide(body: Record<string, unknown>, cookie = SESSION_COOKIE) {
    const res = createResponse()
    await controller.decideAuthorization(body, requestWith(cookie), res)
    return res
  }

  beforeEach(async () => {
    siteUrl = 'https://app.example.com'
    sessions = {
      [SESSION_COOKIE]: { userId: 'user-123', sessionId: 'session-1', authGeneration: 3 },
      [OTHER_SESSION_COOKIE]: { userId: 'user-123', sessionId: 'session-2', authGeneration: 3 },
    }
    memberships = [{ organization: { id: 'org-123', name: 'Acme' } }]
    data = {
      user: {
        findUnique: jest.fn(({ select }: any) =>
          select.emails
            ? { firstName: 'Ada', lastName: 'Lovelace', emails: [{ email: 'ada@example.com' }] }
            : { id: 'user-123', authGeneration: 3 },
        ),
      },
      userSession: {
        findUnique: jest.fn().mockResolvedValue({ isValid: true, userId: 'user-123' }),
      },
      mcpOAuthClient: createClientTable(),
      organizationMember: {
        findMany: jest.fn(async () => memberships),
        findFirst: jest.fn(async ({ where }: any) =>
          memberships.some(m => m.organization.id === where.organizationId) ? { id: 'm-1' } : null,
        ),
      },
    }
    apiTokens = { generateApiToken: jest.fn().mockResolvedValue({ token: 'fake-api-token' }) }
    const config = {
      get: jest.fn((key: string) => (key === 'siteUrl' ? siteUrl : undefined)),
    }
    jwtService = {
      verify: jest.fn((token: string) => {
        const claims = sessions[token]
        if (!claims) throw new Error('invalid token')
        return claims
      }),
    }
    oauth = new McpOAuthService(createSpecOptions({ data, apiTokens, jwtService, config }))
    controller = new McpOAuthController(oauth)
    clientId = (await oauth.registerClient('Some MCP Client', [REDIRECT_URI])).clientId
  })

  describe('discovery and registration', () => {
    it('returns OAuth metadata and protected resource metadata', () => {
      const req = requestWith()
      expect(controller.getOidcConfig(req)).toEqual(
        expect.objectContaining({
          issuer: 'https://api.example.com/api/mcp',
          authorization_endpoint: 'https://api.example.com/api/mcp/authorize',
          token_endpoint: 'https://api.example.com/api/mcp/token',
          code_challenge_methods_supported: ['S256'],
        }),
      )
      expect(controller.getOAuthServerMetadata(req)).toEqual(
        expect.objectContaining({
          registration_endpoint: 'https://api.example.com/api/mcp/register',
        }),
      )
      expect(controller.getProtectedResourceMetadata(req)).toEqual({
        resource: 'https://api.example.com/api/mcp',
        authorization_servers: ['https://api.example.com/api/mcp'],
        bearer_methods_supported: ['header'],
      })
      expect(controller.getJwks()).toEqual({ keys: [] })
    })

    it('registers dynamic clients with defaults', async () => {
      // #64: a registration must name at least one acceptable redirect URI.
      const result = await controller.register({ redirect_uris: [REDIRECT_URI] })
      expect(result).toEqual(
        expect.objectContaining({
          client_name: 'MCP Client',
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: 'none',
        }),
      )
    })

    it('stores registrations, so another instance (or a restart) still knows the client', async () => {
      const result = await controller.register({
        client_name: 'Desktop Client',
        redirect_uris: ['http://127.0.0.1:33418/callback'],
      })

      expect(data.mcpOAuthClient.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: {
            id: result.client_id,
            clientName: 'Desktop Client',
            redirectUris: ['http://127.0.0.1:33418/callback'],
          },
        }),
      )
      const otherInstance = new McpOAuthService(
        createSpecOptions({ data, apiTokens, config: { get: jest.fn() } }),
      )
      await expect(otherInstance.getClient(result.client_id)).resolves.toEqual({
        clientId: result.client_id,
        clientName: 'Desktop Client',
        redirectUris: ['http://127.0.0.1:33418/callback'],
      })
    })

    it.each([
      ['no redirect_uris', {}],
      ['an empty list', { redirect_uris: [] }],
      ['plain http to a remote host', { redirect_uris: ['http://client.example.com/cb'] }],
      ['a script scheme', { redirect_uris: ['javascript:alert(1)'] }],
      [
        'too many redirect URIs',
        { redirect_uris: Array.from({ length: 11 }, (_, i) => `https://c.example.com/${i}`) },
      ],
    ])('refuses a registration with %s as invalid_redirect_uri', async (_label, body) => {
      const error = await controller.register(body).catch(err => err)
      expect(error).toBeInstanceOf(BadRequestException)
      expect((error as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
      expect(data.mcpOAuthClient.create).toHaveBeenCalledTimes(1) // only the beforeEach client
    })

    it('advertises CIMD, RFC 9207 iss and keeps the DCR endpoint', () => {
      expect(controller.getOAuthServerMetadata(requestWith())).toEqual(
        expect.objectContaining({
          client_id_metadata_document_supported: true,
          authorization_response_iss_parameter_supported: true,
          registration_endpoint: `${MCP_BASE}/register`,
        }),
      )
    })
  })

  describe('authorize', () => {
    it('rejects requests with missing required parameters', async () => {
      const res = createResponse()
      await controller.authorize({ client_id: clientId } as any, requestWith(SESSION_COOKIE), res)
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_request' }))
    })

    it.each([
      ['plain', { code_challenge_method: 'plain', code_challenge: VERIFIER }],
      ['a missing code_challenge_method', { code_challenge_method: undefined }],
      ['a missing code_challenge', { code_challenge: undefined }],
      ['a malformed code_challenge', { code_challenge: 'short' }],
    ])('rejects PKCE with %s as invalid_request', async (_label, overrides) => {
      const res = createResponse()
      await controller.authorize(authorizeQuery(overrides), requestWith(SESSION_COOKIE), res)
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_request' }))
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('rejects a repeated parameter', async () => {
      const res = createResponse()
      await controller.authorize(
        authorizeQuery({ redirect_uri: [REDIRECT_URI, 'https://evil.example.com/cb'] as any }),
        requestWith(SESSION_COOKIE),
        res,
      )
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('rejects an unknown client', async () => {
      const res = createResponse()
      await controller.authorize(
        authorizeQuery({ client_id: 'unknown' }),
        requestWith(SESSION_COOKIE),
        res,
      )
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_client' }))
    })

    it('rejects a redirect_uri with a script scheme', async () => {
      const res = createResponse()
      await controller.authorize(
        authorizeQuery({ redirect_uri: 'javascript:alert(1)' }),
        requestWith(SESSION_COOKIE),
        res,
      )
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('redirects unauthenticated users to login with the authorize URL', async () => {
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(), res)
      const location = res.redirect.mock.calls[0][0] as string
      expect(location).toContain('https://app.example.com/login?redirect=')
      const back = new URL(new URL(location).searchParams.get('redirect') as string)
      expect(back.searchParams.get('code_challenge_method')).toBe('S256')
      expect(back.searchParams.get('state')).toBe('state-123')
    })

    it('sends the user to login when the cookie session is no longer current', async () => {
      data.userSession.findUnique.mockResolvedValue({ isValid: false, userId: 'user-123' })
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('https://app.example.com/login?redirect='),
      )
    })

    it('accepts only a session-bound token: one without a sessionId is sent to login', async () => {
      // Verifies and is current (right user, right generation), but names no session: not a
      // revocable sign-in, so it cannot authorize a client.
      sessions['fake-sessionless'] = { userId: 'user-123', authGeneration: 3 }
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith('fake-sessionless'), res)
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('https://app.example.com/login?redirect='),
      )

      const requestId = await startAuthorization()
      expect((await readPending(requestId, 'fake-sessionless')).status).toHaveBeenCalledWith(401)
      const decided = await decide(
        { request: requestId, csrf_token: 'x', decision: 'approve' },
        'fake-sessionless',
      )
      expect(decided.status).toHaveBeenCalledWith(401)
    })

    it('sends a deactivated user to login rather than authorizing from their session', async () => {
      data.user.findUnique.mockImplementation(({ select }: any) =>
        select.emails ? null : { id: 'user-123', authGeneration: 3, isActive: false },
      )
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('https://app.example.com/login?redirect='),
      )
    })

    it.each([
      ['the forged cookie comes first', `__session=fake-forged; __session=${SESSION_COOKIE}`],
      ['the forged cookie comes last', `__session=${SESSION_COOKIE}; __session=fake-forged`],
    ])(
      'uses the session cookie that verifies when a forged duplicate is present (%s)',
      async (_label, cookieHeader) => {
        // `fake-forged` does not verify (the mocked JwtService knows no claims for it). Whatever
        // its position or claimed age, the genuine session is the one /authorize acts on.
        const req = {
          ...requestWith(),
          cookies: { __session: 'fake-forged' },
          headers: { cookie: cookieHeader },
        }
        const res = createResponse()
        await controller.authorize(authorizeQuery(), req, res)
        expect(res.redirect).toHaveBeenCalledWith(
          expect.stringMatching(/^https:\/\/app\.example\.com\/mcp-connect\?request=/),
        )
        expect(jwtService.verify).toHaveBeenCalledWith(SESSION_COOKIE)
      },
    )

    it('skips a genuine but revoked duplicate in favour of the current session', async () => {
      data.userSession.findUnique.mockImplementation(async ({ where }: any) =>
        where.id === 'session-2'
          ? { isValid: false, userId: 'user-123' }
          : { isValid: true, userId: 'user-123' },
      )
      const req = {
        ...requestWith(),
        // Neither placeholder is a JWT, so the later value is tried first: the revoked one.
        headers: { cookie: `__session=${SESSION_COOKIE}; __session=${OTHER_SESSION_COOKIE}` },
      }
      const res = createResponse()
      await controller.authorize(authorizeQuery(), req, res)
      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringMatching(/^https:\/\/app\.example\.com\/mcp-connect\?request=/),
      )
      expect(jwtService.verify).toHaveBeenCalledWith(OTHER_SESSION_COOKIE)
    })

    it('refuses to authorize a client from an emulation session', async () => {
      sessions[SESSION_COOKIE] = {
        userId: 'user-123',
        sessionId: 'emulation-session',
        isEmulating: true,
        originalAdminId: 'admin-1',
      }
      // The emulation session itself is current; what is refused is authorizing from it.
      jest.spyOn(oauth, 'isSessionTokenCurrent').mockResolvedValue(true)
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'access_denied' }))
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('rejects an org= the user does not belong to', async () => {
      const res = createResponse()
      await controller.authorize(
        authorizeQuery({ org: 'org-other' }),
        requestWith(SESSION_COOKIE),
        res,
      )
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it.each([
      ['single-organization', [{ organization: { id: 'org-123', name: 'Acme' } }]],
      [
        'multi-organization',
        [
          { organization: { id: 'org-123', name: 'Acme' } },
          { organization: { id: 'org-456', name: 'Globex' } },
        ],
      ],
      ['organization-less', []],
    ])('issues no code to a %s user without approval', async (_label, orgs) => {
      memberships = orgs
      const createAuthCode = jest.spyOn(oauth, 'createAuthCode')
      const res = createResponse()

      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)

      expect(createAuthCode).not.toHaveBeenCalled()
      const location = res.redirect.mock.calls[0][0] as string
      expect(location).toMatch(/^https:\/\/app\.example\.com\/mcp-connect\?request=[\w-]{43}$/)
      expect(location).not.toContain(REDIRECT_URI)
      expect(location).not.toContain('code=')
    })
  })

  describe('pending authorization details', () => {
    it('shows the client as unverified, the redirect host, the account and the organizations', async () => {
      const requestId = await startAuthorization(SESSION_COOKIE, { org: 'org-123' })
      const res = await readPending(requestId)

      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          request: requestId,
          csrfToken: expect.any(String),
          client: { name: 'Some MCP Client', verified: false },
          redirectUri: REDIRECT_URI,
          redirectHost: 'client.example.com',
          account: { name: 'Ada Lovelace', email: 'ada@example.com' },
          organizations: [{ id: 'org-123', name: 'Acme' }],
          selectedOrganizationId: 'org-123',
        }),
      )
    })

    it('requires a session', async () => {
      const requestId = await startAuthorization()
      const res = await readPending(requestId, '')
      expect(res.status).toHaveBeenCalledWith(401)
    })

    it('is not shown to a different session of the same user', async () => {
      const requestId = await startAuthorization()
      const res = await readPending(requestId, OTHER_SESSION_COOKIE)
      expect(res.status).toHaveBeenCalledWith(403)
      expect(res.json).not.toHaveBeenCalledWith(
        expect.objectContaining({ csrfToken: expect.anything() }),
      )
    })

    it('answers 404 for an unknown or expired request', async () => {
      expect((await readPending('no-such-request')).status).toHaveBeenCalledWith(404)

      const requestId = await startAuthorization()
      const later = Date.now() + oauth.PENDING_TTL_MS + 1000
      const now = jest.spyOn(Date, 'now').mockReturnValue(later)
      try {
        expect((await readPending(requestId)).status).toHaveBeenCalledWith(404)
      } finally {
        now.mockRestore()
      }
    })
  })

  describe('decision', () => {
    async function pendingWithCsrf(cookie = SESSION_COOKIE) {
      const requestId = await startAuthorization(cookie)
      const res = await readPending(requestId, cookie)
      return { requestId, csrfToken: res.json.mock.calls[0][0].csrfToken as string }
    }

    it('redirects a denial with access_denied and the state', async () => {
      const createAuthCode = jest.spyOn(oauth, 'createAuthCode')
      const { requestId, csrfToken } = await pendingWithCsrf()

      const res = await decide({ request: requestId, csrf_token: csrfToken, decision: 'deny' })

      expect(createAuthCode).not.toHaveBeenCalled()
      expect(res.json).toHaveBeenCalledWith({
        // #64: RFC 9207 iss on denials too.
        redirect_to: `${REDIRECT_URI}?error=access_denied&iss=${encodeURIComponent(MCP_BASE)}&state=state-123`,
      })
    })

    it('rejects approval without a pending record', async () => {
      const res = await decide({ request: 'no-such-request', csrf_token: 'x', decision: 'approve' })
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).not.toHaveBeenCalledWith(
        expect.objectContaining({ redirect_to: expect.anything() }),
      )
    })

    it.each([
      ['a missing CSRF token', undefined],
      ['a wrong CSRF token', 'fake-wrong-csrf-token'],
    ])('rejects approval with %s', async (_label, csrf) => {
      const createAuthCode = jest.spyOn(oauth, 'createAuthCode')
      const { requestId } = await pendingWithCsrf()

      const res = await decide({
        request: requestId,
        csrf_token: csrf,
        decision: 'approve',
        organization_id: 'org-123',
      })

      expect(res.status).toHaveBeenCalledWith(403)
      expect(createAuthCode).not.toHaveBeenCalled()
    })

    it('rejects approval without a session', async () => {
      const createAuthCode = jest.spyOn(oauth, 'createAuthCode')
      const { requestId, csrfToken } = await pendingWithCsrf()

      const res = await decide(
        {
          request: requestId,
          csrf_token: csrfToken,
          decision: 'approve',
          organization_id: 'org-123',
        },
        '',
      )

      expect(res.status).toHaveBeenCalledWith(401)
      expect(createAuthCode).not.toHaveBeenCalled()
    })

    it('rejects approval from a session other than the one that made the request', async () => {
      const createAuthCode = jest.spyOn(oauth, 'createAuthCode')
      const { requestId, csrfToken } = await pendingWithCsrf()

      const res = await decide(
        {
          request: requestId,
          csrf_token: csrfToken,
          decision: 'approve',
          organization_id: 'org-123',
        },
        OTHER_SESSION_COOKIE,
      )

      expect(res.status).toHaveBeenCalledWith(403)
      expect(createAuthCode).not.toHaveBeenCalled()
    })

    it('rejects approval from an emulation session', async () => {
      const { requestId, csrfToken } = await pendingWithCsrf()
      sessions[SESSION_COOKIE] = {
        ...sessions[SESSION_COOKIE],
        isEmulating: true,
        originalAdminId: 'admin-1',
      }
      jest.spyOn(oauth, 'isSessionTokenCurrent').mockResolvedValue(true)

      const res = await decide({ request: requestId, csrf_token: csrfToken, decision: 'approve' })

      expect(res.status).toHaveBeenCalledWith(403)
    })

    it('cannot be replayed', async () => {
      const { requestId, csrfToken } = await pendingWithCsrf()
      const body = {
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: 'org-123',
      }

      const first = await decide(body)
      expect(first.json).toHaveBeenCalledWith({ redirect_to: expect.stringContaining('code=') })

      const second = await decide(body)
      expect(second.status).toHaveBeenCalledWith(400)
      expect(second.json).not.toHaveBeenCalledWith(
        expect.objectContaining({ redirect_to: expect.anything() }),
      )
    })

    it('is used up by a failed attempt, so a guessed CSRF token cannot be retried', async () => {
      const { requestId, csrfToken } = await pendingWithCsrf()
      await decide({ request: requestId, csrf_token: 'fake-guess', decision: 'approve' })

      const res = await decide({
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: 'org-123',
      })

      expect(res.status).toHaveBeenCalledWith(400)
    })

    it('rejects an organization the user does not belong to', async () => {
      const createAuthCode = jest.spyOn(oauth, 'createAuthCode')
      const { requestId, csrfToken } = await pendingWithCsrf()

      const res = await decide({
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: 'org-other',
      })

      expect(res.status).toHaveBeenCalledWith(400)
      expect(createAuthCode).not.toHaveBeenCalled()
    })

    it('rejects an unknown decision', async () => {
      const { requestId, csrfToken } = await pendingWithCsrf()
      const res = await decide({ request: requestId, csrf_token: csrfToken, decision: 'yes' })
      expect(res.status).toHaveBeenCalledWith(400)
    })
  })

  describe('full flow', () => {
    async function approveAndExchange(organizationId: string | undefined) {
      const requestId = await startAuthorization()
      const pending = await readPending(requestId)
      const { csrfToken } = pending.json.mock.calls[0][0]

      const decision = await decide({
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: organizationId,
      })
      const redirectTo = new URL(decision.json.mock.calls[0][0].redirect_to)
      expect(`${redirectTo.origin}${redirectTo.pathname}`).toBe(REDIRECT_URI)
      expect(redirectTo.searchParams.get('state')).toBe('state-123')
      const code = redirectTo.searchParams.get('code') as string
      expect(code).toBeTruthy()

      const tokenRes = createResponse()
      await controller.token(
        {
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        },
        tokenRes,
      )
      return tokenRes
    }

    it('issues a code on approval and exchanges it for a token', async () => {
      const tokenRes = await approveAndExchange('org-123')

      expect(apiTokens.generateApiToken).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ organizationId: 'org-123' }),
        3,
        { resource: MCP_BASE },
      )
      expect(tokenRes.json).toHaveBeenCalledWith({
        access_token: 'fake-api-token',
        token_type: 'bearer',
        // 90 days, the default lifetime, give or take the second the exchange took.
        expires_in: expect.any(Number),
        scope: 'openid',
      })
      const { expires_in: expiresIn } = tokenRes.json.mock.calls[0][0]
      expect(Math.abs(expiresIn - 90 * 24 * 60 * 60)).toBeLessThanOrEqual(1)
      const { expiresAt } = apiTokens.generateApiToken.mock.calls[0][1]
      expect(Math.abs(expiresAt.getTime() - Date.now() - expiresIn * 1000)).toBeLessThan(2000)
    })

    it('issues no token when the user was deactivated after the code was issued', async () => {
      const requestId = await startAuthorization()
      const pending = await readPending(requestId)
      const { csrfToken } = pending.json.mock.calls[0][0]
      const decision = await decide({
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: 'org-123',
      })
      const code = new URL(decision.json.mock.calls[0][0].redirect_to).searchParams.get('code')

      data.user.findUnique.mockImplementation(({ select }: any) =>
        select.isActive && !select.authGeneration ? { isActive: false } : null,
      )
      const tokenRes = createResponse()
      await controller.token(
        {
          grant_type: 'authorization_code',
          code: code as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        },
        tokenRes,
      )

      expect(tokenRes.status).toHaveBeenCalledWith(400)
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_grant' }),
      )
      expect(apiTokens.generateApiToken).not.toHaveBeenCalled()
    })

    it('issues no token when the user left the organization after the code was issued', async () => {
      const requestId = await startAuthorization()
      const { csrfToken } = (await readPending(requestId)).json.mock.calls[0][0]
      const decision = await decide({
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: 'org-123',
      })
      const code = new URL(decision.json.mock.calls[0][0].redirect_to).searchParams.get('code')

      memberships = []
      const tokenRes = createResponse()
      await controller.token(
        {
          grant_type: 'authorization_code',
          code: code as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        },
        tokenRes,
      )

      expect(tokenRes.status).toHaveBeenCalledWith(400)
      expect(tokenRes.json).toHaveBeenCalledWith({
        error: 'invalid_grant',
        error_description: 'Organization access has been revoked',
      })
      expect(apiTokens.generateApiToken).not.toHaveBeenCalled()
      expect(data.organizationMember.findFirst).toHaveBeenLastCalledWith({
        where: { userId: 'user-123', organizationId: 'org-123' },
        select: { id: true },
      })
    })

    it('lets a multi-organization user choose the organization', async () => {
      memberships = [
        { organization: { id: 'org-123', name: 'Acme' } },
        { organization: { id: 'org-456', name: 'Globex' } },
      ]
      await approveAndExchange('org-456')
      expect(apiTokens.generateApiToken).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ organizationId: 'org-456' }),
        3,
        { resource: MCP_BASE },
      )
    })

    it('grants an organization-less user a token with no organization', async () => {
      memberships = []
      await approveAndExchange(undefined)
      expect(apiTokens.generateApiToken).toHaveBeenCalledWith(
        'user-123',
        expect.objectContaining({ organizationId: undefined }),
        3,
        { resource: MCP_BASE },
      )
    })

    it('refuses the code with the wrong PKCE verifier', async () => {
      const requestId = await startAuthorization()
      const { csrfToken } = (await readPending(requestId)).json.mock.calls[0][0]
      const decision = await decide({
        request: requestId,
        csrf_token: csrfToken,
        decision: 'approve',
        organization_id: 'org-123',
      })
      const code = new URL(decision.json.mock.calls[0][0].redirect_to).searchParams.get('code')

      const tokenRes = createResponse()
      await controller.token(
        {
          grant_type: 'authorization_code',
          code: code as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: 'fake-wrong-verifier',
          client_id: clientId,
        },
        tokenRes,
      )
      expect(tokenRes.status).toHaveBeenCalledWith(400)
      expect(apiTokens.generateApiToken).not.toHaveBeenCalled()
    })
  })

  /** Approve a started request and return the redirect the client is sent to. */
  async function approve(requestId: string, organizationId: string | undefined = 'org-123') {
    const { csrfToken } = (await readPending(requestId)).json.mock.calls[0][0]
    const res = await decide({
      request: requestId,
      csrf_token: csrfToken,
      decision: 'approve',
      organization_id: organizationId,
    })
    return new URL(res.json.mock.calls[0][0].redirect_to)
  }

  async function exchange(code: string, overrides: Record<string, string> = {}) {
    const res = createResponse()
    await controller.token(
      {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: clientId,
        ...overrides,
      },
      res,
    )
    return res
  }

  describe('registered redirect URIs (#64)', () => {
    it('records the client as used when it redeems a code', async () => {
      const redirect = await approve(await startAuthorization())
      data.mcpOAuthClient.updateMany.mockClear()

      await exchange(redirect.searchParams.get('code') as string)

      expect(data.mcpOAuthClient.updateMany).toHaveBeenCalledWith({
        where: { id: clientId },
        data: { lastUsedAt: expect.any(Date) },
      })
    })

    it('does not record use for /authorize or consent, only for a redeemed code', async () => {
      data.mcpOAuthClient.updateMany.mockClear()

      // Before sign-in: anyone who knows the client id and redirect URI can get this far.
      const anonymous = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(undefined), anonymous)
      expect(anonymous.redirect).toHaveBeenCalledWith(
        expect.stringMatching(/^https:\/\/app\.example\.com\/login\?/),
      )
      expect(data.mcpOAuthClient.updateMany).not.toHaveBeenCalled()

      // Signed in, through consent: still not use until the code is redeemed.
      const redirect = await approve(await startAuthorization())
      expect(data.mcpOAuthClient.updateMany).not.toHaveBeenCalled()

      // A failed exchange is not use either.
      const code = redirect.searchParams.get('code') as string
      const refused = await exchange('0'.repeat(64))
      expect(refused.status).toHaveBeenCalledWith(400)
      expect(data.mcpOAuthClient.updateMany).not.toHaveBeenCalled()

      await exchange(code)
      expect(data.mcpOAuthClient.updateMany).toHaveBeenCalledTimes(1)
    })

    it('does not record use when the code exchange fails PKCE', async () => {
      const redirect = await approve(await startAuthorization())
      data.mcpOAuthClient.updateMany.mockClear()

      const res = await exchange(redirect.searchParams.get('code') as string, {
        code_verifier: 'fake-wrong-verifier',
      })

      expect(res.status).toHaveBeenCalledWith(400)
      expect(data.mcpOAuthClient.updateMany).not.toHaveBeenCalled()
    })

    it('refuses a redirect_uri the client did not register, before sign-in and after', async () => {
      for (const cookie of [undefined, SESSION_COOKIE]) {
        const res = createResponse()
        await controller.authorize(
          authorizeQuery({ redirect_uri: 'https://attacker.example.com/callback' }),
          requestWith(cookie),
          res,
        )
        expect(res.status).toHaveBeenCalledWith(400)
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_request' }))
        expect(res.redirect).not.toHaveBeenCalled()
      }
    })

    it('lets a loopback redirect use another port (RFC 8252)', async () => {
      clientId = (await oauth.registerClient('CLI', ['http://127.0.0.1:33418/callback'])).clientId

      const requestId = await startAuthorization(SESSION_COOKIE, {
        redirect_uri: 'http://127.0.0.1:51234/callback',
      })

      expect(requestId).toBeTruthy()
    })

    it('checks the client and redirect before the pending authorization is created', async () => {
      const order: string[] = []
      jest.spyOn(oauth, 'resolveClientForRedirect').mockImplementation(async () => {
        order.push('resolve')
        return { clientId, clientName: 'Some MCP Client', redirectUris: [REDIRECT_URI] }
      })
      const createPending = oauth.createPendingAuthorization.bind(oauth)
      jest.spyOn(oauth, 'createPendingAuthorization').mockImplementation(params => {
        order.push('pending')
        return createPending(params)
      })

      await startAuthorization()

      // Once before sign-in (the DCR record and redirect), once after, then the pending record.
      expect(order).toEqual(['resolve', 'resolve', 'pending'])
    })
  })

  describe('redirect URLs are built as URLs', () => {
    it("sets code, state and iss once, keeping the redirect URI's own query", async () => {
      const callback = 'https://client.example.com/callback?tenant=a&state=stale&iss=other'
      const registered = await oauth.registerClient('Query Client', [callback])
      clientId = registered.clientId
      const redirect = await approve(
        await startAuthorization(SESSION_COOKIE, { redirect_uri: callback }),
      )

      expect(redirect.searchParams.get('tenant')).toBe('a')
      expect(redirect.searchParams.getAll('state')).toEqual(['state-123'])
      expect(redirect.searchParams.getAll('iss')).toEqual([MCP_BASE])
      expect(redirect.searchParams.getAll('code')).toHaveLength(1)
    })

    it('keeps a private-use scheme redirect intact', async () => {
      ;({ service: oauth, controller } = controllerWith({ allowPrivateUseRedirectSchemes: true }))
      const callback = 'com.example.app:/oauth/callback'
      clientId = (await oauth.registerClient('Native Client', [callback])).clientId
      const res = await decide({
        request: await startAuthorization(SESSION_COOKIE, { redirect_uri: callback }),
        csrf_token: 'wrong',
        decision: 'deny',
      })
      expect(res.status).toHaveBeenCalledWith(403)

      const requestId = await startAuthorization(SESSION_COOKIE, { redirect_uri: callback })
      const { csrfToken } = (await readPending(requestId)).json.mock.calls[0][0]
      const denied = await decide({ request: requestId, csrf_token: csrfToken, decision: 'deny' })
      const to = denied.json.mock.calls[0][0].redirect_to as string
      expect(to.startsWith('com.example.app:/oauth/callback?')).toBe(true)
      expect(new URL(to).searchParams.get('error')).toBe('access_denied')
    })

    it('joins the site URL and its paths without doubling a slash', async () => {
      siteUrl = 'https://app.example.com/'
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)
      expect(res.redirect.mock.calls[0][0]).toMatch(
        /^https:\/\/app\.example\.com\/mcp-connect\?request=[\w-]+$/,
      )

      const login = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(), login)
      const location = new URL(login.redirect.mock.calls[0][0])
      expect(`${location.origin}${location.pathname}`).toBe('https://app.example.com/login')
      expect(new URL(location.searchParams.get('redirect') as string).pathname).toBe(
        '/api/mcp/authorize',
      )
    })
  })

  describe('RFC 9207 iss (#64)', () => {
    it('names the issuer on an approval redirect', async () => {
      const redirect = await approve(await startAuthorization())

      expect(redirect.searchParams.get('iss')).toBe(MCP_BASE)
      expect(redirect.searchParams.get('code')).toEqual(expect.any(String))
      expect(redirect.searchParams.get('state')).toBe('state-123')
    })

    it('names the issuer the client saw, even when the decision arrives through another host', async () => {
      const requestId = await startAuthorization()
      const { csrfToken } = (await readPending(requestId)).json.mock.calls[0][0]
      const internal = {
        ...requestWith(SESSION_COOKIE),
        get: (name: string) => (name === 'host' ? 'api.internal:3000' : undefined),
      }
      const res = createResponse()

      await controller.decideAuthorization(
        { request: requestId, csrf_token: csrfToken, decision: 'deny' },
        internal as any,
        res,
      )

      expect(new URL(res.json.mock.calls[0][0].redirect_to).searchParams.get('iss')).toBe(MCP_BASE)
    })
  })

  describe('Client ID Metadata Documents (#64)', () => {
    let resolveMetadata: jest.SpyInstance
    const document = {
      clientId: CIMD_CLIENT_ID,
      clientName: 'Example Client',
      redirectUris: [REDIRECT_URI],
    }

    beforeEach(() => {
      resolveMetadata = jest.spyOn((oauth as any).clientMetadata, 'resolve')
      clientId = CIMD_CLIENT_ID
    })

    it('does not fetch the metadata document before the user has signed in', async () => {
      const res = createResponse()
      await controller.authorize(authorizeQuery(), requestWith(), res)

      expect(res.redirect).toHaveBeenCalledWith(
        expect.stringContaining('https://app.example.com/login?redirect='),
      )
      expect(resolveMetadata).not.toHaveBeenCalled()
    })

    it('runs a CIMD client through consent and the token endpoint', async () => {
      resolveMetadata.mockResolvedValue(document)
      const requestId = await startAuthorization()

      const pending = (await readPending(requestId)).json.mock.calls[0][0]
      // The document's name is self-asserted: nothing checked its origin, so it is not verified.
      expect(pending.client).toEqual({ name: 'Example Client', verified: false })

      const redirect = await approve(requestId)
      const tokenRes = await exchange(redirect.searchParams.get('code') as string)

      expect(resolveMetadata).toHaveBeenCalledWith(CIMD_CLIENT_ID)
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
    })

    it('refuses a redirect_uri the metadata document does not list', async () => {
      resolveMetadata.mockResolvedValue({
        ...document,
        redirectUris: ['https://other.example.com/cb'],
      })
      const create = jest.spyOn(oauth, 'createPendingAuthorization')
      const res = createResponse()

      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_request' }))
      expect(create).not.toHaveBeenCalled()
    })

    it('answers a document that fails validation as invalid_client', async () => {
      resolveMetadata.mockRejectedValue(
        new ClientMetadataError('Client metadata document client_id does not match its URL'),
      )
      const res = createResponse()

      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({
        error: 'invalid_client',
        error_description: 'Client metadata document client_id does not match its URL',
      })
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('answers a metadata document outage with 503 and Retry-After, not a client error', async () => {
      resolveMetadata.mockRejectedValue(
        new ClientMetadataUnavailableError('Client metadata document could not be fetched'),
      )
      const res = createResponse()

      await controller.authorize(authorizeQuery(), requestWith(SESSION_COOKIE), res)

      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '30')
      expect(res.json).toHaveBeenCalledWith({
        error: 'temporarily_unavailable',
        error_description: 'Client metadata document could not be fetched',
      })
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('refuses a code presented by another client', async () => {
      resolveMetadata.mockResolvedValue(document)
      const redirect = await approve(await startAuthorization())

      const res = await exchange(redirect.searchParams.get('code') as string, {
        client_id: 'https://other.example.com/client.json',
      })

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({ error: 'invalid_client' })
    })
  })

  describe('RFC 8707 resource binding (#64)', () => {
    it.each([
      ['omitted', undefined],
      ['this endpoint', MCP_BASE],
      [
        'this endpoint with a trailing slash and an uppercase host',
        'https://API.example.com/api/mcp/',
      ],
    ])('binds the token to this MCP endpoint when resource is %s', async (_label, resource) => {
      const redirect = await approve(await startAuthorization(SESSION_COOKIE, { resource }))
      await exchange(redirect.searchParams.get('code') as string, resource ? { resource } : {})

      expect(apiTokens.generateApiToken).toHaveBeenCalledWith('user-123', expect.anything(), 3, {
        resource: MCP_BASE,
      })
    })

    it.each([
      'https://other.example.com/api/mcp',
      'https://api.example.com/api/graphql',
      'https://api.example.com/api/mcp#fragment',
      'not a url',
    ])('refuses an authorization for resource %s as invalid_target', async resource => {
      const res = createResponse()

      await controller.authorize(authorizeQuery({ resource }), requestWith(SESSION_COOKIE), res)

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_target' }))
      expect(res.redirect).not.toHaveBeenCalled()
    })

    it('refuses a token request naming another resource than the code was issued for', async () => {
      const redirect = await approve(await startAuthorization())

      const res = await exchange(redirect.searchParams.get('code') as string, {
        resource: 'https://other.example.com/api/mcp',
      })

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_target' }))
      expect(apiTokens.generateApiToken).not.toHaveBeenCalled()
    })

    it('keeps resource through the login redirect', async () => {
      const res = createResponse()
      await controller.authorize(authorizeQuery({ resource: MCP_BASE }), requestWith(), res)

      const back = new URL(
        new URL(res.redirect.mock.calls[0][0]).searchParams.get('redirect') as string,
      )
      expect(back.searchParams.get('resource')).toBe(MCP_BASE)
    })
  })

  describe('token', () => {
    it('rejects token requests with invalid grant data', async () => {
      const res = createResponse()
      await controller.token({ grant_type: 'client_credentials' }, res)
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith({ error: 'unsupported_grant_type' })

      const res2 = createResponse()
      await controller.token({ grant_type: 'authorization_code' }, res2)
      expect(res2.status).toHaveBeenCalledWith(400)
      expect(res2.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_request' }))
    })
  })

  /** A controller over the same mocks with extra module options (0.2.0 seams). */
  function controllerWith(overrides: Partial<McpModuleOptions>) {
    const config = { get: jest.fn((key: string) => (key === 'siteUrl' ? siteUrl : undefined)) }
    const service = new McpOAuthService(
      createSpecOptions({ data, apiTokens, jwtService, config }, overrides),
    )
    return { service, controller: new McpOAuthController(service) }
  }

  async function registerError(target: McpOAuthController, body: Record<string, unknown>) {
    const error = await target.register(body).catch(err => err)
    expect(error).toBeInstanceOf(BadRequestException)
    return (error as BadRequestException).getResponse()
  }

  describe('registration policy (0.2.0)', () => {
    it.each([
      ['a private-use scheme', ['com.example.app:/oauth/callback']],
      ['an editor scheme', ['example-editor://oauth/callback']],
      ['a bare trailing #', ['https://client.example.com/cb#']],
      ['a fragment', ['https://client.example.com/cb#x']],
      ['a relative URI', ['/callback']],
      ['credentials in the URI', ['https://good.example.com@evil.example.com/cb']],
      ['a non-string entry', [42]],
      ['an over-long URI', [`https://client.example.com/${'a'.repeat(2048)}`]],
    ])('refuses %s by default as invalid_redirect_uri', async (_label, uris) => {
      expect(await registerError(controller, { redirect_uris: uris })).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
      expect(data.mcpOAuthClient.create).toHaveBeenCalledTimes(1) // only the beforeEach client
    })

    it('refuses URIs over the total byte budget', async () => {
      const uris = Array.from(
        { length: 3 },
        (_, i) => `https://client.example.com/${i}/${'a'.repeat(1500)}`,
      )
      expect(await registerError(controller, { redirect_uris: uris })).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
    })

    it('normalises and de-duplicates redirect URIs, and trims the name', async () => {
      const result = await controller.register({
        client_name: '  Desktop Client  ',
        redirect_uris: [
          'HTTPS://Client.Example.com:443/cb',
          'https://client.example.com/cb',
          'http://localhost:8080',
        ],
      })
      expect(result.client_name).toBe('Desktop Client')
      expect(result.redirect_uris).toEqual([
        'https://client.example.com/cb',
        'http://localhost:8080/',
      ])
    })

    it('still authorizes the redirect URI in the form the client registered it', async () => {
      const registered = 'HTTPS://Client.Example.com/cb'
      clientId = (await controller.register({ redirect_uris: [registered] })).client_id
      await startAuthorization(SESSION_COOKIE, { redirect_uri: registered })
    })

    it('refuses a client_name over 100 characters as invalid_client_metadata', async () => {
      expect(
        await registerError(controller, {
          client_name: 'x'.repeat(101),
          redirect_uris: [REDIRECT_URI],
        }),
      ).toEqual(expect.objectContaining({ error: 'invalid_client_metadata' }))
    })

    it('hands the hook defaults bound to the module option, and checks its result the same way', async () => {
      const hook = jest.fn((body: Record<string, unknown>, defaults) => defaults(body))
      const strict = controllerWith({ validateRegistration: hook }).controller
      const relaxed = controllerWith({
        validateRegistration: hook,
        allowPrivateUseRedirectSchemes: true,
      }).controller
      const body = { redirect_uris: ['com.example.app:/oauth/callback'] }

      expect(await registerError(strict, body)).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
      expect((await relaxed.register(body)).redirect_uris).toEqual([
        'com.example.app:/oauth/callback',
      ])
      // A hook cannot allow a private-use scheme the module option does not.
      const sneaky = controllerWith({
        validateRegistration: () => ({ clientName: 'x', redirectUris: ['com.example.app:/cb'] }),
      }).controller
      expect(await registerError(sneaky, body)).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
    })

    it('answers a hook McpRegistrationError as a 400 with its code', async () => {
      const custom = controllerWith({
        validateRegistration: () => {
          throw new McpRegistrationError('invalid_client_metadata', 'Not on the allowlist')
        },
      }).controller
      expect(await registerError(custom, { redirect_uris: [REDIRECT_URI] })).toEqual({
        error: 'invalid_client_metadata',
        error_description: 'Not on the allowlist',
      })
    })

    it.each([
      ['plain http to a remote host', ['http://client.example.com/cb']],
      ['a script scheme', ['javascript:alert(1)']],
      ['a fragment', ['https://client.example.com/cb#x']],
      ['no URIs', []],
      ['too many URIs', Array.from({ length: 11 }, (_, i) => `https://c.example.com/${i}`)],
    ])('refuses %s even when the hook returns it', async (_label, redirectUris) => {
      const custom = controllerWith({
        validateRegistration: () => ({ clientName: 'Hooked', redirectUris }),
      }).controller
      expect(await registerError(custom, { redirect_uris: redirectUris })).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
      expect(data.mcpOAuthClient.create).toHaveBeenCalledTimes(1)
    })
  })

  describe('allowPrivateUseRedirectSchemes (0.2.0)', () => {
    const NATIVE = 'com.example.app:/oauth/callback'

    /** A registration stored by 0.1.0, which accepted private-use schemes by default. */
    function storeLegacyClient(redirectUris: string[]): string {
      const id = 'b'.repeat(32)
      data.mcpOAuthClient.rows.set(id, { id, clientName: 'Native Client', redirectUris })
      return id
    }

    it('off (the default): refuses a private-use redirect on every path', async () => {
      // DCR
      expect(await registerError(controller, { redirect_uris: [NATIVE] })).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
      // A 0.1.0-era stored registration
      clientId = storeLegacyClient([NATIVE])
      const stored = createResponse()
      await controller.authorize(
        authorizeQuery({ redirect_uri: NATIVE }),
        requestWith(SESSION_COOKIE),
        stored,
      )
      expect(stored.status).toHaveBeenCalledWith(400)
      // A Client ID Metadata Document client, refused before its document is fetched
      clientId = CIMD_CLIENT_ID
      const resolve = jest.spyOn((oauth as any).clientMetadata, 'resolve')
      const cimd = createResponse()
      await controller.authorize(
        authorizeQuery({ redirect_uri: NATIVE }),
        requestWith(SESSION_COOKIE),
        cimd,
      )
      expect(cimd.status).toHaveBeenCalledWith(400)
      expect(resolve).not.toHaveBeenCalled()
      expect(stored.redirect).not.toHaveBeenCalled()
      expect(cimd.redirect).not.toHaveBeenCalled()
    })

    it('on: allows a reverse-domain private-use redirect on every path', async () => {
      ;({ service: oauth, controller } = controllerWith({ allowPrivateUseRedirectSchemes: true }))
      expect((await controller.register({ redirect_uris: [NATIVE] })).redirect_uris).toEqual([
        NATIVE,
      ])

      clientId = storeLegacyClient([NATIVE])
      await startAuthorization(SESSION_COOKIE, { redirect_uri: NATIVE })

      clientId = CIMD_CLIENT_ID
      jest.spyOn((oauth as any).clientMetadata, 'resolve').mockResolvedValue({
        clientId: CIMD_CLIENT_ID,
        clientName: 'Native Client',
        redirectUris: [NATIVE],
      })
      await startAuthorization(SESSION_COOKIE, { redirect_uri: NATIVE })
    })

    it.each([
      'ftp://client.example.com/cb',
      'ws://127.0.0.1/cb',
      'wss://client.example.com/cb',
      'view-source:https://client.example.com/cb',
      'mailto:someone@example.com',
      'tel:+15555550100',
      'sms:+15555550100',
      'example-editor://user:pw@host/cb',
      'example-editor://host/cb#frag',
    ])('on: still refuses %s', async uri => {
      ;({ controller } = controllerWith({ allowPrivateUseRedirectSchemes: true }))
      expect(await registerError(controller, { redirect_uris: [uri] })).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
    })

    it('on: accepts an undotted private-use scheme on every path, refused when off', async () => {
      const undotted = 'example-editor://host/oauth/callback'
      expect(await registerError(controller, { redirect_uris: [undotted] })).toEqual(
        expect.objectContaining({ error: 'invalid_redirect_uri' }),
      )
      clientId = storeLegacyClient([undotted])
      const refused = createResponse()
      await controller.authorize(
        authorizeQuery({ redirect_uri: undotted }),
        requestWith(SESSION_COOKIE),
        refused,
      )
      expect(refused.status).toHaveBeenCalledWith(400)

      ;({ service: oauth, controller } = controllerWith({ allowPrivateUseRedirectSchemes: true }))
      const registered = await controller.register({ redirect_uris: [undotted] })
      expect(registered.redirect_uris).toEqual([undotted])
      clientId = registered.client_id
      const redirect = await approve(
        await startAuthorization(SESSION_COOKIE, { redirect_uri: undotted }),
      )
      expect(redirect.protocol).toBe('example-editor:')
      const tokenRes = await exchange(redirect.searchParams.get('code') as string, {
        redirect_uri: undotted,
      })
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )

      clientId = storeLegacyClient([undotted])
      await startAuthorization(SESSION_COOKIE, { redirect_uri: undotted })
    })

    it('keeps a mixed-case scheme as registered, so the same string matches at /authorize and /token', async () => {
      ;({ service: oauth, controller } = controllerWith({ allowPrivateUseRedirectSchemes: true }))
      const sent = 'COM.EXAMPLE.APP:/oauth/callback'
      const registered = await controller.register({ redirect_uris: [sent] })
      expect(registered.redirect_uris).toEqual([sent])
      clientId = registered.client_id

      const redirect = await approve(
        await startAuthorization(SESSION_COOKIE, { redirect_uri: sent }),
      )
      const tokenRes = await exchange(redirect.searchParams.get('code') as string, {
        redirect_uri: sent,
      })
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
    })

    it('stores a private-use URI as sent, so the exact string matches at /authorize and /token', async () => {
      ;({ service: oauth, controller } = controllerWith({ allowPrivateUseRedirectSchemes: true }))
      const sent = 'com.Example.App://Cb/a b'
      const registered = await controller.register({ redirect_uris: [sent] })
      expect(registered.redirect_uris).toEqual([sent])
      clientId = registered.client_id

      const redirect = await approve(
        await startAuthorization(SESSION_COOKIE, { redirect_uri: sent }),
      )
      const tokenRes = await exchange(redirect.searchParams.get('code') as string, {
        redirect_uri: sent,
      })
      expect(tokenRes.status).not.toHaveBeenCalled()
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
    })
  })

  describe('resolveBaseUrl (0.2.0)', () => {
    const TRUSTED = 'https://api.example.com'
    const FORGED = {
      host: 'evil.example.net',
      'x-forwarded-host': 'evil.example.net',
      'x-forwarded-proto': 'http',
    } as Record<string, string>

    /** A request whose Host and X-Forwarded-* all name an attacker's host. */
    const forgedRequest = (cookie?: string) =>
      ({
        cookies: cookie ? { __session: cookie } : {},
        protocol: 'http',
        get: (name: string) => FORGED[name.toLowerCase()],
      }) as never

    let trusted: McpOAuthController

    beforeEach(() => {
      trusted = controllerWith({ resolveBaseUrl: () => `${TRUSTED}/` }).controller
    })

    it('keeps every discovery URL on the trusted origin', () => {
      const req = forgedRequest()
      const metadata = trusted.getOidcConfig(req)
      for (const value of Object.values(metadata)) {
        if (typeof value === 'string' && value.includes('://')) {
          expect(value.startsWith(`${TRUSTED}/api/mcp`)).toBe(true)
        }
      }
      expect(trusted.getOAuthServerMetadata(req)).toEqual(metadata)
      expect(trusted.getProtectedResourceMetadata(req)).toEqual({
        resource: MCP_BASE,
        authorization_servers: [MCP_BASE],
        bearer_methods_supported: ['header'],
      })
    })

    it('sends a signed-out user back to the trusted /authorize', async () => {
      const res = createResponse()
      await trusted.authorize(authorizeQuery(), forgedRequest(), res)
      const back = new URL(
        new URL(res.redirect.mock.calls[0][0]).searchParams.get('redirect') as string,
      )
      expect(back.origin).toBe(TRUSTED)
    })

    it('accepts resource= naming the trusted endpoint and refuses the forged one', async () => {
      const refused = createResponse()
      await trusted.authorize(
        authorizeQuery({ resource: 'http://evil.example.net/api/mcp' }),
        forgedRequest(SESSION_COOKIE),
        refused,
      )
      expect(refused.status).toHaveBeenCalledWith(400)
      expect(refused.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_target' }),
      )
    })

    it('binds the issuer, the code and the token to the trusted endpoint', async () => {
      const started = createResponse()
      await trusted.authorize(authorizeQuery(), forgedRequest(SESSION_COOKIE), started)
      const requestId = new URL(started.redirect.mock.calls[0][0]).searchParams.get(
        'request',
      ) as string
      const shown = createResponse()
      await trusted.getPendingAuthorization(requestId, forgedRequest(SESSION_COOKIE), shown)
      const { csrfToken } = shown.json.mock.calls[0][0]
      const decided = createResponse()
      await trusted.decideAuthorization(
        {
          request: requestId,
          csrf_token: csrfToken,
          decision: 'approve',
          organization_id: 'org-123',
        },
        forgedRequest(SESSION_COOKIE),
        decided,
      )
      const redirect = new URL(decided.json.mock.calls[0][0].redirect_to)
      expect(redirect.searchParams.get('iss')).toBe(MCP_BASE)

      const tokenRes = createResponse()
      await trusted.token(
        {
          grant_type: 'authorization_code',
          code: redirect.searchParams.get('code') as string,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        },
        tokenRes,
        forgedRequest(),
      )
      expect(apiTokens.generateApiToken).toHaveBeenCalledWith('user-123', expect.anything(), 3, {
        resource: MCP_BASE,
      })
    })

    it('fails closed when the resolver returns something other than an origin', () => {
      const broken = controllerWith({ resolveBaseUrl: () => 'https://api.example.com/api' })
      expect(() => broken.controller.getOidcConfig(forgedRequest())).toThrow(/origin only/)
    })

    it('keeps 0.1.0 behaviour without the option: the request origin is used', () => {
      expect(controller.getProtectedResourceMetadata(forgedRequest())).toEqual(
        expect.objectContaining({ resource: 'http://evil.example.net/api/mcp' }),
      )
    })
  })

  describe('authorization codes are single use, even when an exchange fails', () => {
    it.each([
      [
        'a wrong code_verifier',
        { code_verifier: 'fake-wrong-verifier-000000000000000000000000000' },
      ],
      ['a redirect_uri mismatch', { redirect_uri: 'https://client.example.com/other' }],
      ['another client_id', { client_id: 'f'.repeat(32) }],
    ])('burns the code on %s, so a correct retry is refused', async (_label, wrong) => {
      const code = (await approve(await startAuthorization())).searchParams.get('code') as string

      const failed = await exchange(code, wrong)
      expect(failed.status).toHaveBeenCalledWith(400)

      const retry = await exchange(code)
      expect(retry.status).toHaveBeenCalledWith(400)
      expect(retry.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_grant' }))
      expect(apiTokens.generateApiToken).not.toHaveBeenCalled()
    })
  })

  describe('redirect_uri is re-checked at /authorize', () => {
    it('refuses a stored registration URI that registration would refuse', async () => {
      const id = 'a'.repeat(32)
      data.mcpOAuthClient.rows.set(id, {
        id,
        clientName: 'Stored by older code',
        redirectUris: ['http://client.example.com/cb'],
      })
      clientId = id

      const res = createResponse()
      await controller.authorize(
        authorizeQuery({ redirect_uri: 'http://client.example.com/cb' }),
        requestWith(SESSION_COOKIE),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Unacceptable redirect_uri',
        }),
      )
      expect(res.redirect).not.toHaveBeenCalled()
    })
  })

  describe('records stored without a resource (written before binding existed)', () => {
    let codes: InMemoryMcpOAuthRecordStore<McpStoredAuthCode>
    let pending: InMemoryMcpOAuthRecordStore<McpStoredPendingAuthorization>
    let legacy: McpOAuthController

    beforeEach(() => {
      codes = new InMemoryMcpOAuthRecordStore()
      pending = new InMemoryMcpOAuthRecordStore()
      const config = { get: jest.fn((key: string) => (key === 'siteUrl' ? siteUrl : undefined)) }
      const options = createSpecOptions({ data, apiTokens, jwtService, config })
      options.oauth = { ...options.oauth, codes, pending }
      legacy = new McpOAuthController(new McpOAuthService(options))
    })

    function legacyCode(overrides: Partial<McpStoredAuthCode> = {}): McpStoredAuthCode {
      return {
        userId: 'user-123',
        authGeneration: 3,
        organizationId: null,
        clientId,
        redirectUri: REDIRECT_URI,
        codeChallenge: CHALLENGE,
        codeChallengeMethod: 'S256',
        scope: 'openid',
        resource: null as unknown as string,
        expiresAt: new Date(Date.now() + 60_000),
        ...overrides,
      }
    }

    function legacyPending(
      overrides: Partial<McpStoredPendingAuthorization>,
    ): McpStoredPendingAuthorization {
      return {
        csrfToken: 'fake-csrf',
        userId: 'user-123',
        sessionId: 'session-1',
        authGeneration: 3,
        clientId,
        clientName: 'Some MCP Client',
        redirectUri: REDIRECT_URI,
        state: 'state-123',
        codeChallenge: CHALLENGE,
        scope: 'openid',
        requestedOrganizationId: null,
        issuer: MCP_BASE,
        resource: null as unknown as string,
        expiresAt: new Date(Date.now() + 60_000),
        ...overrides,
      }
    }

    it('redeems a code with no resource, binding the token to this endpoint', async () => {
      await codes.create(mcpOAuthKey('legacy-code'), legacyCode())
      const res = createResponse()
      await legacy.token(
        {
          grant_type: 'authorization_code',
          code: 'legacy-code',
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        },
        res,
        requestWith(),
      )

      expect(res.status).not.toHaveBeenCalled()
      expect(apiTokens.generateApiToken).toHaveBeenCalledWith('user-123', expect.anything(), 3, {
        resource: MCP_BASE,
      })
    })

    it('refuses a resource= that is not this endpoint for such a code', async () => {
      await codes.create(mcpOAuthKey('legacy-code'), legacyCode())
      const res = createResponse()
      await legacy.token(
        {
          grant_type: 'authorization_code',
          code: 'legacy-code',
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
          resource: 'https://other.example.com/api/mcp',
        },
        res,
        requestWith(),
      )

      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_target' }))
      expect(apiTokens.generateApiToken).not.toHaveBeenCalled()
    })

    it('approves a consent request with no resource, binding its code to the issuer', async () => {
      await pending.create(mcpOAuthKey('legacy-request'), legacyPending({}))
      const res = createResponse()
      await legacy.decideAuthorization(
        {
          request: 'legacy-request',
          csrf_token: 'fake-csrf',
          decision: 'approve',
          organization_id: 'org-123',
        },
        requestWith(SESSION_COOKIE),
        res,
      )

      const redirect = new URL(res.json.mock.calls[0][0].redirect_to)
      expect(redirect.searchParams.get('iss')).toBe(MCP_BASE)
      const code = redirect.searchParams.get('code') as string
      const stored = await codes.find(mcpOAuthKey(code), new Date())
      expect(stored?.resource).toBe(MCP_BASE)
    })

    it('uses the resource as the issuer for a consent request stored without one', async () => {
      await pending.create(
        mcpOAuthKey('legacy-request'),
        legacyPending({ issuer: null as unknown as string, resource: MCP_BASE }),
      )
      const res = createResponse()
      await legacy.decideAuthorization(
        { request: 'legacy-request', csrf_token: 'fake-csrf', decision: 'deny' },
        requestWith(SESSION_COOKIE),
        res,
      )
      expect(new URL(res.json.mock.calls[0][0].redirect_to).searchParams.get('iss')).toBe(MCP_BASE)
    })

    it('answers a consent request with neither issuer nor resource as expired', async () => {
      await pending.create(
        mcpOAuthKey('legacy-request'),
        legacyPending({ issuer: null as unknown as string }),
      )
      const res = createResponse()
      await legacy.decideAuthorization(
        {
          request: 'legacy-request',
          csrf_token: 'fake-csrf',
          decision: 'approve',
          organization_id: 'org-123',
        },
        requestWith(SESSION_COOKIE),
        res,
      )
      expect(res.status).toHaveBeenCalledWith(400)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'invalid_request' }))
      expect(codes.size).toBe(0)
    })
  })

  describe('createAccessToken receives the client (0.3.0)', () => {
    it('hands a registered client its id, stored name, kind and the scope', async () => {
      const createAccessToken = jest.spyOn((oauth as any).host, 'createAccessToken')
      const redirect = await approve(await startAuthorization())
      const res = await exchange(redirect.searchParams.get('code') as string)

      expect(res.status).not.toHaveBeenCalled()
      expect(createAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'user-123',
          organizationId: 'org-123',
          resource: MCP_BASE,
          scope: 'openid',
          client: { clientId, clientName: 'Some MCP Client', kind: 'registered' },
        }),
      )
    })

    it('names a metadata-document client by its document, sanitised', async () => {
      clientId = CIMD_CLIENT_ID
      jest.spyOn((oauth as any).clientMetadata, 'resolve').mockResolvedValue({
        clientId: CIMD_CLIENT_ID,
        clientName: 'Example\u202e Client',
        redirectUris: [REDIRECT_URI],
      })
      const createAccessToken = jest.spyOn((oauth as any).host, 'createAccessToken')
      const redirect = await approve(await startAuthorization())
      await exchange(redirect.searchParams.get('code') as string)

      expect(createAccessToken.mock.calls[0][0]).toMatchObject({
        client: {
          clientId: CIMD_CLIENT_ID,
          clientName: 'Example Client',
          kind: 'metadata-document',
        },
      })
    })

    it('still issues the token, named by client_id, when the document cannot be read at /token', async () => {
      clientId = CIMD_CLIENT_ID
      const resolve = jest.spyOn((oauth as any).clientMetadata, 'resolve').mockResolvedValue({
        clientId: CIMD_CLIENT_ID,
        clientName: 'Example Client',
        redirectUris: [REDIRECT_URI],
      })
      const createAccessToken = jest.spyOn((oauth as any).host, 'createAccessToken')
      const redirect = await approve(await startAuthorization())
      resolve.mockRejectedValue(new ClientMetadataUnavailableError('down'))
      const res = await exchange(redirect.searchParams.get('code') as string)

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
      expect(createAccessToken.mock.calls[0][0]).toMatchObject({
        client: { clientId: CIMD_CLIENT_ID, clientName: CIMD_CLIENT_ID, kind: 'metadata-document' },
      })
    })

    it('names a registration pruned before the exchange by its client_id', async () => {
      const createAccessToken = jest.spyOn((oauth as any).host, 'createAccessToken')
      const redirect = await approve(await startAuthorization())
      data.mcpOAuthClient.rows.delete(clientId)
      await exchange(redirect.searchParams.get('code') as string)

      expect(createAccessToken.mock.calls[0][0]).toMatchObject({
        client: { clientId, clientName: clientId, kind: 'registered' },
      })
    })
  })

  describe('protected-resource metadata options (0.3.0)', () => {
    it('adds the optional fields and headers to the built-in document', () => {
      const config = { get: (key: string) => (key === 'siteUrl' ? siteUrl : undefined) }
      const described = new McpOAuthController(
        new McpOAuthService({
          ...createSpecOptions({ data, apiTokens, jwtService, config }),
          protectedResourceMetadata: {
            scopesSupported: ['openid'],
            resourceName: 'Example',
            headers: { 'Cache-Control': 'public, max-age=60' },
          },
        }),
      )
      const res = createResponse()

      expect(described.getProtectedResourceMetadata(requestWith(), res)).toEqual({
        resource: MCP_BASE,
        authorization_servers: [MCP_BASE],
        bearer_methods_supported: ['header'],
        scopes_supported: ['openid'],
        resource_name: 'Example',
      })
      expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'public, max-age=60')
    })

    it('leaves the document as 0.2.0 served it without them', () => {
      expect(controller.getProtectedResourceMetadata(requestWith())).toEqual({
        resource: MCP_BASE,
        authorization_servers: [MCP_BASE],
        bearer_methods_supported: ['header'],
      })
    })
  })

  describe('the client is looked up before the code is used up (0.3.0)', () => {
    it('keeps the code when the lookup fails, and issues the token named by client_id', async () => {
      const redirect = await approve(await startAuthorization())
      const code = redirect.searchParams.get('code') as string
      data.mcpOAuthClient.findUnique.mockRejectedValueOnce(new Error('database unavailable'))
      const createAccessToken = jest.spyOn((oauth as any).host, 'createAccessToken')

      const res = await exchange(code)

      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
      expect(createAccessToken.mock.calls[0][0]).toMatchObject({
        client: { clientId, clientName: clientId, kind: 'registered' },
      })
    })

    it('looks the client up before taking the code', async () => {
      const redirect = await approve(await startAuthorization())
      const order: string[] = []
      jest.spyOn(oauth, 'describeTokenClient').mockImplementation(async id => {
        order.push('describe')
        return { clientId: id, clientName: 'n', kind: 'registered' }
      })
      const consume = oauth.consumeAuthCode.bind(oauth)
      jest.spyOn(oauth, 'consumeAuthCode').mockImplementation(async c => {
        order.push('take')
        return consume(c)
      })

      await exchange(redirect.searchParams.get('code') as string)

      expect(order).toEqual(['describe', 'take'])
    })

    it('does not fetch a metadata document for an unknown code or another client_id', async () => {
      const resolve = jest.spyOn((oauth as any).clientMetadata, 'resolve')
      const describe = jest.spyOn(oauth, 'describeTokenClient')
      await exchange('not-a-code', { client_id: CIMD_CLIENT_ID })
      const redirect = await approve(await startAuthorization())
      await exchange(redirect.searchParams.get('code') as string, { client_id: CIMD_CLIENT_ID })

      expect(describe).not.toHaveBeenCalled()
      expect(resolve).not.toHaveBeenCalled()
    })
  })

  describe('token responses are not cached (RFC 6749 5.1)', () => {
    it('sends Cache-Control: no-store on success and on error', async () => {
      const redirect = await approve(await startAuthorization())
      const ok = await exchange(redirect.searchParams.get('code') as string)
      const failed = await exchange('not-a-code')

      for (const res of [ok, failed]) {
        expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store')
        expect(res.setHeader).toHaveBeenCalledWith('Pragma', 'no-cache')
      }
    })
  })

  describe('OAuth rate limits (0.3.0)', () => {
    const fromIp = (ip: string, cookie?: string) => ({ ...requestWith(cookie), ip }) as any

    function limitedController(oauthRateLimits: McpModuleOptions['oauthRateLimits']) {
      const config = { get: (key: string) => (key === 'siteUrl' ? siteUrl : undefined) }
      const limitedOauth = new McpOAuthService({
        ...createSpecOptions({ data, apiTokens, jwtService, config }),
        oauthRateLimits,
      })
      return { limitedOauth, limited: new McpOAuthController(limitedOauth) }
    }

    async function tokenFrom(target: McpOAuthController, ip: string, body: Record<string, string>) {
      const res = createResponse()
      await target.token(body, res, fromIp(ip))
      return res
    }

    it('answers a /token flood from one address with 429, Retry-After and an OAuth error', async () => {
      const { limited } = limitedController({ tokenPerIp: { limit: 3, windowSeconds: 60 } })
      const body = {
        grant_type: 'authorization_code',
        code: 'x',
        code_verifier: VERIFIER,
        client_id: clientId,
      }
      for (let i = 0; i < 3; i++) {
        expect((await tokenFrom(limited, '203.0.113.7', body)).status).toHaveBeenCalledWith(400)
      }
      const flooded = await tokenFrom(limited, '203.0.113.7', body)

      expect(flooded.status).toHaveBeenCalledWith(429)
      expect(flooded.setHeader).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/))
      expect(flooded.json).toHaveBeenCalledWith({
        error: 'temporarily_unavailable',
        error_description: expect.stringContaining('Too many requests'),
      })
      // Another address is not affected.
      expect((await tokenFrom(limited, '203.0.113.8', body)).status).toHaveBeenCalledWith(400)
    })

    it('does not use a code up when the exchange is refused for the rate limit', async () => {
      const { limitedOauth, limited } = limitedController({
        tokenPerIp: { limit: 1, windowSeconds: 60 },
      })
      const id = (await limitedOauth.registerClient('Limited client', [REDIRECT_URI])).clientId
      const code = await limitedOauth.createAuthCode({
        userId: 'user-123',
        authGeneration: 3,
        organizationId: null,
        clientId: id,
        redirectUri: REDIRECT_URI,
        codeChallenge: CHALLENGE,
        codeChallengeMethod: 'S256',
        scope: 'openid',
        resource: MCP_BASE,
      })
      const body = {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: id,
      }
      await tokenFrom(limited, '203.0.113.9', { ...body, code: 'other' })
      expect((await tokenFrom(limited, '203.0.113.9', body)).status).toHaveBeenCalledWith(429)

      const fresh = await tokenFrom(limited, '203.0.113.10', body)
      expect(fresh.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
    })

    it('limits /token per client_id from one address', async () => {
      const { limited } = limitedController({
        tokenPerIp: false,
        tokenPerClient: { limit: 2, windowSeconds: 60 },
      })
      const body = {
        grant_type: 'authorization_code',
        code: 'x',
        code_verifier: VERIFIER,
        client_id: clientId,
      }
      await tokenFrom(limited, '198.51.100.1', body)
      await tokenFrom(limited, '198.51.100.1', body)
      expect((await tokenFrom(limited, '198.51.100.1', body)).status).toHaveBeenCalledWith(429)
      const otherClient = await tokenFrom(limited, '198.51.100.1', {
        ...body,
        client_id: 'f'.repeat(32),
      })
      expect(otherClient.status).toHaveBeenCalledWith(400)
    })

    it('does not let a flood naming a client from many addresses lock out its real users', async () => {
      const { limitedOauth, limited } = limitedController(undefined)
      // An attacker floods /token and /authorize with this client's client_id from 20 addresses,
      // far past every default limit at each one.
      const junk = {
        grant_type: 'authorization_code',
        code: 'junk',
        code_verifier: VERIFIER,
        client_id: clientId,
      }
      for (let n = 0; n < 20; n++) {
        for (let i = 0; i < 70; i++) {
          await tokenFrom(limited, `203.0.113.${n}`, junk)
          await limited.authorize(authorizeQuery(), fromIp(`203.0.113.${n}`), createResponse())
        }
      }
      expect((await tokenFrom(limited, '203.0.113.0', junk)).status).toHaveBeenCalledWith(429)

      // A real user of the same client, from another address, still gets through.
      const authorizeRes = createResponse()
      await limited.authorize(authorizeQuery(), fromIp('192.0.2.200', SESSION_COOKIE), authorizeRes)
      expect(authorizeRes.redirect).toHaveBeenCalledWith(expect.stringContaining('mcp-connect'))
      const code = await limitedOauth.createAuthCode({
        userId: 'user-123',
        authGeneration: 3,
        organizationId: null,
        clientId,
        redirectUri: REDIRECT_URI,
        codeChallenge: CHALLENGE,
        codeChallengeMethod: 'S256',
        scope: 'openid',
        resource: MCP_BASE,
      })
      const tokenRes = await tokenFrom(limited, '192.0.2.200', {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: clientId,
      })
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
    })

    it('gives a consentDecisionKey that returns no key the default key, not no limit', async () => {
      for (const noKey of ['', undefined, 42]) {
        const { limited } = limitedController({
          consentDecision: { limit: 1, windowSeconds: 60 },
          consentDecisionKey: () => noKey as unknown as string,
        })
        await limited.decideAuthorization({ request: 'x' }, fromIp('10.0.1.1'), createResponse())
        const second = createResponse()
        await limited.decideAuthorization({ request: 'x' }, fromIp('10.0.1.1'), second)
        expect(second.status).toHaveBeenCalledWith(429)
      }
    })

    it('limits GET /authorize per address before any lookup', async () => {
      const { limited } = limitedController({ authorizePerIp: { limit: 1, windowSeconds: 60 } })
      const first = createResponse()
      await limited.authorize(authorizeQuery(), fromIp('192.0.2.1'), first)
      expect(first.redirect).toHaveBeenCalled()

      data.mcpOAuthClient.findUnique.mockClear()
      const second = createResponse()
      await limited.authorize(authorizeQuery(), fromIp('192.0.2.1'), second)
      expect(second.status).toHaveBeenCalledWith(429)
      expect(data.mcpOAuthClient.findUnique).not.toHaveBeenCalled()
    })

    it('limits /register per address with a 429 carrying Retry-After', async () => {
      const { limited } = limitedController({ registerPerIp: { limit: 1, windowSeconds: 3600 } })
      const body = { client_name: 'A', redirect_uris: [REDIRECT_URI] }
      await limited.register(body, fromIp('192.0.2.2'), createResponse())
      const res = createResponse()
      const refused = await limited.register(body, fromIp('192.0.2.2'), res).catch(err => err)

      expect(refused.getStatus()).toBe(429)
      expect(refused.getResponse()).toEqual(
        expect.objectContaining({ error: 'temporarily_unavailable' }),
      )
      expect(res.setHeader).toHaveBeenCalledWith('Retry-After', expect.stringMatching(/^\d+$/))
    })

    it('keys the consent decision by the signed-in user, not the web server address', async () => {
      sessions['fake-session-b'] = { userId: 'user-456', sessionId: 'session-b', authGeneration: 3 }
      const { limited } = limitedController({ consentDecision: { limit: 2, windowSeconds: 60 } })
      const decideFrom = async (cookie: string) => {
        const res = createResponse()
        await limited.decideAuthorization({ request: 'unknown' }, fromIp('10.0.0.5', cookie), res)
        return res
      }
      // Two decisions by user A from the web server's address use up A's bucket...
      expect((await decideFrom(SESSION_COOKIE)).status).toHaveBeenCalledWith(400)
      expect((await decideFrom(SESSION_COOKIE)).status).toHaveBeenCalledWith(400)
      expect((await decideFrom(SESSION_COOKIE)).status).toHaveBeenCalledWith(429)
      // ...but user B, posted from the same address, is unaffected.
      expect((await decideFrom('fake-session-b')).status).toHaveBeenCalledWith(400)
    })

    it('falls back to the address for a decision without a session, and takes a custom key', async () => {
      const consentDecisionKey = jest.fn(() => 'everyone')
      const { limited } = limitedController({
        consentDecision: { limit: 1, windowSeconds: 60 },
        consentDecisionKey,
      })
      const res1 = createResponse()
      await limited.decideAuthorization({ request: 'x' }, fromIp('10.0.0.6'), res1)
      const res2 = createResponse()
      await limited.decideAuthorization({ request: 'x' }, fromIp('10.0.0.7', SESSION_COOKIE), res2)

      expect(consentDecisionKey).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ userId: 'user-123' }),
      )
      expect(res2.status).toHaveBeenCalledWith(429)
    })

    it('runs a whole authorize, consent and token flow under the default limits', async () => {
      const ip = '192.0.2.50'
      const { limited } = limitedController(undefined)
      const id = clientId
      const authorizeRes = createResponse()
      await limited.authorize(
        authorizeQuery({ client_id: id }),
        fromIp(ip, SESSION_COOKIE),
        authorizeRes,
      )
      const requestId = new URL(authorizeRes.redirect.mock.calls[0][0]).searchParams.get(
        'request',
      ) as string
      const pendingRes = createResponse()
      await limited.getPendingAuthorization(requestId, fromIp(ip, SESSION_COOKIE), pendingRes)
      const { csrfToken } = pendingRes.json.mock.calls[0][0]
      const decisionRes = createResponse()
      await limited.decideAuthorization(
        {
          request: requestId,
          csrf_token: csrfToken,
          decision: 'approve',
          organization_id: 'org-123',
        },
        fromIp(ip, SESSION_COOKIE),
        decisionRes,
      )
      const code = new URL(decisionRes.json.mock.calls[0][0].redirect_to).searchParams.get('code')
      const tokenRes = await tokenFrom(limited, ip, {
        grant_type: 'authorization_code',
        code: code as string,
        redirect_uri: REDIRECT_URI,
        code_verifier: VERIFIER,
        client_id: id,
      })

      expect(tokenRes.status).not.toHaveBeenCalled()
      expect(tokenRes.json).toHaveBeenCalledWith(
        expect.objectContaining({ access_token: 'fake-api-token' }),
      )
    })

    it('turns every limit off with false', async () => {
      const { limited } = limitedController(false)
      const body = {
        grant_type: 'authorization_code',
        code: 'x',
        code_verifier: VERIFIER,
        client_id: clientId,
      }
      for (let i = 0; i < 40; i++) {
        expect((await tokenFrom(limited, '203.0.113.99', body)).status).toHaveBeenCalledWith(400)
      }
    })

    it('refuses an unusable limit at startup', () => {
      expect(() => limitedController({ tokenPerIp: { limit: 0, windowSeconds: 60 } })).toThrow(
        /oauthRateLimits\.tokenPerIp/,
      )
    })
  })

  describe('admin: scopes are never granted through OAuth (0.4.0)', () => {
    it('drops admin:data:write from the requested scope: stored, handed to the host and echoed as openid', async () => {
      const createAccessToken = jest.spyOn((oauth as any).host, 'createAccessToken')
      const createPending = jest.spyOn(oauth, 'createPendingAuthorization')
      const requestId = await startAuthorization(SESSION_COOKIE, {
        scope: 'openid admin:data:write',
      })
      expect(createPending.mock.calls[0][0]).toMatchObject({ scope: 'openid' })

      const redirect = await approve(requestId)
      const res = await exchange(redirect.searchParams.get('code') as string)

      expect(createAccessToken.mock.calls[0][0]).toMatchObject({ scope: 'openid' })
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ scope: 'openid' }))
    })

    it('keeps other scopes and falls back to openid when only admin: scopes were asked for', async () => {
      const createPending = jest.spyOn(oauth, 'createPendingAuthorization')
      await startAuthorization(SESSION_COOKIE, { scope: 'ADMIN:data profile admin:anything' })
      await startAuthorization(SESSION_COOKIE, { scope: 'admin:data' })

      expect(createPending.mock.calls[0][0]).toMatchObject({ scope: 'profile' })
      expect(createPending.mock.calls[1][0]).toMatchObject({ scope: 'openid' })
    })

    it('drops them at /token from a code stored with one', async () => {
      const codes = new InMemoryMcpOAuthRecordStore<McpStoredAuthCode>()
      const config = { get: jest.fn((key: string) => (key === 'siteUrl' ? siteUrl : undefined)) }
      const options = createSpecOptions({ data, apiTokens, jwtService, config })
      options.oauth = { ...options.oauth, codes }
      const service = new McpOAuthService(options)
      const stored = new McpOAuthController(service)
      const createAccessToken = jest.spyOn((service as any).host, 'createAccessToken')
      await codes.create(mcpOAuthKey('old-code'), {
        userId: 'user-123',
        authGeneration: 3,
        organizationId: null,
        clientId,
        redirectUri: REDIRECT_URI,
        codeChallenge: CHALLENGE,
        codeChallengeMethod: 'S256',
        scope: 'openid admin:data admin:data:write',
        resource: MCP_BASE,
        expiresAt: new Date(Date.now() + 60_000),
      })
      const res = createResponse()
      await stored.token(
        {
          grant_type: 'authorization_code',
          code: 'old-code',
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        },
        res,
      )

      expect(createAccessToken.mock.calls[0][0]).toMatchObject({ scope: 'openid' })
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ scope: 'openid' }))
    })
  })
})
