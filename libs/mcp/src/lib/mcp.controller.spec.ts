import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { DEFAULT_MCP_MAX_BODY_BYTES, McpController } from './mcp.controller'
import { McpRateLimiter } from './mcp-rate-limit'
import {
  JsonRequestTransport,
  MCP_RESPONSE_TIMEOUT_MS,
  McpResponseTimeoutError,
} from './mcp-transport'
import { McpServerFactory } from './mcp-server.factory'
import { isMcpCallerDenial } from './mcp-auth'
import { createSpecOptions } from '../testing/prisma-shaped-host'
import { specTools } from '../testing/spec-tools'

const MODERN = '2026-07-28'
const ENVELOPE = {
  'io.modelcontextprotocol/protocolVersion': MODERN,
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': { name: 'spec-client', version: '1.0.0' },
}

interface FakeUser {
  id: string
  isSuperAdmin?: boolean
  organizations?: unknown[]
}

interface CapturedResponse {
  status: number
  headers: Record<string, string>
  body: string
}

/** An Express-shaped response that records what the controller wrote. */
function createResponse() {
  const captured: CapturedResponse = { status: 200, headers: {}, body: '' }
  const res: any = {
    headersSent: false,
    status: jest.fn((code: number) => {
      captured.status = code
      return res
    }),
    header: jest.fn((name: string, value: string) => {
      captured.headers[name.toLowerCase()] = value
      return res
    }),
    json: jest.fn((value: unknown) => {
      captured.headers['content-type'] ??= 'application/json'
      captured.body = JSON.stringify(value)
      res.headersSent = true
      return res
    }),
    send: jest.fn((value?: unknown) => {
      captured.body = value === undefined ? '' : String(value)
      res.headersSent = true
      return res
    }),
  }
  return { res, captured }
}

/** An Express-shaped request, as the API's JSON body parser and token middleware leave it. */
function createRequest(options: {
  method?: string
  body?: unknown
  headers?: Record<string, string>
  user?: FakeUser
  apiTokenOrganizationId?: string | null
}) {
  const headers: Record<string, string> = {}
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    headers[name.toLowerCase()] = value
  }
  return {
    method: options.method ?? 'POST',
    protocol: 'https',
    originalUrl: '/api/mcp',
    headers,
    body: options.body,
    user: options.user,
    apiTokenOrganizationId: options.apiTokenOrganizationId,
    get: (name: string) =>
      headers[name.toLowerCase()] ?? (name === 'host' ? 'api.example.com' : undefined),
  } as any
}

/** A prisma stand-in with just what the template's tools read. */
function createData() {
  return {
    user: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ id: 'user-123', firstName: 'Ada', organizations: [] }),
    },
    organization: {
      findFirst: jest.fn().mockResolvedValue({ id: 'org-123', name: 'Example Org', members: [] }),
      findMany: jest.fn().mockResolvedValue([{ id: 'org-123', name: 'Example Org' }]),
      count: jest.fn().mockResolvedValue(1),
    },
    organizationMember: {
      findMany: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
    },
  }
}

/**
 * Drives `controller.handle` through a real SDK client: the client's fetch is answered in-process by
 * the controller, exactly as Express would call it after the token middleware ran.
 */
function clientFetch(
  controller: McpController,
  caller: { user?: FakeUser; apiTokenOrganizationId?: string | null },
) {
  return async (url: string | URL, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value
    })
    const req = createRequest({
      method: init?.method ?? 'GET',
      headers,
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      ...caller,
    })
    const { res, captured } = createResponse()
    await controller.handle(req, res)
    return new Response(captured.status === 204 ? null : captured.body, {
      status: captured.status,
      headers: captured.headers,
    })
  }
}

async function connectClient(
  controller: McpController,
  caller: { user?: FakeUser; apiTokenOrganizationId?: string | null },
  versionNegotiation?: { mode: 'auto' } | { mode: { pin: string } },
) {
  const client = new Client(
    { name: 'spec-client', version: '1.0.0' },
    versionNegotiation ? { versionNegotiation } : {},
  )
  const transport = new StreamableHTTPClientTransport(new URL('https://api.example.com/api/mcp'), {
    fetch: clientFetch(controller, caller),
  })
  await client.connect(transport)
  return client
}

