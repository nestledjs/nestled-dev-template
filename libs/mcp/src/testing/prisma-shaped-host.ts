/**
 * KEEP IN STEP WITH TemplateMcpHost (libs/api/custom/src/lib/plugins/mcp/mcp-host.ts, including
 * the cookie helpers and isAuthTokenCurrent it calls). This file mirrors that adapter; when the
 * adapter changes, change this copy in the same commit, or the package specs stop describing the
 * template's behaviour.
 *
 * Spec support, not package source: an McpOAuthHost built the way the template's adapter is
 * (libs/api/custom/src/lib/plugins/mcp/mcp-host.ts), over Prisma-shaped mocks, a mocked JwtService
 * and a mocked ConfigService.
 *
 * The OAuth specs moved here with the OAuth code, and they assert on those mocks. Running them
 * against a host with the template adapter's exact behaviour keeps every expectation as it was, so
 * the package is shown to behave as the template did before the extraction. The adapter itself is
 * covered by its own spec in the template.
 */
import type { Request } from 'express'
import type { McpModuleOptions, McpOAuthHost, McpSessionClaims } from '../lib/mcp-options'
import type { McpOAuthRecordStore } from '../lib/mcp-oauth-store'

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks of an app's Prisma client */

export type SpecClaims = McpSessionClaims & {
  originalAdminId?: string
  adminAuthGeneration?: number
}

export interface SpecHostDeps {
  data: any
  apiTokens?: { generateApiToken: (...args: any[]) => Promise<{ token: string }> }
  jwtService?: { verify: (token: string) => any }
  config?: { get: (key: string) => any }
}

const SESSION_COOKIE = '__session'

function claimedAuthGeneration(value: unknown): number {
  return typeof value === 'number' && Number.isInteger(value) ? value : 0
}

function cookieValuesFromHeader(cookieHeader: string | string[] | undefined): string[] {
  if (!cookieHeader) return []
  const headers = typeof cookieHeader === 'string' ? [cookieHeader] : cookieHeader
  const values: string[] = []
  for (const header of headers) {
    for (const pair of header.split(';')) {
      const separator = pair.indexOf('=')
      if (separator < 0 || pair.slice(0, separator).trim() !== SESSION_COOKIE) continue
      const value = pair.slice(separator + 1).trim()
      if (!value) continue
      try {
        values.push(decodeURIComponent(value))
      } catch {
        values.push(value)
      }
    }
  }
  return values
}

function requestCookieValues(req: any): string[] {
  const values = cookieValuesFromHeader(req?.headers?.['cookie'])
  if (values.length > 0) return values
  const parsed = req?.cookies?.[SESSION_COOKIE]
  return typeof parsed === 'string' && parsed ? [parsed] : []
}

function unverifiedTimestamp(token: string): number | null {
  const parts = token.split('.')
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
    if (typeof payload.iat === 'number') return payload.iat
    if (typeof payload.exp === 'number') return payload.exp
    return 0
  } catch {
    return null
  }
}

function orderNewestFirst(values: string[]): string[] {
  return values
    .map((token, index) => ({ token, index, timestamp: unverifiedTimestamp(token) }))
    .sort((a, b) => {
      if (a.timestamp === null || b.timestamp === null) {
        if (a.timestamp !== b.timestamp) return a.timestamp === null ? 1 : -1
        return b.index - a.index
      }
      return b.timestamp - a.timestamp || b.index - a.index
    })
    .map(candidate => candidate.token)
}

/** The template's isSessionCredential: no 2FA hand-off claim and no audience. */
function isSessionCredential(claims: { temp2FA?: unknown; aud?: unknown }): boolean {
  return claims.temp2FA === undefined && claims.aud === undefined
}

async function isAuthTokenCurrent(
  data: any,
  claims: SpecClaims,
  user: { id: string; authGeneration: number },
): Promise<boolean> {
  if (!isSessionCredential(claims as never)) return false
  if (claimedAuthGeneration(claims.authGeneration) !== user.authGeneration) return false
  const sessionOwnerId = claims.isEmulating ? claims.originalAdminId : user.id
  if (claims.isEmulating) {
    if (!claims.originalAdminId || !claims.sessionId) return false
    const admin = await data.user.findUnique({
      where: { id: claims.originalAdminId },
      select: { authGeneration: true },
    })
    if (!admin || admin.authGeneration !== claimedAuthGeneration(claims.adminAuthGeneration)) {
      return false
    }
  }
  if (claims.sessionId) {
    const session = await data.userSession.findUnique({
      where: { id: claims.sessionId },
      select: { isValid: true, userId: true, expiresAt: true },
    })
    if (session?.isValid !== true || session.userId !== sessionOwnerId) return false
    if (session.expiresAt && session.expiresAt.getTime() <= Date.now()) return false
  }
  return true
}

