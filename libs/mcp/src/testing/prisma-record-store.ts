/**
 * Spec support and reference, not package source: a Prisma-backed `McpOAuthRecordStore` for the
 * authorization codes and consent requests (`McpOAuthHost.codes` and `.pending`), so an app can run
 * more than one API replica. It is the shape nestled-template's adapter uses
 * (libs/api/custom/src/lib/plugins/mcp/mcp-host.ts, `PrismaMcpOAuthRecordStore`); copy it into an
 * app with the two tables below (the app writes its own migration).
 *
 * The tables, one row per record, keyed by the SHA-256 of the secret (`mcpOAuthKey`), never the
 * secret itself:
 *
 * ```prisma
 * model McpOAuthCode {
 *   codeHash            String   @id
 *   createdAt           DateTime @default(now())
 *   expiresAt           DateTime
 *   userId              String
 *   authGeneration      Int
 *   organizationId      String?
 *   clientId            String
 *   redirectUri         String
 *   codeChallenge       String
 *   codeChallengeMethod String
 *   scope               String
 *   resource            String
 *
 *   @@index([expiresAt])
 *   @@index([createdAt])
 *   @@index([userId, createdAt])
 * }
 *
 * model McpOAuthPendingAuthorization {
 *   idHash                  String   @id
 *   createdAt               DateTime @default(now())
 *   expiresAt               DateTime
 *   csrfToken               String
 *   userId                  String
 *   sessionId               String?
 *   authGeneration          Int
 *   clientId                String
 *   clientName              String
 *   redirectUri             String
 *   state                   String?
 *   codeChallenge           String
 *   scope                   String
 *   requestedOrganizationId String?
 *   issuer                  String
 *   resource                String
 *
 *   @@index([expiresAt])
 *   @@index([createdAt])
 *   @@index([userId, createdAt])
 * }
 * ```
 *
 * No foreign keys or relations: a record outlives nothing (minutes), and `take` must stay a single
 * `DELETE ... RETURNING` of the row's own columns. A relation `include` in that delete makes Prisma
 * read the row first and delete it second, and two concurrent redemptions can then both read it.
 */
import type {
  McpOAuthPruneCriteria,
  McpOAuthRecord,
  McpOAuthRecordStore,
} from '../lib/mcp-oauth-store'
import type { McpStoredAuthCode, McpStoredPendingAuthorization } from '../lib/mcp-options'

/* eslint-disable @typescript-eslint/no-explicit-any -- a Prisma model delegate, untyped here */

/** The scalar columns a code row is read back with: the stored record, without the key. */
export const MCP_OAUTH_CODE_SELECT = {
  expiresAt: true,
  userId: true,
  authGeneration: true,
  organizationId: true,
  clientId: true,
  redirectUri: true,
  codeChallenge: true,
  codeChallengeMethod: true,
  scope: true,
  resource: true,
} as const satisfies Record<keyof McpStoredAuthCode, true>

/** The scalar columns a consent-request row is read back with. */
export const MCP_OAUTH_PENDING_SELECT = {
  expiresAt: true,
  csrfToken: true,
  userId: true,
  sessionId: true,
  authGeneration: true,
  clientId: true,
  clientName: true,
  redirectUri: true,
  state: true,
  codeChallenge: true,
  scope: true,
  requestedOrganizationId: true,
  issuer: true,
  resource: true,
} as const satisfies Record<keyof McpStoredPendingAuthorization, true>

/** Prisma's "record to delete does not exist". */
function isRecordNotFound(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'P2025'
}

/**
 * A record store over one Prisma model delegate (`prisma.mcpOAuthCode`), keyed by `keyField`
 * (`codeHash`, `idHash`) and read back with `select` (scalar columns only).
 */