const modernHeaders = (method: string, name?: string) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  'mcp-protocol-version': MODERN,
  'mcp-method': method,
  ...(name ? { 'mcp-name': name } : {}),
})

describe('McpController', () => {
  let data: ReturnType<typeof createData>
  let factory: McpServerFactory
  let controller: McpController

  beforeEach(() => {
    data = createData()
    const options = createSpecOptions({ data }, { tools: specTools(data) })
    factory = new McpServerFactory(options)
    controller = new McpController(factory, options)
  })

  afterEach(async () => {
    await controller.onModuleDestroy()
  })

  describe('HTTP surface', () => {
    it('accepts DELETE session cleanup requests', async () => {
      const { res } = createResponse()

      await controller.handle(createRequest({ method: 'DELETE' }), res)

      expect(res.status).toHaveBeenCalledWith(200)
      expect(res.json).toHaveBeenCalledWith({ ok: true })
    })

    it('rejects unsupported methods', async () => {
      const { res } = createResponse()

      await controller.handle(createRequest({ method: 'GET' }), res)

      expect(res.status).toHaveBeenCalledWith(405)
      expect(res.header).toHaveBeenCalledWith('Allow', 'POST, DELETE')
      expect(res.json).toHaveBeenCalledWith({ error: 'Method not allowed' })
    })
  })

  describe('token validation', () => {
    it('challenges an unauthenticated POST with the protected resource metadata URL', async () => {
      const { res } = createResponse()

      await controller.handle(
        createRequest({ headers: { 'x-forwarded-host': 'app.example.com' }, body: {} }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.header).toHaveBeenCalledWith(
        'WWW-Authenticate',
        'Bearer realm="MCP", resource_metadata="https://app.example.com/.well-known/oauth-protected-resource/api/mcp"',
      )
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Unauthorized' }))
    })

    it('names the trusted origin in the challenge when resolveBaseUrl is set, whatever the Host', async () => {
      const options = createSpecOptions(
        { data },
        { tools: specTools(data), resolveBaseUrl: () => 'https://api.example.com' },
      )
      const trusted = new McpController(new McpServerFactory(options), options)
      const { res } = createResponse()

      await trusted.handle(
        createRequest({
          headers: {
            host: 'evil.example.net',
            'x-forwarded-host': 'evil.example.net',
            'x-forwarded-proto': 'http',
          },
          body: {},
        }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.header).toHaveBeenCalledWith(
        'WWW-Authenticate',
        'Bearer realm="MCP", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/api/mcp"',
      )
    })

    it('marks a presented bearer token that authenticated no one as invalid_token', async () => {
      const { res } = createResponse()

      await controller.handle(
        createRequest({ headers: { authorization: `Bearer ${'a'.repeat(64)}` }, body: {} }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(401)
      expect(res.header).toHaveBeenCalledWith(
        'WWW-Authenticate',
        'Bearer realm="MCP", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/api/mcp", error="invalid_token"',
      )
    })

    it('answers a valid token whose owner may not use MCP with 403 insufficient_scope', async () => {
      const resolveCaller = jest.fn(() => ({
        denied: 'forbidden' as const,
        reason: 'This account holds no MCP tools.',
      }))
      const options = createSpecOptions({ data }, { tools: specTools(data), resolveCaller })
      const denying = new McpController(new McpServerFactory(options), options)
      const create = jest.spyOn(factory, 'create')
      const { res, captured } = createResponse()

      await denying.handle(
        createRequest({
          headers: { authorization: `Bearer ${'a'.repeat(64)}` },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        }),
        res,
      )
      await denying.onModuleDestroy()

      expect(captured.status).toBe(403)
      expect(captured.headers['www-authenticate']).toBe(
        'Bearer realm="MCP", resource_metadata="https://api.example.com/.well-known/oauth-protected-resource/api/mcp", error="insufficient_scope"',
      )
      expect(JSON.parse(captured.body)).toEqual({
        error: 'Forbidden',
        message: 'This account holds no MCP tools.',
      })
      expect(create).not.toHaveBeenCalled()
    })

    it('adds the published scopes to the 401 challenge and can point it under the endpoint', async () => {
      const options = createSpecOptions(
        { data },
        {
          tools: [],
          protectedResourceMetadata: { scopesSupported: ['openid', 'mcp'], location: 'endpoint' },
        },
      )
      const scoped = new McpController(new McpServerFactory(options), options)
      const { res, captured } = createResponse()

      await scoped.handle(createRequest({ body: {} }), res)
      await scoped.onModuleDestroy()

      expect(captured.status).toBe(401)
      expect(captured.headers['www-authenticate']).toBe(
        'Bearer realm="MCP", resource_metadata="https://api.example.com/api/mcp/.well-known/oauth-protected-resource", scope="openid mcp"',
      )
    })

    it('sends a denial code in the 403 body (0.3.0)', async () => {
      const options = createSpecOptions(
        { data },
        {
          tools: [],
          resolveCaller: () => ({ denied: 'forbidden' as const, reason: 'No.', code: 'NO_PLAN' }),
        },
      )
      const denying = new McpController(new McpServerFactory(options), options)
      const { res, captured } = createResponse()

      await denying.handle(createRequest({ body: {} }), res)
      await denying.onModuleDestroy()

      expect(JSON.parse(captured.body)).toEqual({
        error: 'Forbidden',
        message: 'No.',
        code: 'NO_PLAN',
      })
    })

    it('treats a caller without a string userId as nobody (401)', async () => {
      for (const resolved of [{}, { userId: '' }, { userId: 42 }, true]) {
        const options = createSpecOptions(
          { data },
          { tools: specTools(data), resolveCaller: () => resolved as never },
        )
        const resolving = new McpController(new McpServerFactory(options), options)
        const { res, captured } = createResponse()
        await resolving.handle(
          createRequest({ body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }),
          res,
        )
        await resolving.onModuleDestroy()
        expect([resolved, captured.status]).toEqual([resolved, 401])
      }
    })

    it('reads a bearer token separated by any whitespace', async () => {
      const resolveCaller = jest.fn(() => null)
      const options = createSpecOptions({ data }, { tools: [], resolveCaller })
      const reading = new McpController(new McpServerFactory(options), options)
      const { res, captured } = createResponse()

      await reading.handle(
        createRequest({ headers: { authorization: 'bearer\t fake-token' }, body: {} }),
        res,
      )
      await reading.onModuleDestroy()

      expect(captured.headers['www-authenticate']).toContain('error="invalid_token"')
    })

    it('gives a denial without a reason a generic message, and an async resolver works too', async () => {
      const options = createSpecOptions(
        { data },
        { tools: [], resolveCaller: async () => ({ denied: 'forbidden' as const }) },
      )
      const denying = new McpController(new McpServerFactory(options), options)
      const { res, captured } = createResponse()

      await denying.handle(createRequest({ body: {} }), res)
      await denying.onModuleDestroy()

      expect(captured.status).toBe(403)
      expect(JSON.parse(captured.body)).toEqual({
        error: 'Forbidden',
        message: 'This credential cannot use the MCP endpoint.',
      })
      expect(isMcpCallerDenial({ denied: 'forbidden' })).toBe(true)
      expect(isMcpCallerDenial({ userId: 'u', organizationId: null, isSuperAdmin: false })).toBe(
        false,
      )
      expect(isMcpCallerDenial(null)).toBe(false)
    })

    it('refuses a 2026-07-28 request without a caller before any server is built', async () => {
      const create = jest.spyOn(factory, 'create')
      const { res } = createResponse()

      await controller.handle(
        createRequest({
          headers: modernHeaders('tools/list'),
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: { _meta: ENVELOPE } },
        }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(401)
      expect(create).not.toHaveBeenCalled()
    })

    it('builds the server for the token caller and its organization, on both eras', async () => {
      const create = jest.spyOn(factory, 'create')
      const caller = {
        user: { id: 'user-123', isSuperAdmin: true },
        apiTokenOrganizationId: 'org-123',
      }

      const legacy = await connectClient(controller, caller)
      await legacy.listTools()
      await legacy.close()
      const modern = await connectClient(controller, caller, { mode: { pin: MODERN } })
      await modern.listTools()
      await modern.close()

      expect(create).toHaveBeenCalled()
      for (const [auth] of create.mock.calls) {
        expect(auth).toEqual({ userId: 'user-123', organizationId: 'org-123', isSuperAdmin: true })
      }
    })

    it('does not promote organization all-manage permissions to platform MCP access', async () => {
      const create = jest.spyOn(factory, 'create')
      const user = {
        id: 'user-123',
        organizations: [{ role: { permissions: [{ subject: 'all', action: 'manage' }] } }],
      }

      const client = await connectClient(controller, { user }, { mode: { pin: MODERN } })
      await client.listTools()
      await client.close()

      expect(create).toHaveBeenCalledWith({
        userId: 'user-123',
        organizationId: null,
        isSuperAdmin: false,
      })
    })
  })

  describe('request bodies', () => {
    const caller = { user: { id: 'user-123' }, apiTokenOrganizationId: 'org-123' }

    it.each([
      ['no body (not JSON, so the parser left none)', undefined],
      ['a string', 'tools/list'],
      ['a number', 42],
      ['null', null],
    ])('answers %s with 400 before building a server', async (_label, body) => {
      const create = jest.spyOn(factory, 'create')
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({ ...caller, headers: { 'content-type': 'text/plain' }, body }),
        res,
      )

      expect(captured.status).toBe(400)
      expect(JSON.parse(captured.body)).toEqual({
        error: 'Bad Request',
        message: 'Invalid JSON-RPC request body',
      })
      expect(create).not.toHaveBeenCalled()
    })
  })

  describe('request size and rate', () => {
    const caller = { user: { id: 'user-123' }, apiTokenOrganizationId: 'org-123' }
    const tools = (n = 1) =>
      Array.from({ length: n }, (_, i) => ({
        jsonrpc: '2.0',
        id: i + 1,
        method: 'tools/list',
      }))

    function controllerWith(overrides: Record<string, unknown>) {
      const options = createSpecOptions({ data }, { tools: specTools(data), ...overrides })
      const created = new McpController(new McpServerFactory(options), options)
      controllers.push(created)
      return created
    }
    const controllers: McpController[] = []
    afterEach(async () => {
      await Promise.all(controllers.splice(0).map(created => created.onModuleDestroy()))
    })

    it('refuses a body over 1 MB by default with 413, by its declared length', async () => {
      expect(DEFAULT_MCP_MAX_BODY_BYTES).toBe(1024 * 1024)
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({
          ...caller,
          headers: { 'content-length': String(DEFAULT_MCP_MAX_BODY_BYTES + 1) },
          body: tools()[0],
        }),
        res,
      )

      expect(captured.status).toBe(413)
      expect(JSON.parse(captured.body)).toEqual({
        error: 'Payload Too Large',
        message: `The request body is over ${DEFAULT_MCP_MAX_BODY_BYTES} bytes`,
      })
    })

    it('measures a body sent without a length, and takes maxBodyBytes', async () => {
      const small = controllerWith({ maxBodyBytes: 200 })
      const big = createResponse()
      await small.handle(createRequest({ ...caller, body: tools(5) }), big.res)
      expect(big.captured.status).toBe(413)

      const fits = createResponse()
      await small.handle(createRequest({ ...caller, body: tools(1) }), fits.res)
      expect(fits.captured.status).toBe(200)
    })

    it('does not limit the request rate unless rateLimitPerMinute is set', async () => {
      for (let i = 0; i < 30; i++) {
        const { res, captured } = createResponse()
        await controller.handle(createRequest({ ...caller, body: tools()[0] }), res)
        expect(captured.status).toBe(200)
      }
    })

    it('answers a caller over rateLimitPerMinute with 429 and Retry-After, per user', async () => {
      const limited = controllerWith({ rateLimitPerMinute: 2 })
      const send = async (user: string) => {
        const { res, captured } = createResponse()
        await limited.handle(createRequest({ user: { id: user }, body: tools()[0] }), res)
        return captured
      }

      expect((await send('user-1')).status).toBe(200)
      expect((await send('user-1')).status).toBe(200)
      const refused = await send('user-1')
      expect(refused.status).toBe(429)
      expect(Number(refused.headers['retry-after'])).toBeGreaterThan(0)
      expect(Number(refused.headers['retry-after'])).toBeLessThanOrEqual(60)
      expect(JSON.parse(refused.body)).toEqual({
        error: 'Too Many Requests',
        message: 'Over 2 MCP requests a minute',
      })
      expect((await send('user-2')).status).toBe(200)
    })
  })

  describe('McpRateLimiter', () => {
    it('opens a new window a minute after the last one started', () => {
      let now = 0
      const limiter = new McpRateLimiter(1, () => now)
      expect(limiter.take('a')).toBe(0)
      now = 15_000
      expect(limiter.take('a')).toBe(45)
      now = 60_000
      expect(limiter.take('a')).toBe(0)
    })

    it('takes a window other than a minute', () => {
      let now = 0
      const limiter = new McpRateLimiter(2, () => now, 3_600_000)
      expect(limiter.take('ip')).toBe(0)
      expect(limiter.take('ip')).toBe(0)
      now = 600_000
      expect(limiter.take('ip')).toBe(3000)
      now = 3_600_000
      expect(limiter.take('ip')).toBe(0)
    })

    it('keeps at most 10,000 callers, forgetting the oldest windows first', () => {
      let now = 0
      const limiter = new McpRateLimiter(1, () => now)
      for (let i = 0; i < 10_001; i++) limiter.take(`user-${i}`)
      expect(limiter.size).toBe(10_000)
      expect(limiter.take('user-0')).toBe(0)
      now = 60_000
      limiter.take('user-new')
      expect(limiter.size).toBeLessThanOrEqual(10_000)
    })
  })

  describe('MCP 2026-07-28 (modern) transport', () => {
    const caller = { user: { id: 'user-123' }, apiTokenOrganizationId: 'org-123' }

    it('answers server/discover with the supported version, capabilities and server identity', async () => {
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({
          ...caller,
          headers: modernHeaders('server/discover'),
          body: { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: ENVELOPE } },
        }),
        res,
      )

      expect(captured.status).toBe(200)
      expect(captured.headers['content-type']).toContain('application/json')
      const { result } = JSON.parse(captured.body)
      expect(result.supportedVersions).toContain(MODERN)
      expect(result.capabilities).toEqual({ tools: { listChanged: false } })
      expect(result.resultType).toBe('complete')
      expect(result.ttlMs).toBe(0)
      expect(result.cacheScope).toBe('private')
      expect(result._meta['io.modelcontextprotocol/serverInfo']).toEqual({
        name: 'nestled',
        version: '1.0.0',
      })
    })

    it('negotiates the modern era from a client in auto mode (server/discover probe)', async () => {
      const client = await connectClient(controller, caller, { mode: 'auto' })

      expect(client.getProtocolEra()).toBe('modern')
      await client.close()
    })

    it('lists and calls tools with no initialize handshake', async () => {
      const client = await connectClient(controller, caller, { mode: { pin: MODERN } })

      const { tools } = await client.listTools()
      expect(tools.map(tool => tool.name)).toEqual(['get_organization', 'get_profile'])

      const result = await client.callTool({ name: 'get_organization', arguments: {} })
      expect(result.isError).toBeFalsy()
      expect(JSON.parse((result.content as Array<{ text: string }>)[0].text)).toEqual(
        expect.objectContaining({ id: 'org-123' }),
      )
      expect(data.organization.findFirst).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { id: 'org-123', members: { some: { userId: 'user-123' } } },
        }),
      )
      await client.close()
    })

    it('validates tool arguments against the tool input schema', async () => {
      const client = await connectClient(
        controller,
        { user: { id: 'user-123' }, apiTokenOrganizationId: null },
        { mode: { pin: MODERN } },
      )

      const result = await client.callTool({
        name: 'list_organizations',
        arguments: { limit: 500 },
      })

      expect(result.isError).toBe(true)
      expect(data.organizationMember.findMany).not.toHaveBeenCalled()
      await client.close()
    })

    it('answers an unsupported protocol version with -32022 and the supported list', async () => {
      const { res, captured } = createResponse()
      const version = '2099-01-01'

      await controller.handle(
        createRequest({
          ...caller,
          headers: { ...modernHeaders('tools/list'), 'mcp-protocol-version': version },
          body: {
            jsonrpc: '2.0',
            id: 7,
            method: 'tools/list',
            params: { _meta: { ...ENVELOPE, 'io.modelcontextprotocol/protocolVersion': version } },
          },
        }),
        res,
      )

      expect(captured.status).toBe(400)
      expect(JSON.parse(captured.body)).toEqual({
        jsonrpc: '2.0',
        id: 7,
        error: expect.objectContaining({
          code: -32022,
          data: { supported: [MODERN], requested: version },
        }),
      })
    })

    it('rejects a modern request whose required headers are missing with -32020', async () => {
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({
          ...caller,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { jsonrpc: '2.0', id: 8, method: 'tools/list', params: { _meta: ENVELOPE } },
        }),
        res,
      )

      expect(captured.status).toBe(400)
      expect(JSON.parse(captured.body).error.code).toBe(-32020)
    })

    it('refuses subscriptions/listen in-band instead of holding a stream open', async () => {
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({
          ...caller,
          headers: modernHeaders('subscriptions/listen'),
          body: {
            jsonrpc: '2.0',
            id: 9,
            method: 'subscriptions/listen',
            params: { _meta: ENVELOPE, notifications: { toolsListChanged: true } },
          },
        }),
        res,
      )

      expect(captured.status).toBe(200)
      expect(captured.headers['content-type']).toContain('application/json')
      expect(JSON.parse(captured.body).error.code).toBe(-32603)
    })
  })

  describe('2025-era (legacy) transport', () => {
    const caller = { user: { id: 'user-123' }, apiTokenOrganizationId: 'org-123' }

    it('completes the initialize handshake and serves tools to an older-revision client', async () => {
      const client = await connectClient(controller, caller)

      expect(client.getProtocolEra()).toBe('legacy')
      const { tools } = await client.listTools()
      expect(tools.map(tool => tool.name)).toEqual(['get_organization', 'get_profile'])
      const result = await client.callTool({ name: 'get_profile', arguments: {} })
      expect(result.isError).toBeFalsy()
      await client.close()
    })

    it('answers a hand-rolled JSON-only request with a plain JSON body', async () => {
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({
          ...caller,
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: { jsonrpc: '2.0', id: 1, method: 'tools/list' },
        }),
        res,
      )

      expect(captured.status).toBe(200)
      expect(captured.headers['content-type']).toBe('application/json')
      const body = JSON.parse(captured.body)
      expect(body.id).toBe(1)
      expect(body.result.tools).toHaveLength(2)
      expect(body.result.resultType).toBeUndefined()
    })

    it('answers a JSON-RPC batch with an array of responses', async () => {
      const { res, captured } = createResponse()

      await controller.handle(
        createRequest({
          ...caller,
          body: [
            { jsonrpc: '2.0', id: 1, method: 'tools/list' },
            { jsonrpc: '2.0', id: 2, method: 'ping' },
          ],
        }),
        res,
      )

      expect(captured.status).toBe(200)
      expect(JSON.parse(captured.body).map((response: { id: number }) => response.id)).toEqual([
        1, 2,
      ])
    })

    it('returns no content for notification-only requests', async () => {
      const { res } = createResponse()

      await controller.handle(
        createRequest({ ...caller, body: { jsonrpc: '2.0', method: 'notifications/initialized' } }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(204)
      expect(res.send).toHaveBeenCalled()
    })

    it('answers a request no server answers in time with JSON-RPC errors and HTTP 504', async () => {
      jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] })
      try {
        // A server that accepts the messages and never answers them.
        const server = {
          connect: jest.fn(async () => undefined),
          close: jest.fn(async () => undefined),
        }
        jest.spyOn(factory, 'create').mockReturnValue(server as any)
        const { res, captured } = createResponse()

        const handled = controller.handle(
          createRequest({
            ...caller,
            body: [
              { jsonrpc: '2.0', id: 1, method: 'tools/list' },
              { jsonrpc: '2.0', id: 'b', method: 'ping' },
            ],
          }),
          res,
        )
        await jest.advanceTimersByTimeAsync(MCP_RESPONSE_TIMEOUT_MS)
        await handled

        expect(captured.status).toBe(504)
        expect(JSON.parse(captured.body)).toEqual([
          { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'MCP response timeout' } },
          { jsonrpc: '2.0', id: 'b', error: { code: -32000, message: 'MCP response timeout' } },
        ])
        expect(server.close).toHaveBeenCalled()
      } finally {
        jest.useRealTimers()
      }
    })

    it('returns an internal error when request handling fails before headers are sent', async () => {
      const server = {
        connect: jest.fn().mockRejectedValue(new Error('connect failed')),
        close: jest.fn().mockResolvedValue(undefined),
      }
      jest.spyOn(factory, 'create').mockReturnValue(server as any)
      const { res } = createResponse()

      await controller.handle(
        createRequest({ ...caller, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } }),
        res,
      )

      expect(res.status).toHaveBeenCalledWith(500)
      expect(res.json).toHaveBeenCalledWith({ error: 'Internal server error' })
      expect(server.close).toHaveBeenCalled()
    })
  })
})