const CLIENT_SELECT = { id: true, clientName: true, redirectUris: true }

/** Prisma's "record to delete does not exist". */
function isRecordNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'P2025'
}

/** The template's PrismaMcpOAuthRecordStore, over a Prisma-shaped delegate. */
function prismaRecordStore<T extends { expiresAt: Date; userId: string }>(
  table: any,
  keyField: string,
): McpOAuthRecordStore<T> {
  const where = (key: string) => ({ [keyField]: key })
  return {
    async create(key, record) {
      await table.create({ data: { ...record, ...where(key) } })
    },
    async find(key, now) {
      const row = await table.findUnique({ where: where(key), select: {} })
      return row && row.expiresAt.getTime() > now.getTime() ? row : null
    },
    async take(key, now) {
      let row: T
      try {
        row = await table.delete({ where: where(key), select: {} })
      } catch (err) {
        if (isRecordNotFound(err)) return null
        throw err
      }
      return row.expiresAt.getTime() > now.getTime() ? row : null
    },
    async prune({ expiredBefore, keepNewest, user }) {
      const expired = await table.deleteMany({ where: { expiresAt: { lte: expiredBefore } } })
      let userCapped = 0
      if (user) {
        const owned = await table.findMany({
          where: { userId: user.userId },
          orderBy: [{ createdAt: 'desc' }, { [keyField]: 'desc' }],
          skip: user.keepNewest,
          select: { [keyField]: true },
        })
        if (owned.length > 0) {
          userCapped = (
            await table.deleteMany({
              where: { [keyField]: { in: owned.map((row: any) => row[keyField]) } },
            })
          ).count
        }
      }
      const overflow = await table.findMany({
        orderBy: [{ createdAt: 'desc' }, { [keyField]: 'desc' }],
        skip: keepNewest,
        select: { [keyField]: true },
      })
      if (overflow.length === 0) return expired.count + userCapped
      const capped = await table.deleteMany({
        where: { [keyField]: { in: overflow.map((row: any) => row[keyField]) } },
      })
      return expired.count + userCapped + capped.count
    },
  }
}

/**
 * An in-memory table answering the delegate calls {@link prismaRecordStore} makes, for specs whose
 * mocks do not model the code and consent tables themselves.
 */
export function fakeRecordTable(keyField: string) {
  const rows = new Map<string, any>()
  let sequence = 0
  // What a `select` of the record's own fields returns: not the key, nor the bookkeeping columns.
  const selected = (row: any) => {
    if (!row) return null
    const { [keyField]: _key, createdAt: _createdAt, sequence: _sequence, ...fields } = row
    return fields
  }
  return {
    rows,
    create: jest.fn(async ({ data }: any) => {
      if (rows.has(data[keyField])) throw Object.assign(new Error('Unique'), { code: 'P2002' })
      rows.set(data[keyField], { ...data, createdAt: new Date(), sequence: sequence++ })
      return rows.get(data[keyField])
    }),
    findUnique: jest.fn(async ({ where }: any) => selected(rows.get(where[keyField]))),
    delete: jest.fn(async ({ where }: any) => {
      const row = rows.get(where[keyField])
      if (!row)
        throw Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' })
      rows.delete(where[keyField])
      return selected(row)
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      let count = 0
      for (const [key, row] of rows) {
        const expired = where.expiresAt && row.expiresAt.getTime() <= where.expiresAt.lte.getTime()
        const listed = where[keyField]?.in?.includes(key)
        if (expired || listed) {
          rows.delete(key)
          count++
        }
      }
      return { count }
    }),
    findMany: jest.fn(async ({ skip, where }: any) =>
      [...rows.values()]
        .filter(row => !where?.userId || row.userId === where.userId)
        .sort((a, b) => b.sequence - a.sequence)
        .slice(skip)
        .map(row => ({ [keyField]: row[keyField] })),
    ),
  }
}

