import { createHash } from 'node:crypto'
import { McpOAuthController } from './mcp-oauth.controller'
import { McpOAuthService } from './mcp-oauth.service'
import { mcpOAuthKey, type McpOAuthRecordStore } from './mcp-oauth-store'
import type { McpStoredAuthCode } from './mcp-options'
import { createSpecOptions } from '../testing/prisma-shaped-host'
import {
  fakePrismaRecordTable,
  MCP_OAUTH_CODE_SELECT,
  MCP_OAUTH_PENDING_SELECT,
  prismaMcpOAuthCodeStore,
  prismaMcpOAuthPendingStore,
} from '../testing/prisma-record-store'

const VERIFIER = 'fake-pkce-verifier-for-tests-only-0000000000000'
const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
const REDIRECT_URI = 'https://client.example.com/callback'
const RESOURCE = 'https://api.example.com/api/mcp'
const NOW = new Date('2026-12-02T12:00:00Z')

function code(overrides: Partial<McpStoredAuthCode> = {}): McpStoredAuthCode {
  return {
    userId: 'user-1',
    authGeneration: 0,
    organizationId: null,
    clientId: 'a'.repeat(32),
    redirectUri: REDIRECT_URI,
    codeChallenge: CHALLENGE,
    codeChallengeMethod: 'S256',
    scope: 'openid',
    resource: RESOURCE,
    expiresAt: new Date(NOW.getTime() + 60_000),
    ...overrides,
  }
}

