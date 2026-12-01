import { Test, TestingModule } from '@nestjs/testing'
import { createHash } from 'node:crypto'
import {
  MAX_PENDING_AUTH_CODES,
  MAX_PENDING_AUTH_CODES_PER_USER,
  MAX_PENDING_AUTHORIZATIONS,
  MAX_PENDING_AUTHORIZATIONS_PER_USER,
  McpOAuthService,
  OAuthClientError,
  sanitizeClientName,
  DEFAULT_ACCESS_TOKEN_TTL_DAYS,
} from './mcp-oauth.service'
import { InMemoryMcpOAuthRecordStore } from './mcp-oauth-store'
import { ClientMetadataError, ClientMetadataUnavailableError } from './mcp-client-metadata'
import { MCP_MODULE_OPTIONS } from './mcp-options'
import { createSpecOptions } from '../testing/prisma-shaped-host'

describe('McpOAuthService', () => {
  let service: McpOAuthService
  let mockData: any
  let mockApiTokensService: { generateApiToken: jest.Mock }
  let mockConfig: { get: jest.Mock }

  beforeEach(async () => {
    const clientRows = new Map<string, any>()
    mockData = {
      mcpOAuthClient: {
        create: jest.fn(async ({ data }: any) => {
          clientRows.set(data.id, { ...data })
          return clientRows.get(data.id)
        }),
        findUnique: jest.fn(async ({ where }: any) => clientRows.get(where.id) ?? null),
        updateMany: jest.fn(async ({ where, data }: any) => {
          const row = clientRows.get(where.id)
          if (row) Object.assign(row, data)
          return { count: row ? 1 : 0 }
        }),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
      organizationMember: {
        findMany: jest.fn(),
        findFirst: jest.fn(),
      },
      user: {
        findUnique: jest.fn(),
      },
    }
    mockApiTokensService = {
      generateApiToken: jest.fn(),
    }
    mockConfig = {
      get: jest.fn(),
    }

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        McpOAuthService,
        {
          provide: MCP_MODULE_OPTIONS,
          useValue: createSpecOptions({
            data: mockData,
            apiTokens: mockApiTokensService,
            config: mockConfig,
          }),
        },
      ],
    }).compile()

    service = module.get<McpOAuthService>(McpOAuthService)
  })

  describe('Client Registration', () => {
    it('should store a client and return it by id', async () => {
      const client = await service.registerClient('Test App', ['https://example.com/callback'])
      expect(client.clientName).toBe('Test App')
      expect(client.redirectUris).toEqual(['https://example.com/callback'])
      expect(client.clientId).toMatch(/^[a-f0-9]{32}$/)
      expect(mockData.mcpOAuthClient.create).toHaveBeenCalledWith({
        data: {
          id: client.clientId,
          clientName: 'Test App',
          redirectUris: ['https://example.com/callback'],
        },
        select: { id: true, clientName: true, redirectUris: true },
      })
      await expect(service.getClient(client.clientId)).resolves.toEqual(client)
    })

    it('should return undefined for an unknown client id, without a query for a non-DCR id', async () => {
      await expect(service.getClient('0'.repeat(32))).resolves.toBeUndefined()
      await expect(service.getClient('nonexistent')).resolves.toBeUndefined()
      expect(mockData.mcpOAuthClient.findUnique).toHaveBeenCalledTimes(1)
    })

    it('should register multiple clients independently', async () => {
      const a = await service.registerClient('App A', ['https://a.example.com/cb'])
      const b = await service.registerClient('App B', ['https://b.example.com/cb'])
      expect(a.clientId).not.toBe(b.clientId)
      expect((await service.getClient(a.clientId))?.clientName).toBe('App A')
      expect((await service.getClient(b.clientId))?.clientName).toBe('App B')
    })

    it('should bound the stored client name', async () => {
      const client = await service.registerClient(`  ${'x'.repeat(500)}  `, [
        'https://a.example.com/cb',
      ])
      expect(client.clientName).toHaveLength(100)
      expect((await service.registerClient('   ', ['https://a.example.com/cb'])).clientName).toBe(
        'MCP Client',
      )
    })
  })

  describe('Client names', () => {
    it('strips control and bidi-override characters from a registered name, and collapses spaces', async () => {
      const client = await service.registerClient(
        '  Good\u0000App\r\n\tName\u0085\u202Etxt.exe\u2066  ',
        ['https://a.example.com/cb'],
      )
      expect(client.clientName).toBe('Good App Name txt.exe')
      expect(sanitizeClientName('\u0000\u001b\u007f\u009f')).toBe('MCP Client')
      expect(sanitizeClientName(`${'x'.repeat(99)}\u0000y`)).toBe('x'.repeat(99))
      expect(sanitizeClientName('Plain name, accents é and emoji 🙂')).toBe(
        'Plain name, accents é and emoji 🙂',
      )
    })

    it("cleans a metadata document's client_name the same way before it reaches consent", async () => {
      const cimdUrl = 'https://client.example.com/oauth/client.json'
      jest.spyOn((service as any).clientMetadata, 'resolve').mockResolvedValue({
        clientId: cimdUrl,
        clientName: `Example\u202E\nClient${'!'.repeat(300)}`,
        redirectUris: ['https://client.example.com/callback'],
      })
      const client = await service.resolveClientForRedirect(
        cimdUrl,
        'https://client.example.com/callback',
      )
      expect(client.clientName).toBe(`Example Client${'!'.repeat(86)}`)
    })
  })

  describe('Stored registrations: use and pruning', () => {
    it('records use only for DCR ids', async () => {
      const client = await service.registerClient('App', ['https://app.example.com/cb'])
      mockData.mcpOAuthClient.updateMany.mockClear()

      await service.touchClient(client.clientId)
      await service.touchClient('https://client.example.com/client.json')

      expect(mockData.mcpOAuthClient.updateMany).toHaveBeenCalledTimes(1)
      expect(mockData.mcpOAuthClient.updateMany).toHaveBeenCalledWith({
        where: { id: client.clientId },
        data: { lastUsedAt: expect.any(Date) },
      })
    })

    it('does not record use when a client is checked or resolved for a redirect', async () => {
      // /authorize makes these checks before sign-in; counting them as use would let anyone who
      // knows a client id and its redirect URI keep the client from ever being pruned.
      const client = await service.registerClient('App', ['https://app.example.com/cb'])
      mockData.mcpOAuthClient.updateMany.mockClear()

      await service.precheckClient(client.clientId, 'https://app.example.com/cb')
      await service.resolveClientForRedirect(client.clientId, 'https://app.example.com/cb')

      expect(mockData.mcpOAuthClient.updateMany).not.toHaveBeenCalled()
    })

    it('does not record use for a redirect the client did not register', async () => {
      const client = await service.registerClient('App', ['https://app.example.com/cb'])
      mockData.mcpOAuthClient.updateMany.mockClear()

      await expect(
        service.resolveClientForRedirect(client.clientId, 'https://evil.example.com/cb'),
      ).rejects.toBeInstanceOf(OAuthClientError)
      expect(mockData.mcpOAuthClient.updateMany).not.toHaveBeenCalled()
    })

    it('prunes registrations never used within a day, or unused for 30 days', async () => {
      mockData.mcpOAuthClient.deleteMany.mockResolvedValue({ count: 4 })
      const now = Date.UTC(2026, 9, 26)

      await expect(service.pruneStaleClients(now)).resolves.toBe(4)

      expect(mockData.mcpOAuthClient.deleteMany).toHaveBeenCalledWith({
        where: {
          OR: [
            { lastUsedAt: null, createdAt: { lt: new Date(now - 24 * 60 * 60 * 1000) } },
            { lastUsedAt: { lt: new Date(now - 30 * 24 * 60 * 60 * 1000) } },
          ],
        },
      })
    })

    it('prunes from registration at most once an hour, without failing the registration', async () => {
      const prune = jest.spyOn(service, 'pruneStaleClients').mockRejectedValue(new Error('db down'))
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.UTC(2026, 9, 26, 12))
      try {
        await service.registerClient('A', ['https://a.example.com/cb'])
        await service.registerClient('B', ['https://b.example.com/cb'])
        expect(prune).toHaveBeenCalledTimes(1)

        now.mockReturnValue(Date.UTC(2026, 9, 26, 13))
        await expect(service.registerClient('C', ['https://c.example.com/cb'])).resolves.toEqual(
          expect.objectContaining({ clientName: 'C' }),
        )
        expect(prune).toHaveBeenCalledTimes(2)
      } finally {
        now.mockRestore()
      }
    })

    it("caps the total size of a registration's redirect URIs", () => {
      const uri = (i: number) =>
        `https://a.example.com/${String(i).padStart(4, '0')}${'x'.repeat(1000)}`
      expect(service.validateRedirectUris([uri(1), uri(2), uri(3)])).not.toBeNull()
      expect(service.validateRedirectUris([uri(1), uri(2), uri(3), uri(4)])).toBeNull()
    })
  })

  describe('Client resolution for /authorize', () => {
    const cimdUrl = 'https://client.example.com/oauth/client.json'

    it('prechecks DCR clients and URL-shaped client ids without a network request', async () => {
      const client = await service.registerClient('App', ['https://app.example.com/cb'])
      const resolve = jest.spyOn((service as any).clientMetadata, 'resolve')

      await expect(
        service.precheckClient(client.clientId, 'https://app.example.com/cb'),
      ).resolves.toBeUndefined()
      await expect(
        service.precheckClient(client.clientId, 'https://evil.example.com/cb'),
      ).rejects.toMatchObject({ error: 'invalid_request' })
      await expect(
        service.precheckClient(cimdUrl, 'https://client.example.com/cb'),
      ).resolves.toBeUndefined()
      await expect(service.precheckClient(cimdUrl, 'javascript:alert(1)')).rejects.toMatchObject({
        error: 'invalid_request',
      })
      await expect(
        service.precheckClient('unregistered', 'https://app.example.com/cb'),
      ).rejects.toMatchObject({ error: 'invalid_client' })
      await expect(
        service.precheckClient(
          'http://client.example.com/client.json',
          'https://app.example.com/cb',
        ),
      ).rejects.toMatchObject({ error: 'invalid_client' })
      expect(resolve).not.toHaveBeenCalled()
    })

    it('accepts a DCR client only at a redirect_uri it registered', async () => {
      const client = await service.registerClient('App', ['https://app.example.com/cb'])

      await expect(
        service.resolveClientForRedirect(client.clientId, 'https://app.example.com/cb'),
      ).resolves.toEqual(client)
      await expect(
        service.resolveClientForRedirect(client.clientId, 'https://evil.example.com/cb'),
      ).rejects.toEqual(
        new OAuthClientError('invalid_request', 'redirect_uri is not registered for this client'),
      )
    })

    it('lets a loopback redirect use any port (RFC 8252)', async () => {
      const client = await service.registerClient('CLI', ['http://127.0.0.1:33418/callback'])

      await expect(
        service.resolveClientForRedirect(client.clientId, 'http://127.0.0.1:50123/callback'),
      ).resolves.toEqual(client)
      await expect(
        service.resolveClientForRedirect(client.clientId, 'http://127.0.0.1:50123/other'),
      ).rejects.toBeInstanceOf(OAuthClientError)
    })

    it('rejects an unknown DCR client as invalid_client', async () => {
      await expect(
        service.resolveClientForRedirect('unknown', 'https://app.example.com/cb'),
      ).rejects.toMatchObject({ error: 'invalid_client' })
    })

    it('resolves a CIMD client from its metadata document and checks the redirect against it', async () => {
      jest.spyOn((service as any).clientMetadata, 'resolve').mockResolvedValue({
        clientId: cimdUrl,
        clientName: 'Example Client',
        redirectUris: ['https://client.example.com/callback'],
      })

      await expect(
        service.resolveClientForRedirect(cimdUrl, 'https://client.example.com/callback'),
      ).resolves.toMatchObject({ clientId: cimdUrl, clientName: 'Example Client' })
      await expect(
        service.resolveClientForRedirect(cimdUrl, 'https://other.example.com/callback'),
      ).rejects.toMatchObject({ error: 'invalid_request' })
    })

    it('answers a rejected metadata document as invalid_client', async () => {
      jest
        .spyOn((service as any).clientMetadata, 'resolve')
        .mockRejectedValue(
          new ClientMetadataError('Client metadata document client_id does not match its URL'),
        )

      await expect(
        service.resolveClientForRedirect(cimdUrl, 'https://client.example.com/callback'),
      ).rejects.toEqual(
        new OAuthClientError(
          'invalid_client',
          'Client metadata document client_id does not match its URL',
        ),
      )
    })

    it('answers a metadata document that could not be had as temporarily_unavailable', async () => {
      const resolve = jest.spyOn((service as any).clientMetadata, 'resolve')
      resolve.mockRejectedValueOnce(
        new ClientMetadataUnavailableError('Client metadata document fetch failed (503)'),
      )
      await expect(
        service.resolveClientForRedirect(cimdUrl, 'https://client.example.com/callback'),
      ).rejects.toEqual(
        new OAuthClientError(
          'temporarily_unavailable',
          'Client metadata document fetch failed (503)',
        ),
      )

      // Our own failure says nothing about the client either.
      resolve.mockRejectedValueOnce(new TypeError('unexpected'))
      await expect(
        service.resolveClientForRedirect(cimdUrl, 'https://client.example.com/callback'),
      ).rejects.toMatchObject({ error: 'temporarily_unavailable' })
    })

    it('validates DCR redirect_uris', () => {
      expect(service.validateRedirectUris(['https://app.example.com/cb'])).toEqual([
        'https://app.example.com/cb',
      ])
      expect(service.validateRedirectUris(['http://localhost:8080/cb'])).toEqual([
        'http://localhost:8080/cb',
      ])
      // A private-use scheme only with allowPrivateUseRedirectSchemes (see Redirect URI safety).
      expect(service.validateRedirectUris(['com.example.app:/oauth'])).toBeNull()
      expect(service.validateRedirectUris([])).toBeNull()
      expect(service.validateRedirectUris(undefined)).toBeNull()
      expect(service.validateRedirectUris(['http://app.example.com/cb'])).toBeNull()
      expect(service.validateRedirectUris(['javascript:alert(1)'])).toBeNull()
      expect(service.validateRedirectUris([42])).toBeNull()
      expect(service.validateRedirectUris([`https://a.example.com/${'x'.repeat(2048)}`])).toBeNull()
      expect(
        service.validateRedirectUris(
          Array.from({ length: 11 }, (_, i) => `https://a.example.com/${i}`),
        ),
      ).toBeNull()
    })
  })

  describe('Discovery metadata', () => {
    const req = {
      protocol: 'https',
      get: (name: string) => (name === 'host' ? 'api.example.com' : undefined),
    }

    it('advertises CIMD, RFC 9207 iss and the deprecated DCR endpoint', () => {
      expect(service.buildAuthorizationServerMetadata(req)).toEqual(
        expect.objectContaining({
          issuer: 'https://api.example.com/api/mcp',
          authorization_endpoint: 'https://api.example.com/api/mcp/authorize',
          token_endpoint: 'https://api.example.com/api/mcp/token',
          registration_endpoint: 'https://api.example.com/api/mcp/register',
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
          client_id_metadata_document_supported: true,
          authorization_response_iss_parameter_supported: true,
        }),
      )
    })

    it('names the authorization server in the protected resource metadata', () => {
      expect(service.buildProtectedResourceMetadata(req)).toEqual({
        resource: 'https://api.example.com/api/mcp',
        authorization_servers: ['https://api.example.com/api/mcp'],
        bearer_methods_supported: ['header'],
      })
    })
  })

  describe('Auth Code Lifecycle', () => {
    const baseParams = {
      userId: 'user-1',
      authGeneration: 0,
      organizationId: 'org-1',
      clientId: 'client-1',
      redirectUri: 'https://example.com/cb',
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
      scope: 'openid',
      resource: 'https://api.example.com/api/mcp',
    }

    it('should create and consume an auth code', async () => {
      const code = await service.createAuthCode(baseParams)
      expect(code).toHaveLength(64)
      const result = await service.consumeAuthCode(code)
      expect(result).toMatchObject(baseParams)
    })

    it('should return null for unknown code', async () => {
      await expect(service.consumeAuthCode('bad-code')).resolves.toBeNull()
      await expect(service.consumeAuthCode('')).resolves.toBeNull()
    })

    it('should only allow a code to be consumed once', async () => {
      const code = await service.createAuthCode(baseParams)
      expect(await service.consumeAuthCode(code)).not.toBeNull()
      expect(await service.consumeAuthCode(code)).toBeNull()
    })

    it('should return null for an expired code', async () => {
      const code = await service.createAuthCode(baseParams)
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 5 * 60 * 1000)
      try {
        await expect(service.consumeAuthCode(code)).resolves.toBeNull()
      } finally {
        now.mockRestore()
      }
    })

    it('should store organizationId as null when not provided', async () => {
      const code = await service.createAuthCode({ ...baseParams, organizationId: null })
      const result = await service.consumeAuthCode(code)
      expect(result?.organizationId).toBeNull()
    })
  })

  describe('Shared code and consent stores', () => {
    const codeParams = {
      userId: 'user-1',
      authGeneration: 0,
      organizationId: null,
      clientId: 'client-1',
      redirectUri: 'https://example.com/cb',
      codeChallenge: 'challenge',
      codeChallengeMethod: 'S256',
      scope: 'openid',
      resource: 'https://api.example.com/api/mcp',
    }
    const pendingParams = {
      userId: 'user-1',
      sessionId: 'session-1',
      authGeneration: 0,
      clientId: 'client-1',
      clientName: 'Client',
      redirectUri: 'https://example.com/cb',
      state: null,
      codeChallenge: 'challenge',
      scope: 'openid',
      requestedOrganizationId: null,
      issuer: 'https://api.example.com/api/mcp',
      resource: 'https://api.example.com/api/mcp',
    }

    /** Two services (two API instances) over the same host stores. */
    function twoInstances() {
      const codes = new InMemoryMcpOAuthRecordStore<any>()
      const pending = new InMemoryMcpOAuthRecordStore<any>()
      const options = createSpecOptions({ data: mockData })
      const oauth = { ...options.oauth, codes, pending }
      const make = () => new McpOAuthService({ ...options, oauth })
      return { codes, pending, a: make(), b: make() }
    }

    it('redeems on one instance a code issued on another', async () => {
      const { a, b } = twoInstances()
      const code = await a.createAuthCode(codeParams)
      await expect(b.consumeAuthCode(code)).resolves.toMatchObject(codeParams)
      await expect(a.consumeAuthCode(code)).resolves.toBeNull()
    })

    it('decides on one instance a consent request made on another, once', async () => {
      const { a, b } = twoInstances()
      const created = await a.createPendingAuthorization(pendingParams)
      await expect(b.getPendingAuthorization(created.id)).resolves.toMatchObject({
        ...pendingParams,
        id: created.id,
        csrfToken: created.csrfToken,
      })
      await expect(b.takePendingAuthorization(created.id)).resolves.toMatchObject({
        id: created.id,
      })
      await expect(a.takePendingAuthorization(created.id)).resolves.toBeNull()
    })

    it('keys records by the SHA-256 of the secret, never the secret itself', async () => {
      const codes = { create: jest.fn(), find: jest.fn(), take: jest.fn(), prune: jest.fn() }
      const pending = { create: jest.fn(), find: jest.fn(), take: jest.fn(), prune: jest.fn() }
      const options = createSpecOptions({ data: mockData })
      const svc = new McpOAuthService({ ...options, oauth: { ...options.oauth, codes, pending } })

      const code = await svc.createAuthCode(codeParams)
      const created = await svc.createPendingAuthorization(pendingParams)

      const sha = (value: string) => createHash('sha256').update(value).digest('hex')
      expect(codes.create).toHaveBeenCalledWith(sha(code), expect.not.objectContaining({ code }))
      expect(pending.create.mock.calls[0][0]).toBe(sha(created.id))
      expect(JSON.stringify(pending.create.mock.calls[0][1])).not.toContain(created.id)
      expect(JSON.stringify(codes.create.mock.calls[0][1])).not.toContain(code)
    })

    it('sweeps expired rows and caps the row count after every write, without failing it', async () => {
      const codes = {
        create: jest.fn(),
        find: jest.fn(),
        take: jest.fn(),
        prune: jest.fn().mockRejectedValue(new Error('db down')),
      }
      const pending = { create: jest.fn(), find: jest.fn(), take: jest.fn(), prune: jest.fn() }
      const options = createSpecOptions({ data: mockData })
      const svc = new McpOAuthService({ ...options, oauth: { ...options.oauth, codes, pending } })

      await expect(svc.createAuthCode(codeParams)).resolves.toHaveLength(64)
      await svc.createPendingAuthorization(pendingParams)

      expect(codes.prune).toHaveBeenCalledWith({
        expiredBefore: expect.any(Date),
        keepNewest: MAX_PENDING_AUTH_CODES,
        user: { userId: 'user-1', keepNewest: MAX_PENDING_AUTH_CODES_PER_USER },
      })
      expect(pending.prune).toHaveBeenCalledWith({
        expiredBefore: expect.any(Date),
        keepNewest: MAX_PENDING_AUTHORIZATIONS,
        user: { userId: 'user-1', keepNewest: MAX_PENDING_AUTHORIZATIONS_PER_USER },
      })
    })

    it.each([
      ['the in-memory store', () => twoInstances().a],
      ['the Prisma-shaped store', () => service],
    ])(
      "with %s, a user filling its quota drops only its own oldest, never another user's",
      async (_label, make) => {
        const svc = make()
        const userB = await svc.createPendingAuthorization({ ...pendingParams, userId: 'user-b' })
        const codeB = await svc.createAuthCode({ ...codeParams, userId: 'user-b' })

        const pendingA: string[] = []
        const codesA: string[] = []
        for (let i = 0; i < MAX_PENDING_AUTHORIZATIONS_PER_USER + 5; i++) {
          pendingA.push((await svc.createPendingAuthorization(pendingParams)).id)
          codesA.push(await svc.createAuthCode(codeParams))
        }

        // B's consent request and code survive A's flood.
        await expect(svc.getPendingAuthorization(userB.id)).resolves.toMatchObject({
          userId: 'user-b',
        })
        // A keeps exactly its newest MAX_*_PER_USER of each.
        const live = async (ids: string[]) =>
          (await Promise.all(ids.map(id => svc.getPendingAuthorization(id)))).filter(Boolean).length
        expect(await live(pendingA)).toBe(MAX_PENDING_AUTHORIZATIONS_PER_USER)
        await expect(svc.getPendingAuthorization(pendingA[0])).resolves.toBeNull()
        await expect(
          svc.getPendingAuthorization(pendingA[pendingA.length - 1]),
        ).resolves.not.toBeNull()

        await expect(svc.consumeAuthCode(codesA[0])).resolves.toBeNull()
        await expect(svc.consumeAuthCode(codesA[codesA.length - 1])).resolves.not.toBeNull()
        await expect(svc.consumeAuthCode(codeB)).resolves.toMatchObject({ userId: 'user-b' })
      },
    )
  })

  describe('InMemoryMcpOAuthRecordStore', () => {
    type Row = { expiresAt: Date; userId: string }
    const record = (expiresInMs: number, userId = 'user-1'): Row => ({
      expiresAt: new Date(Date.now() + expiresInMs),
      userId,
    })

    it('takes a record at most once, and never an expired one', async () => {
      const store = new InMemoryMcpOAuthRecordStore<Row>()
      await store.create('live', record(60_000))
      await store.create('dead', record(-1))
      await expect(store.create('live', record(60_000))).rejects.toThrow()
      await expect(store.find('dead', new Date())).resolves.toBeNull()
      await expect(store.take('dead', new Date())).resolves.toBeNull()
      await expect(store.find('live', new Date())).resolves.not.toBeNull()
      await expect(store.take('live', new Date())).resolves.not.toBeNull()
      await expect(store.take('live', new Date())).resolves.toBeNull()
      await expect(store.take('missing', new Date())).resolves.toBeNull()
    })

    it('prunes expired records, then the oldest past the cap', async () => {
      const store = new InMemoryMcpOAuthRecordStore<Row>()
      await store.create('expired', record(-1))
      await store.create('oldest', record(60_000))
      await store.create('middle', record(60_000))
      await store.create('newest', record(60_000))

      await expect(store.prune({ expiredBefore: new Date(), keepNewest: 2 })).resolves.toBe(2)
      expect(store.size).toBe(2)
      await expect(store.find('oldest', new Date())).resolves.toBeNull()
      await expect(store.find('newest', new Date())).resolves.not.toBeNull()
    })

    it("caps one user's records before the global cap, leaving other users' alone", async () => {
      const store = new InMemoryMcpOAuthRecordStore<Row>()
      await store.create('b-old', record(60_000, 'user-b'))
      await store.create('a-1', record(60_000, 'user-a'))
      await store.create('a-2', record(60_000, 'user-a'))
      await store.create('a-3', record(60_000, 'user-a'))

      await expect(
        store.prune({
          expiredBefore: new Date(),
          keepNewest: 100,
          user: { userId: 'user-a', keepNewest: 2 },
        }),
      ).resolves.toBe(1)
      await expect(store.find('a-1', new Date())).resolves.toBeNull()
      await expect(store.find('b-old', new Date())).resolves.not.toBeNull()
      await expect(store.find('a-3', new Date())).resolves.not.toBeNull()
    })
  })

  describe('PKCE Verification', () => {
    it('should verify S256 code challenge correctly', () => {
      const verifier = 'fake-pkce-verifier-for-tests-only-0000000000000'
      const challenge = createHash('sha256').update(verifier).digest('base64url')
      expect(service.verifyPkce(verifier, challenge, 'S256')).toBe(true)
    })

    it('should reject wrong verifier for S256', () => {
      const challenge = createHash('sha256').update('correct').digest('base64url')
      expect(service.verifyPkce('wrong', challenge, 'S256')).toBe(false)
    })

    it('should refuse the plain method even when verifier equals challenge', () => {
      expect(service.verifyPkce('secret', 'secret', 'plain')).toBe(false)
    })

    it('should accept only S256 with a well-formed challenge', () => {
      const challenge = createHash('sha256').update('verifier').digest('base64url')
      expect(service.isAcceptablePkce(challenge, 'S256')).toBe(true)
      expect(service.isAcceptablePkce(challenge, 'plain')).toBe(false)
      expect(service.isAcceptablePkce(challenge, undefined)).toBe(false)
      expect(service.isAcceptablePkce(undefined, 'S256')).toBe(false)
      expect(service.isAcceptablePkce('too-short', 'S256')).toBe(false)
    })

    it('should accept only a challenge shaped like an S256 digest (43 base64url characters)', () => {
      const challenge = createHash('sha256').update('verifier').digest('base64url')
      expect(challenge).toHaveLength(43)
      // 43-128 unreserved characters is a valid `plain` challenge, never a SHA-256 digest.
      expect(service.isAcceptablePkce(`${challenge}A`, 'S256')).toBe(false)
      expect(service.isAcceptablePkce('a'.repeat(128), 'S256')).toBe(false)
      expect(service.isAcceptablePkce(`${challenge.slice(0, 42)}.`, 'S256')).toBe(false)
      expect(service.isAcceptablePkce(`${challenge.slice(0, 42)}~`, 'S256')).toBe(false)
      expect(service.isAcceptablePkce(`${challenge.slice(0, 42)}=`, 'S256')).toBe(false)
    })

    it('should refuse a code_verifier outside RFC 7636 (43-128 unreserved characters)', () => {
      const pkcePair = (verifier: string) =>
        [verifier, createHash('sha256').update(verifier).digest('base64url'), 'S256'] as const
      expect(service.verifyPkce(...pkcePair('a'.repeat(43)))).toBe(true)
      expect(service.verifyPkce(...pkcePair('A-._~'.repeat(25) + 'abc'))).toBe(true)
      expect(service.verifyPkce(...pkcePair('a'.repeat(42)))).toBe(false)
      expect(service.verifyPkce(...pkcePair('a'.repeat(129)))).toBe(false)
      expect(service.verifyPkce(...pkcePair(`${'a'.repeat(42)} `))).toBe(false)
      expect(service.verifyPkce(...pkcePair(`${'a'.repeat(42)}+`))).toBe(false)
      expect(service.verifyPkce(...pkcePair(`${'a'.repeat(42)}é`))).toBe(false)
      expect(service.verifyPkce(undefined as any, 'x', 'S256')).toBe(false)
    })
  })

  describe('Pending Authorizations', () => {
    const params = {
      userId: 'user-1',
      sessionId: 'session-1',
      authGeneration: 2,
      clientId: 'client-1',
      clientName: 'Client',
      redirectUri: 'https://example.com/cb',
      state: null,
      codeChallenge: 'challenge',
      scope: 'openid',
      requestedOrganizationId: null,
      issuer: 'https://api.example.com/api/mcp',
      resource: 'https://api.example.com/api/mcp',
    }

    it('should create a record with distinct random id and CSRF token and a 10 minute TTL', async () => {
      const before = Date.now()
      const pending = await service.createPendingAuthorization(params)
      expect(pending.id).not.toBe(pending.csrfToken)
      expect(pending.id.length).toBeGreaterThanOrEqual(43)
      expect(pending.expiresAt.getTime() - before).toBeGreaterThanOrEqual(service.PENDING_TTL_MS)
      expect(pending.expiresAt.getTime() - before).toBeLessThan(service.PENDING_TTL_MS + 1000)
      await expect(service.getPendingAuthorization(pending.id)).resolves.toEqual(pending)
    })

    it('should be taken at most once', async () => {
      const pending = await service.createPendingAuthorization(params)
      await expect(service.takePendingAuthorization(pending.id)).resolves.toEqual(pending)
      await expect(service.takePendingAuthorization(pending.id)).resolves.toBeNull()
      await expect(service.getPendingAuthorization(pending.id)).resolves.toBeNull()
      await expect(service.getPendingAuthorization('')).resolves.toBeNull()
      await expect(service.takePendingAuthorization('')).resolves.toBeNull()
    })

    it('should expire', async () => {
      const pending = await service.createPendingAuthorization(params)
      const now = jest.spyOn(Date, 'now').mockReturnValue(pending.expiresAt.getTime())
      try {
        await expect(service.takePendingAuthorization(pending.id)).resolves.toBeNull()
      } finally {
        now.mockRestore()
      }
    })

    it('should bind to the user, session and auth generation that made it', async () => {
      const pending = await service.createPendingAuthorization(params)
      const claims = { userId: 'user-1', sessionId: 'session-1', authGeneration: 2 }
      expect(service.isPendingBoundTo(pending, claims)).toBe(true)
      expect(service.isPendingBoundTo(pending, { ...claims, userId: 'user-2' })).toBe(false)
      expect(service.isPendingBoundTo(pending, { ...claims, sessionId: 'session-2' })).toBe(false)
      expect(service.isPendingBoundTo(pending, { ...claims, sessionId: undefined })).toBe(false)
      expect(service.isPendingBoundTo(pending, { ...claims, authGeneration: 3 })).toBe(false)
    })

    it('should compare the CSRF token exactly', async () => {
      const pending = await service.createPendingAuthorization(params)
      expect(service.isCsrfTokenValid(pending, pending.csrfToken)).toBe(true)
      expect(service.isCsrfTokenValid(pending, `${pending.csrfToken}x`)).toBe(false)
      expect(service.isCsrfTokenValid(pending, '')).toBe(false)
      expect(service.isCsrfTokenValid(pending, undefined)).toBe(false)
    })
  })

  describe('Redirect URI safety', () => {
    // #64: the acceptable-form rule moved to validateRedirectUris (DCR) and precheckClient.
    it.each(['https://example.com/cb', 'http://127.0.0.1:3333/cb'])('should accept %s', uri =>
      expect(service.validateRedirectUris([uri])).toEqual([uri]),
    )

    it('should accept a private-use scheme only with the module option', () => {
      const relaxed = new McpOAuthService(
        createSpecOptions({ data: {} }, { allowPrivateUseRedirectSchemes: true }),
      )
      expect(service.validateRedirectUris(['com.example.app:/cb'])).toBeNull()
      expect(relaxed.validateRedirectUris(['com.example.app:/cb'])).toEqual(['com.example.app:/cb'])
      expect(relaxed.validateRedirectUris(['example-editor://cb'])).toEqual(['example-editor://cb'])
      expect(relaxed.validateRedirectUris(['ftp://example.com/cb'])).toBeNull()
      expect(
        relaxed.validateRedirectUris(['https://good.example.com@evil.example.com/cb']),
      ).toBeNull()
    })

    it.each([
      'javascript:alert(1)',
      'data:text/html,x',
      'about:blank',
      'not a url',
      'example-editor://cb',
      'ftp://example.com/cb',
      'https://good.example.com@evil.example.com/cb',
      'https://example.com/cb#frag',
    ])('should refuse %s', uri => expect(service.validateRedirectUris([uri])).toBeNull())
  })

  describe('Resource indicators (RFC 8707)', () => {
    const base = 'https://api.example.com/api/mcp'

    it('binds to this endpoint when resource is omitted or names it', () => {
      expect(service.resolveResource(undefined, base)).toBe(base)
      expect(service.resolveResource('', base)).toBe(base)
      expect(service.resolveResource(base, base)).toBe(base)
      expect(service.resolveResource('HTTPS://API.EXAMPLE.COM/api/mcp/', base)).toBe(base)
    })

    it('refuses any other resource', () => {
      expect(service.resolveResource('https://api.example.com', base)).toBeNull()
      expect(service.resolveResource('https://evil.example.com/api/mcp', base)).toBeNull()
      expect(service.resolveResource(`${base}#x`, base)).toBeNull()
      expect(service.resolveResource('mcp', base)).toBeNull()
    })
  })

  describe('Organization Resolution', () => {
    it('should list the user organizations oldest membership first', async () => {
      mockData.organizationMember.findMany.mockResolvedValue([
        { organization: { id: 'org-a', name: 'A' } },
        { organization: { id: 'org-b', name: 'B' } },
      ])
      await expect(service.listUserOrganizations('user-1')).resolves.toEqual([
        { id: 'org-a', name: 'A' },
        { id: 'org-b', name: 'B' },
      ])
      expect(mockData.organizationMember.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: 'user-1' }, orderBy: { createdAt: 'asc' } }),
      )
    })

    it('should summarise the account with its primary email', async () => {
      mockData.user.findUnique.mockResolvedValue({
        firstName: 'Ada',
        lastName: null,
        emails: [{ email: 'ada@example.com' }],
      })
      await expect(service.getAccountSummary('user-1')).resolves.toEqual({
        name: 'Ada',
        email: 'ada@example.com',
      })
    })

    it('should validate org membership when member exists', async () => {
      mockData.organizationMember.findFirst.mockResolvedValue({ id: 'mem-1' })
      expect(await service.validateOrgMembership('user-1', 'org-1')).toBe(true)
    })

    it('should return false for non-member', async () => {
      mockData.organizationMember.findFirst.mockResolvedValue(null)
      expect(await service.validateOrgMembership('user-1', 'org-1')).toBe(false)
    })
  })

  describe('Access Token Creation', () => {
    it('should create an org-scoped API token', async () => {
      mockApiTokensService.generateApiToken.mockResolvedValue({ token: 'plain-token-abc' } as any)
      const token = await service.createAccessToken(
        'user-1',
        'org-1',
        2,
        'https://api.example.com/api/mcp',
      )
      expect(token.token).toBe('plain-token-abc')
      // The token is bound to the generation of the session that authorized the code, and to the
      // MCP endpoint (RFC 8707).
      expect(mockApiTokensService.generateApiToken).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ organizationId: 'org-1', expiresAt: token.expiresAt }),
        2,
        { resource: 'https://api.example.com/api/mcp' },
      )
    })

    it('expires tokens after 90 days by default', async () => {
      mockApiTokensService.generateApiToken.mockResolvedValue({ token: 'plain-token' } as any)
      const before = Date.now()
      const { expiresAt } = await service.createAccessToken('user-1', null, 0, 'https://x/api/mcp')
      const days = (expiresAt.getTime() - before) / (24 * 60 * 60 * 1000)
      expect(days).toBeGreaterThanOrEqual(90)
      expect(days).toBeLessThan(90.001)
      expect(DEFAULT_ACCESS_TOKEN_TTL_DAYS).toBe(90)
    })

    it('takes the lifetime from accessTokenTtlDays, a number or a function read per token', async () => {
      const ttlOf = async (accessTokenTtlDays: any) => {
        const options = createSpecOptions(
          { data: mockData, apiTokens: mockApiTokensService },
          { accessTokenTtlDays },
        )
        mockApiTokensService.generateApiToken.mockResolvedValue({ token: 't' } as any)
        const before = Date.now()
        const { expiresAt } = await new McpOAuthService(options).createAccessToken(
          'user-1',
          null,
          0,
          'https://x/api/mcp',
        )
        return Math.round((expiresAt.getTime() - before) / (60 * 60 * 1000)) / 24
      }
      expect(await ttlOf(7)).toBe(7)
      expect(await ttlOf(0.5)).toBe(0.5)
      const settings = jest.fn().mockResolvedValueOnce(30).mockResolvedValueOnce(1)
      expect(await ttlOf(settings)).toBe(30)
      expect(await ttlOf(settings)).toBe(1)
      // Anything but a positive number falls back to the default, rather than an endless token.
      for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, '30', () => null]) {
        expect(await ttlOf(bad)).toBe(90)
      }
    })

    it('reports the expiry the host set, when it returns one', async () => {
      const options = createSpecOptions({ data: mockData })
      const hostExpiry = new Date('2030-01-01T00:00:00Z')
      const svc = new McpOAuthService({
        ...options,
        oauth: {
          ...options.oauth,
          createAccessToken: async () => ({ token: 'host-token', expiresAt: hostExpiry }),
        },
      })
      await expect(svc.createAccessToken('user-1', null, 0, 'https://x/api/mcp')).resolves.toEqual({
        token: 'host-token',
        expiresAt: hostExpiry,
      })
    })

    it('should create a token without org scope when organizationId is null', async () => {
      mockApiTokensService.generateApiToken.mockResolvedValue({ token: 'plain-token-xyz' } as any)
      await service.createAccessToken('user-1', null, 0, 'https://api.example.com/api/mcp')
      expect(mockApiTokensService.generateApiToken).toHaveBeenCalledWith(
        'user-1',
        expect.objectContaining({ organizationId: undefined }),
        0,
        { resource: 'https://api.example.com/api/mcp' },
      )
    })
  })

  describe('getMcpBaseUrl', () => {
    it('should build url from request headers', () => {
      const req = {
        protocol: 'http',
        get: (h: string) => (h === 'host' ? 'localhost:3000' : undefined),
      } as any
      expect(service.getMcpBaseUrl(req)).toBe('http://localhost:3000/api/mcp')
    })

    it('should prefer x-forwarded headers when present', () => {
      const req = {
        protocol: 'http',
        get: (h: string) => {
          if (h === 'x-forwarded-proto') return 'https'
          if (h === 'x-forwarded-host') return 'app.example.com'
          return undefined
        },
      } as any
      expect(service.getMcpBaseUrl(req)).toBe('https://app.example.com/api/mcp')
    })

    it('should use the first entry of a comma-separated forwarding header', () => {
      const req = {
        protocol: 'http',
        get: (h: string) => {
          if (h === 'x-forwarded-proto') return 'https, http'
          if (h === 'x-forwarded-host') return ' app.example.com , internal.example.com'
          return 'internal:3000'
        },
      } as any
      expect(service.getMcpBaseUrl(req)).toBe('https://app.example.com/api/mcp')
      expect(service.buildAuthorizationServerMetadata(req).issuer).toBe(
        'https://app.example.com/api/mcp',
      )
    })

    it('should fall back to config apiUrl when no request provided', () => {
      mockConfig.get.mockReturnValue('https://api.example.com')
      expect(service.getMcpBaseUrl()).toBe('https://api.example.com/api/mcp')
    })
  })
})