export function createSpecHost(deps: SpecHostDeps): McpOAuthHost<SpecClaims> {
  const { data } = deps
  const apiTokens = deps.apiTokens ?? { generateApiToken: async () => ({ token: '' }) }
  const jwtService = deps.jwtService ?? {
    verify: () => {
      throw new Error('invalid token')
    },
  }
  const config = deps.config ?? { get: () => undefined }

  return {
    sessionTokens: (req: Request) => orderNewestFirst(requestCookieValues(req)),
    verifySessionToken: (token: string) => {
      const claims = jwtService.verify(token)
      if (!isSessionCredential(claims)) throw new Error('Not a session token')
      return claims
    },
    async isSessionCurrent(claims) {
      const user = await data.user.findUnique({
        where: { id: claims.userId },
        select: { id: true, authGeneration: true, isActive: true },
      })
      if (!user || user.isActive === false) return false
      return isAuthTokenCurrent(data, claims, user)
    },
    async isUserActive(userId) {
      const user = await data.user.findUnique({ where: { id: userId }, select: { isActive: true } })
      return !!user && user.isActive !== false
    },
    async listUserOrganizations(userId) {
      const memberships = await data.organizationMember.findMany({
        where: { userId },
        orderBy: { createdAt: 'asc' },
        select: { organization: { select: { id: true, name: true } } },
      })
      return memberships.map((m: any) => ({ id: m.organization.id, name: m.organization.name }))
    },
    async getAccountSummary(userId) {
      const user = await data.user.findUnique({
        where: { id: userId },
        select: {
          firstName: true,
          lastName: true,
          emails: {
            orderBy: [{ primary: 'desc' }, { createdAt: 'asc' }],
            take: 1,
            select: { email: true },
          },
        },
      })
      const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim()
      return { name: name || null, email: user?.emails[0]?.email ?? null }
    },
    async validateOrgMembership(userId, organizationId) {
      const membership = await data.organizationMember.findFirst({
        where: { userId, organizationId },
        select: { id: true },
      })
      return !!membership
    },
    async createAccessToken({
      userId,
      organizationId,
      authGeneration,
      resource,
      expiresAt,
      client,
    }) {
      const clientName = client?.clientName?.trim().slice(0, 100).trim()
      const when = new Date().toISOString()
      const result = await apiTokens.generateApiToken(
        userId,
        {
          name: clientName ? `MCP: ${clientName} (${when})` : `MCP (${when})`,
          organizationId: organizationId ?? undefined,
          expiresAt,
        },
        authGeneration,
        { resource },
      )
      return result.token
    },
    codes: prismaRecordStore(data.mcpOAuthCode ?? fakeRecordTable('codeHash'), 'codeHash'),
    pending: prismaRecordStore(
      data.mcpOAuthPendingAuthorization ?? fakeRecordTable('idHash'),
      'idHash',
    ),
    clients: {
      create: record => data.mcpOAuthClient.create({ data: record, select: CLIENT_SELECT }),
      find: id => data.mcpOAuthClient.findUnique({ where: { id }, select: CLIENT_SELECT }),
      async touch(id, usedAt) {
        await data.mcpOAuthClient.updateMany({ where: { id }, data: { lastUsedAt: usedAt } })
      },
      async prune({ neverUsedCreatedBefore, lastUsedBefore }) {
        const { count } = await data.mcpOAuthClient.deleteMany({
          where: {
            OR: [
              { lastUsedAt: null, createdAt: { lt: neverUsedCreatedBefore } },
              { lastUsedAt: { lt: lastUsedBefore } },
            ],
          },
        })
        return count
      },
    },
    apiUrl: () => config.get('apiUrl'),
    siteUrl: () => config.get('siteUrl'),
  }
}

/** Module options for a spec: the template's server identity, no tools unless given. */
export function createSpecOptions(
  deps: SpecHostDeps,
  overrides: Partial<McpModuleOptions> = {},
): McpModuleOptions {
  return {
    serverInfo: { name: 'nestled', version: '1.0.0' },
    tools: [],
    oauth: createSpecHost(deps),
    ...overrides,
  }
}