describe('Prisma-shaped code and consent stores (reference implementation)', () => {
  it('redeems a code once, however many replicas try at the same moment', async () => {
    const table = fakePrismaRecordTable('codeHash')
    const store = prismaMcpOAuthCodeStore(table)
    await store.create('key-1', code())

    const results = await Promise.all(Array.from({ length: 10 }, () => store.take('key-1', NOW)))

    expect(results.filter(Boolean)).toHaveLength(1)
    expect(results.find(Boolean)).toEqual(code())
    expect(table.rows.size).toBe(0)
  })

  it('takes with one delete of scalar columns: no relation include, no read before the delete', async () => {
    const table = fakePrismaRecordTable('codeHash')
    const store = prismaMcpOAuthCodeStore(table)
    await store.create('key-1', code())
    await store.take('key-1', NOW)

    expect(table.findUnique).not.toHaveBeenCalled()
    expect(table.delete).toHaveBeenCalledWith({
      where: { codeHash: 'key-1' },
      select: MCP_OAUTH_CODE_SELECT,
    })
    const args = table.delete.mock.calls[0][0]
    expect(args).not.toHaveProperty('include')
    expect(Object.values(args.select).every(value => value === true)).toBe(true)
  })

  it('shows why: a find-then-delete store hands one code out twice', async () => {
    const table = fakePrismaRecordTable('codeHash')
    const naive: Pick<McpOAuthRecordStore<McpStoredAuthCode>, 'take'> = {
      async take(key) {
        const row = await table.findUnique({ where: { codeHash: key } })
        if (!row) return null
        await table.deleteMany({ where: { codeHash: { in: [key] } } })
        return row
      },
    }
    await prismaMcpOAuthCodeStore(table).create('key-1', code())

    const results = await Promise.all([naive.take('key-1', NOW), naive.take('key-1', NOW)])

    expect(results.filter(Boolean)).toHaveLength(2)
  })

  it('removes an expired code without returning it', async () => {
    const table = fakePrismaRecordTable('codeHash')
    const store = prismaMcpOAuthCodeStore(table)
    await store.create('key-1', code({ expiresAt: new Date(NOW.getTime() - 1) }))

    expect(await store.take('key-1', NOW)).toBeNull()
    expect(await store.take('key-1', NOW)).toBeNull()
    expect(table.rows.size).toBe(0)
  })

  it('finds a consent request without using it up, and selects only its own columns', async () => {
    const table = fakePrismaRecordTable('idHash')
    const store = prismaMcpOAuthPendingStore(table)
    const record = {
      csrfToken: 'fake-csrf',
      userId: 'user-1',
      sessionId: 'session-1',
      authGeneration: 0,
      clientId: 'a'.repeat(32),
      clientName: 'Client',
      redirectUri: REDIRECT_URI,
      state: null,
      codeChallenge: CHALLENGE,
      scope: 'openid',
      requestedOrganizationId: null,
      issuer: RESOURCE,
      resource: RESOURCE,
      expiresAt: new Date(NOW.getTime() + 60_000),
    }
    await store.create('key-2', record)

    expect(await store.find('key-2', NOW)).toEqual(record)
    expect(table.findUnique).toHaveBeenCalledWith({
      where: { idHash: 'key-2' },
      select: MCP_OAUTH_PENDING_SELECT,
    })
    expect(await store.take('key-2', NOW)).toEqual(record)
    expect(await store.find('key-2', NOW)).toBeNull()
  })

  it('prunes expired rows, then the user’s oldest past its cap, then the oldest overall', async () => {
    const table = fakePrismaRecordTable('codeHash')
    const store = prismaMcpOAuthCodeStore(table)
    await store.create('expired', code({ expiresAt: new Date(NOW.getTime() - 1) }))
    for (const key of ['a1', 'a2', 'a3']) await store.create(key, code({ userId: 'user-a' }))
    for (const key of ['b1', 'b2']) await store.create(key, code({ userId: 'user-b' }))

    const deleted = await store.prune({
      expiredBefore: NOW,
      keepNewest: 3,
      user: { userId: 'user-a', keepNewest: 2 },
    })

    // expired; a1 (user-a's oldest past 2); then a2 (the oldest of a2, a3, b1, b2 past 3).
    expect(deleted).toBe(3)
    expect([...table.rows.keys()].sort()).toEqual(['a3', 'b1', 'b2'])
  })

  describe('through /token', () => {
    it('issues one token when the same code is redeemed twice in parallel', async () => {
      const codes = prismaMcpOAuthCodeStore(fakePrismaRecordTable('codeHash'))
      const generateApiToken = jest.fn().mockResolvedValue({ token: 'fake-api-token' })
      const options = createSpecOptions({
        data: {
          user: { findUnique: jest.fn().mockResolvedValue({ isActive: true }) },
          organizationMember: { findFirst: jest.fn() },
          mcpOAuthClient: {
            updateMany: jest.fn().mockResolvedValue({ count: 1 }),
            findUnique: jest.fn().mockResolvedValue(null),
          },
        },
        apiTokens: { generateApiToken },
      })
      const oauth = new McpOAuthService({ ...options, oauth: { ...options.oauth, codes } })
      const controller = new McpOAuthController(oauth)
      const issued = await oauth.createAuthCode({
        userId: 'user-1',
        authGeneration: 0,
        organizationId: null,
        clientId: 'a'.repeat(32),
        redirectUri: REDIRECT_URI,
        codeChallenge: CHALLENGE,
        codeChallengeMethod: 'S256',
        scope: 'openid',
        resource: RESOURCE,
      })
      const redeem = async () => {
        const res: any = {
          status: jest.fn(() => res),
          json: jest.fn(() => res),
          setHeader: jest.fn(() => res),
        }
        await controller.token(
          {
            grant_type: 'authorization_code',
            code: issued,
            redirect_uri: REDIRECT_URI,
            code_verifier: VERIFIER,
            client_id: 'a'.repeat(32),
          },
          res,
        )
        return res
      }

      const [first, second] = await Promise.all([redeem(), redeem()])
      const statuses = [first, second].map(res => res.status.mock.calls[0]?.[0] ?? 200).sort()

      expect(statuses).toEqual([200, 400])
      expect(generateApiToken).toHaveBeenCalledTimes(1)
      expect(await codes.find(mcpOAuthKey(issued), new Date())).toBeNull()
    })
  })
})