export function createPrismaMcpOAuthRecordStore<T extends McpOAuthRecord>(
  table: any,
  keyField: string,
  select: Record<string, true>,
): McpOAuthRecordStore<T> {
  const where = (key: string) => ({ [keyField]: key })
  const keysAfterNewest = async (skip: number, userId?: string): Promise<string[]> =>
    (
      await table.findMany({
        where: userId ? { userId } : undefined,
        orderBy: [{ createdAt: 'desc' }, { [keyField]: 'desc' }],
        skip,
        select: { [keyField]: true },
      })
    ).map((row: any) => row[keyField])
  const deleteKeys = async (keys: string[]): Promise<number> =>
    keys.length === 0 ? 0 : (await table.deleteMany({ where: { [keyField]: { in: keys } } })).count

  return {
    async create(key, record) {
      await table.create({ data: { ...record, ...where(key) } })
    },

    async find(key, now) {
      const row = await table.findUnique({ where: where(key), select })
      return row && row.expiresAt.getTime() > now.getTime() ? row : null
    },

    /**
     * One `DELETE ... RETURNING`: of concurrent takes of one key, on any replica, only one deletes
     * the row and gets it back; the others find nothing to delete (`P2025`) and get null.
     */
    async take(key, now) {
      let row: T
      try {
        row = await table.delete({ where: where(key), select })
      } catch (err) {
        if (isRecordNotFound(err)) return null
        throw err
      }
      return row.expiresAt.getTime() > now.getTime() ? row : null
    },

    async prune({ expiredBefore, keepNewest, user }: McpOAuthPruneCriteria) {
      let deleted = (await table.deleteMany({ where: { expiresAt: { lte: expiredBefore } } })).count
      // The writing user's own oldest first, so one account never crowds out another's.
      if (user) deleted += await deleteKeys(await keysAfterNewest(user.keepNewest, user.userId))
      deleted += await deleteKeys(await keysAfterNewest(keepNewest))
      return deleted
    },
  }
}

/** The codes store for a `McpOAuthCode` delegate. */
export function prismaMcpOAuthCodeStore(table: any): McpOAuthRecordStore<McpStoredAuthCode> {
  return createPrismaMcpOAuthRecordStore(table, 'codeHash', MCP_OAUTH_CODE_SELECT)
}

/** The consent-request store for a `McpOAuthPendingAuthorization` delegate. */
export function prismaMcpOAuthPendingStore(
  table: any,
): McpOAuthRecordStore<McpStoredPendingAuthorization> {
  return createPrismaMcpOAuthRecordStore(table, 'idHash', MCP_OAUTH_PENDING_SELECT)
}

/**
 * An in-memory table answering the delegate calls the store makes, the way a database would:
 * each statement is atomic, and a statement starts only after the caller's `await` yields, so
 * concurrent calls interleave between statements, never inside one.
 */
export function fakePrismaRecordTable(keyField: string) {
  const rows = new Map<string, any>()
  let sequence = 0
  // A yield before every statement: concurrent callers run up to here, then one statement at a time.
  const statement = () => Promise.resolve()
  // What a `select` of the record's own fields returns: not the key, nor the bookkeeping columns.
  const selected = (row: any) => {
    if (!row) return null
    const { [keyField]: _key, createdAt: _createdAt, sequence: _sequence, ...fields } = row
    return { ...fields }
  }
  return {
    rows,
    create: jest.fn(async ({ data }: any) => {
      await statement()
      if (rows.has(data[keyField])) throw Object.assign(new Error('Unique'), { code: 'P2002' })
      rows.set(data[keyField], { ...data, createdAt: new Date(), sequence: sequence++ })
      return rows.get(data[keyField])
    }),
    findUnique: jest.fn(async ({ where }: any) => {
      await statement()
      return selected(rows.get(where[keyField]))
    }),
    delete: jest.fn(async ({ where }: any) => {
      await statement()
      const row = rows.get(where[keyField])
      if (!row) {
        throw Object.assign(new Error('Record to delete does not exist.'), { code: 'P2025' })
      }
      rows.delete(where[keyField])
      return selected(row)
    }),
    deleteMany: jest.fn(async ({ where }: any) => {
      await statement()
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
    findMany: jest.fn(async ({ skip, where }: any) => {
      await statement()
      return [...rows.values()]
        .filter(row => !where?.userId || row.userId === where.userId)
        .sort((a, b) => b.sequence - a.sequence)
        .slice(skip)
        .map(row => ({ [keyField]: row[keyField] }))
    }),
  }
}