describe('McpController during an outage', () => {
  const outage = () => Object.assign(new Error('db.internal:5432 refused'), { code: 'P1001' })
  const legacy = { jsonrpc: '2.0', id: 1, method: 'tools/list' }
  const modern = { ...legacy, params: { _meta: ENVELOPE } }
  const modernHeaders = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'mcp-protocol-version': MODERN,
    'mcp-method': 'tools/list',
  }

  async function answer(
    body: unknown,
    headers: Record<string, string>,
    break_: { resolveCaller?: () => Promise<never>; create?: () => never },
  ) {
    const options = { ...createSpecOptions({ data: createData() as any }), tools: [] } as any
    if (break_.resolveCaller) options.resolveCaller = break_.resolveCaller
    const factory = new McpServerFactory(options)
    if (break_.create) jest.spyOn(factory, 'create').mockImplementation(break_.create)
    const controller = new McpController(factory, options)
    jest.spyOn((controller as any).logger, 'error').mockImplementation(() => undefined)
    const { res, captured } = createResponse()
    await controller.handle(createRequest({ body, headers, user: { id: 'user-123' } }), res)
    return captured
  }

  it.each([
    ['a 2025-era request', legacy, {}],
    ['a 2026-07-28 request', modern, modernHeaders],
  ])('answers %s with 503 and Retry-After, and no detail', async (_name, body, headers) => {
    const captured = await answer(body, headers, {
      create: () => {
        throw outage()
      },
    })
    expect(captured.status).toBe(503)
    expect(Number(captured.headers['retry-after'])).toBeGreaterThan(0)
    expect(captured.body).not.toContain('db.internal')
  })

  it('answers 503 when the caller cannot be looked up, not 401 or 500', async () => {
    const captured = await answer(legacy, {}, { resolveCaller: () => Promise.reject(outage()) })
    expect(captured.status).toBe(503)
  })

  it('leaves any other lookup failure to the app', async () => {
    const bug = new Error('bug')
    await expect(answer(legacy, {}, { resolveCaller: () => Promise.reject(bug) })).rejects.toBe(bug)
  })

  it('still answers 500 to a 2026-07-28 request when the failure is not an outage', async () => {
    const captured = await answer(modern, modernHeaders, {
      create: () => {
        throw new Error('bug')
      },
    })
    expect(captured.status).toBe(500)
  })
})

describe('JsonRequestTransport', () => {
  it('rejects with a JSON-RPC error for every request, and forgets them, when none is answered', async () => {
    jest.useFakeTimers()
    try {
      const transport = new JsonRequestTransport()
      const answered = transport.handleBody({ jsonrpc: '2.0', id: 7, method: 'tools/list' })
      const outcome = answered.catch((err: unknown) => err)
      jest.advanceTimersByTime(MCP_RESPONSE_TIMEOUT_MS)

      const err = await outcome
      expect(err).toBeInstanceOf(McpResponseTimeoutError)
      expect((err as McpResponseTimeoutError).responseBody).toEqual({
        jsonrpc: '2.0',
        id: 7,
        error: { code: -32000, message: 'MCP response timeout' },
      })
      expect((transport as any).pending.size).toBe(0)
    } finally {
      jest.useRealTimers()
    }
  })

  it('forgets answered requests too', async () => {
    const transport = new JsonRequestTransport()
    transport.onmessage = message => {
      void transport.send({ jsonrpc: '2.0', id: (message as any).id, result: {} })
    }
    await expect(transport.handleBody({ jsonrpc: '2.0', id: 1, method: 'ping' })).resolves.toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    })
    expect((transport as any).pending.size).toBe(0)
  })
})
