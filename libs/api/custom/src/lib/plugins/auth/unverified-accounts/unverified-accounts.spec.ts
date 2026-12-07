import { Logger } from '@nestjs/common'
import {
  UnverifiedAccountCleanupService,
  msUntilNextRun,
} from './unverified-account-cleanup.service'
import {
  applyGrandfather,
  deleteUnverifiedAccount,
  findGrandfatherCandidates,
  findUnverifiedAccounts,
  organizationHoldsData,
  resetOrganizationTableCache,
  systemAuditActorId,
  protectedAccountExclusions,
  runUnverifiedAccountCleanup,
  unverifiedAccountWhere,
} from './unverified-accounts'

// The queries themselves run against Postgres in apps/api-e2e/src/auth/unverified-accounts.spec.ts.
// These pin the criteria and the orchestration.

const DAY = 24 * 60 * 60 * 1000
const settings = {
  deactivateDays: 7,
  deleteDays: 30,
  excludedEmailDomains: ['agents.example.com'],
}

describe('unverifiedAccountWhere', () => {
  it('selects only never-verified, never-signed-in, session-less password accounts created before the cutoff', () => {
    const cutoff = new Date('2026-11-06T00:00:00Z')
    expect(unverifiedAccountWhere(cutoff, settings)).toEqual({
      accountVerifiedAt: null,
      emailValidated: false,
      lastSuccessfulLogin: null,
      activeSessions: { none: {} },
      isSuperAdmin: false,
      createdAt: { lt: cutoff },
      oAuthAccounts: { none: {} },
      platformRoleAssignments: { none: {} },
      AND: protectedAccountExclusions(settings),
    })
  })

  it('excludes every address in, or under, an excluded domain', () => {
    expect(protectedAccountExclusions(settings)).toEqual([
      {
        emails: {
          none: {
            OR: [
              { email: { endsWith: '@agents.example.com', mode: 'insensitive' } },
              { email: { endsWith: '.agents.example.com', mode: 'insensitive' } },
            ],
          },
        },
      },
    ])
    expect(protectedAccountExclusions({ excludedEmailDomains: [] })).toEqual([])
  })
})

function cleanupDb(rows: Array<{ id: string; createdAt: Date }>) {
  return {
    user: {
      findMany: jest.fn(async ({ where }: any) =>
        rows
          .filter(row => row.createdAt < where.createdAt.lt)
          .map(row => ({ ...row, lastSuccessfulLogin: null, emails: [] })),
      ),
      updateMany: jest.fn(async ({ where }: any) => ({ count: where.id.in.length })),
    },
    invite: { findMany: jest.fn().mockResolvedValue([]) },
    organizationMember: { findMany: jest.fn().mockResolvedValue([]) },
    $transaction: jest.fn().mockRejectedValue(new Error('should not delete in a dry run')),
  }
}

describe('runUnverifiedAccountCleanup', () => {
  const now = new Date('2026-12-06T03:00:00Z')
  const rows = [
    { id: 'old', createdAt: new Date(now.getTime() - 40 * DAY) },
    { id: 'week', createdAt: new Date(now.getTime() - 10 * DAY) },
    { id: 'new', createdAt: new Date(now.getTime() - 2 * DAY) },
  ]

  it('a dry run counts and changes nothing', async () => {
    const db = cleanupDb(rows)

    const result = await runUnverifiedAccountCleanup(db as any, settings, { dryRun: true, now })

    expect(result).toEqual({
      dryRun: true,
      deleteCandidates: 1,
      deactivateCandidates: 1,
      deleted: 0,
      deactivated: 0,
      kept: 0,
      // Listed for the owner to review, as the backfill lists its candidates.
      toDelete: [expect.objectContaining({ id: 'old', email: null })],
      toDeactivate: [expect.objectContaining({ id: 'week' })],
    })
    expect(db.$transaction).not.toHaveBeenCalled()
    expect(db.user.updateMany).not.toHaveBeenCalled()
  })

  it('deactivates what it could not delete, re-checking the criteria in the write', async () => {
    const db = cleanupDb(rows)
    // The delete transaction finds the account no longer qualifies (it holds data, say).
    db.user.updateMany.mockImplementation(async ({ where }: any) =>
      where.id?.in ? { count: where.id.in.length } : { count: 0 },
    )
    db.$transaction = jest.fn(async (work: any) => work(db)) as any

    const result = await runUnverifiedAccountCleanup(db as any, settings, { dryRun: false, now })

    expect(result).toMatchObject({ deleted: 0, kept: 1, deactivated: 2 })
    const calls = db.user.updateMany.mock.calls
    const deactivate = calls[calls.length - 1][0]
    expect(deactivate.where.id.in).toEqual(['week', 'old'])
    expect(deactivate.where).toMatchObject({ isActive: true, accountVerifiedAt: null })
    expect(deactivate.data).toEqual({ isActive: false, deactivatedAt: now })
  })

  it('neither deletes nor deactivates an account whose organization holds data', async () => {
    const db: any = cleanupDb(rows)
    db.organizationMember.findMany = jest.fn(async ({ where, select }: any) =>
      select.organization
        ? []
        : where.userId.in.map((userId: string) => ({ userId, organizationId: `org-${userId}` })),
    )
    db.organizationMember.groupBy = jest.fn(async () => [])
    db.$queryRaw = jest.fn(async (query: { sql: string }) =>
      query.sql.includes('information_schema') ? [{ table_name: 'Project' }] : [{ found: true }],
    )
    db.user.updateMany = jest.fn(async ({ where }: any) =>
      where.id?.in ? { count: where.id.in.length } : { count: 1 },
    )
    db.$transaction = jest.fn(async (work: any) => work(db))
    resetOrganizationTableCache()

    const dryRun = await runUnverifiedAccountCleanup(db, settings, { dryRun: true, now })
    expect(dryRun).toMatchObject({ toDelete: [], toDeactivate: [], deleteCandidates: 0 })

    const result = await runUnverifiedAccountCleanup(db, settings, { dryRun: false, now })

    expect(result).toMatchObject({ deleted: 0, kept: 0, deactivated: 0 })
    expect(db.$transaction).not.toHaveBeenCalled()
    const deactivations = db.user.updateMany.mock.calls.filter(
      ([call]: any) => call.data?.isActive === false,
    )
    expect(deactivations).toEqual([])
    resetOrganizationTableCache()
  })
})

describe('applyGrandfather', () => {
  it('writes only reviewed accounts still unverified and not excluded', async () => {
    const tx = {
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'a' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      email: { updateMany: jest.fn() },
    }
    const db = { $transaction: jest.fn(async (work: any) => work(tx)) }
    const now = new Date('2026-12-06T00:00:00Z')

    const count = await applyGrandfather(db as any, ['a', 'b'], settings, {
      markEmailVerified: false,
      now,
    })

    expect(count).toBe(1)
    expect(tx.user.findMany.mock.calls[0][0].where).toEqual({
      id: { in: ['a', 'b'] },
      accountVerifiedAt: null,
      AND: protectedAccountExclusions(settings),
    })
    expect(tx.user.updateMany).toHaveBeenCalledWith({
      where: { id: { in: ['a'] } },
      data: { accountVerifiedAt: now },
    })
    expect(tx.email.updateMany).not.toHaveBeenCalled()
  })

  it('with --mark-email-verified also verifies the primary address', async () => {
    const tx = {
      user: {
        findMany: jest.fn().mockResolvedValue([{ id: 'a' }]),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      email: { updateMany: jest.fn() },
    }
    const db = { $transaction: jest.fn(async (work: any) => work(tx)) }

    await applyGrandfather(db as any, ['a'], settings, { markEmailVerified: true })

    expect(tx.email.updateMany).toHaveBeenCalledWith({
      where: { userId: { in: ['a'] }, primary: true },
      data: { verified: true },
    })
  })

  it('writes nothing for an empty list', async () => {
    const db = { $transaction: jest.fn() }
    expect(await applyGrandfather(db as any, [], settings, { markEmailVerified: false })).toBe(0)
    expect(db.$transaction).not.toHaveBeenCalled()
  })
})

/** A ConfigService stand-in: the cleanup settings, and REQUIRE_EMAIL_VERIFICATION. */
function cleanupConfig(cleanup: unknown, requireEmailVerification?: boolean) {
  return {
    get: jest.fn((key: string) => {
      if (key === 'unverifiedAccountCleanup') return cleanup
      if (key === 'signupProtection.requireEmailVerification') return requireEmailVerification
      return undefined
    }),
  }
}

describe('UnverifiedAccountCleanupService', () => {
  it('does nothing unless UNVERIFIED_ACCOUNT_CLEANUP_ENABLED is on', async () => {
    const data = { user: { findMany: jest.fn() } }
    for (const configured of [undefined, { ...settings, enabled: false }]) {
      const service = new UnverifiedAccountCleanupService(
        data as any,
        { get: () => configured } as any,
      )
      expect(await service.runScheduled()).toBeNull()
    }
    expect(data.user.findMany).not.toHaveBeenCalled()
  })

  it('runs and records an audit row when enabled', async () => {
    const data = {
      user: {
        findMany: jest.fn().mockResolvedValue([]),
        findFirst: jest.fn().mockResolvedValue({ id: 'admin-1' }),
      },
      invite: { findMany: jest.fn() },
      organizationMember: { findMany: jest.fn() },
      auditLog: { create: jest.fn() },
    }
    const service = new UnverifiedAccountCleanupService(
      data as any,
      cleanupConfig({ ...settings, enabled: true }, true) as any,
    )

    const result = await service.runScheduled()

    expect(result).toMatchObject({ dryRun: false, deleted: 0, deactivated: 0 })
    expect(data.auditLog.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ action: 'UNVERIFIED_ACCOUNTS_CLEANED', userId: 'admin-1' }),
      }),
    )
  })

  it.each([
    ['turned off', false],
    ['not set (the default)', undefined],
  ])(
    'refuses to run, with a warning, while REQUIRE_EMAIL_VERIFICATION is %s',
    async (_case, required) => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
      const data = { user: { findMany: jest.fn(), updateMany: jest.fn() } }
      const service = new UnverifiedAccountCleanupService(
        data as any,
        cleanupConfig({ ...settings, enabled: true }, required) as any,
      )

      expect(await service.runScheduled()).toBeNull()

      expect(data.user.findMany).not.toHaveBeenCalled()
      expect(data.user.updateMany).not.toHaveBeenCalled()
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('REQUIRE_EMAIL_VERIFICATION'))
      warn.mockRestore()
    },
  )
})

describe('cleanup schedule', () => {
  afterEach(() => jest.useRealTimers())

  it('runs next at 03:00 server time', () => {
    expect(msUntilNextRun(new Date(2026, 11, 6, 2, 0, 0))).toBe(60 * 60 * 1000)
    expect(msUntilNextRun(new Date(2026, 11, 6, 3, 0, 0))).toBe(24 * 60 * 60 * 1000)
    expect(msUntilNextRun(new Date(2026, 11, 6, 4, 0, 0))).toBe(23 * 60 * 60 * 1000)
  })

  it('sets no timer unless enabled, and clears it on shutdown', () => {
    jest.useFakeTimers()
    const disabled = new UnverifiedAccountCleanupService({} as any, { get: () => undefined } as any)
    disabled.onApplicationBootstrap()
    expect(jest.getTimerCount()).toBe(0)

    const enabled = new UnverifiedAccountCleanupService(
      {} as any,
      cleanupConfig({ ...settings, enabled: true }, true) as any,
    )
    enabled.onApplicationBootstrap()
    expect(jest.getTimerCount()).toBe(1)
    enabled.onApplicationShutdown()
    expect(jest.getTimerCount()).toBe(0)
  })

  it('sets no timer when enabled without REQUIRE_EMAIL_VERIFICATION', () => {
    jest.useFakeTimers()
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined)
    const service = new UnverifiedAccountCleanupService(
      {} as any,
      cleanupConfig({ ...settings, enabled: true }) as any,
    )
    service.onApplicationBootstrap()
    expect(jest.getTimerCount()).toBe(0)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

/**
 * A Prisma stand-in for the account-level helpers: `tables` are the tables with an organizationId
 * column, `rowsIn` the ones holding a row for the organization asked about.
 */
function accountDb(options: {
  locked?: number
  members?: Record<string, number>
  memberships?: string[]
  rowsIn?: string[]
  failDelete?: Error
}) {
  const tables = ['Role', 'OrganizationMember', 'AuditLog', 'Project', 'Invite']
  const db: any = {
    $queryRaw: jest.fn(async (query: { sql: string }) => {
      if (query.sql.includes('information_schema'))
        return tables.map(table_name => ({ table_name }))
      const table = tables.find(name => query.sql.includes(`"${name}"`))
      return [{ found: (options.rowsIn ?? []).includes(table ?? '') }]
    }),
    user: {
      updateMany: jest.fn().mockResolvedValue({ count: options.locked ?? 1 }),
      delete: jest.fn(async () => {
        if (options.failDelete) throw options.failDelete
      }),
    },
    organizationMember: {
      findMany: jest
        .fn()
        .mockResolvedValue((options.memberships ?? []).map(organizationId => ({ organizationId }))),
      groupBy: jest.fn(async () =>
        (options.memberships ?? []).map(organizationId => ({
          organizationId,
          _count: { _all: options.members?.[organizationId] ?? 1 },
        })),
      ),
      deleteMany: jest.fn(),
    },
    organization: { deleteMany: jest.fn() },
    role: { deleteMany: jest.fn() },
    auditLog: { deleteMany: jest.fn() },
    userSession: { deleteMany: jest.fn() },
    loginAttempt: { deleteMany: jest.fn() },
    securityEvent: { deleteMany: jest.fn() },
    passwordHistory: { deleteMany: jest.fn() },
    userPreference: { deleteMany: jest.fn() },
    apiToken: { deleteMany: jest.fn() },
    phoneNumber: { deleteMany: jest.fn() },
    email: { deleteMany: jest.fn() },
  }
  db.$transaction = jest.fn(async (work: any) => work(db))
  return db
}

describe('deleteUnverifiedAccount', () => {
  const now = new Date('2026-12-06T03:00:00Z')
  beforeEach(() => resetOrganizationTableCache())

  it('deletes the account and the organization only it belongs to', async () => {
    const db = accountDb({ memberships: ['org-1'] })

    expect(await deleteUnverifiedAccount(db, 'user-1', settings, now)).toBe('deleted')

    expect(db.organization.deleteMany).toHaveBeenCalledWith({ where: { id: { in: ['org-1'] } } })
    expect(db.email.deleteMany).toHaveBeenCalledWith({ where: { userId: 'user-1' } })
    expect(db.user.delete).toHaveBeenCalledWith({ where: { id: 'user-1' } })
    // Locked and re-checked against the criteria, at the delete cutoff.
    expect(db.user.updateMany.mock.calls[0][0].where).toMatchObject({
      id: 'user-1',
      accountVerifiedAt: null,
      createdAt: { lt: new Date(now.getTime() - 30 * DAY) },
    })
  })

  it('keeps an account that no longer qualifies', async () => {
    const db = accountDb({ locked: 0 })
    expect(await deleteUnverifiedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.user.delete).not.toHaveBeenCalled()
  })

  it('keeps an account whose organization has another member', async () => {
    const db = accountDb({ memberships: ['org-1'], members: { 'org-1': 2 } })
    expect(await deleteUnverifiedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.organization.deleteMany).not.toHaveBeenCalled()
  })

  it('keeps an account whose organization holds data in any table', async () => {
    const db = accountDb({ memberships: ['org-1'], rowsIn: ['Project'] })
    expect(await deleteUnverifiedAccount(db, 'user-1', settings, now)).toBe('kept')
    expect(db.user.delete).not.toHaveBeenCalled()
  })

  it('keeps an account another table still refers to', async () => {
    const db = accountDb({ failDelete: new Error('foreign key violation') })
    expect(await deleteUnverifiedAccount(db, 'user-1', settings, now)).toBe('kept')
  })
})

describe('organizationHoldsData', () => {
  beforeEach(() => resetOrganizationTableCache())

  it('ignores the rows signup creates (roles, membership, audit)', async () => {
    const db = accountDb({ rowsIn: ['Role', 'OrganizationMember', 'AuditLog'] })
    expect(await organizationHoldsData(db, 'org-1')).toBe(false)
  })

  it('finds a row in any other table', async () => {
    expect(await organizationHoldsData(accountDb({ rowsIn: ['Invite'] }), 'org-1')).toBe(true)
  })

  it('reads the table list once, and again after a failure', async () => {
    const db = accountDb({})
    db.$queryRaw.mockRejectedValueOnce(new Error('connection reset'))
    await expect(organizationHoldsData(db, 'org-1')).rejects.toThrow('connection reset')
    await organizationHoldsData(db, 'org-1')
    await organizationHoldsData(db, 'org-2')
    const listings = db.$queryRaw.mock.calls.filter((call: any) =>
      call[0].sql.includes('information_schema'),
    )
    expect(listings).toHaveLength(2)
  })
})

describe('findUnverifiedAccounts', () => {
  it('leaves out invited accounts and members of shared organizations', async () => {
    const created = new Date('2026-10-01T00:00:00Z')
    const db = {
      user: {
        findMany: jest.fn().mockResolvedValue([
          {
            id: 'a',
            createdAt: created,
            lastSuccessfulLogin: null,
            emails: [{ email: 'a@x.com', primary: true }],
          },
          {
            id: 'b',
            createdAt: created,
            lastSuccessfulLogin: null,
            emails: [{ email: 'B@x.com', primary: true }],
          },
          {
            id: 'c',
            createdAt: created,
            lastSuccessfulLogin: null,
            emails: [{ email: 'c@x.com', primary: false }],
          },
        ]),
      },
      invite: { findMany: jest.fn().mockResolvedValue([{ email: 'b@x.com' }]) },
      organizationMember: {
        findMany: jest.fn().mockResolvedValue([
          { userId: 'a', organization: { _count: { members: 1 } } },
          { userId: 'c', organization: { _count: { members: 3 } } },
        ]),
      },
    }

    const accounts = await findUnverifiedAccounts(db as any, new Date(), settings)

    expect(accounts).toEqual([
      { id: 'a', email: 'a@x.com', createdAt: created, lastSuccessfulLogin: null },
    ])
    expect(db.invite.findMany.mock.calls[0][0].where).toMatchObject({ status: 'ACCEPTED' })
  })
})

describe('findGrandfatherCandidates', () => {
  beforeEach(() => resetOrganizationTableCache())

  it('lists signed-in accounts with data, provider accounts and invited accounts, with reasons', async () => {
    const created = new Date('2025-01-01T00:00:00Z')
    const row = (id: string, extra: object) => ({
      id,
      createdAt: created,
      lastSuccessfulLogin: null,
      emails: [{ email: `${id}@x.com`, primary: true }],
      _count: { oAuthAccounts: 0 },
      organizations: [],
      ...extra,
    })
    const db = accountDb({ memberships: ['org-worker'], rowsIn: ['Project'] })
    db.user.findMany = jest.fn().mockResolvedValue([
      row('worker', {
        lastSuccessfulLogin: created,
        organizations: [{ organizationId: 'org-worker' }],
      }),
      row('idle', { lastSuccessfulLogin: created }),
      row('provider', { _count: { oAuthAccounts: 1 } }),
      row('invited', {}),
      row('bot', {}),
    ])
    db.invite = { findMany: jest.fn().mockResolvedValue([{ email: 'invited@x.com' }]) }

    const candidates = await findGrandfatherCandidates(db, settings)

    expect(candidates.map(candidate => [candidate.id, candidate.reasons])).toEqual([
      ['worker', ['signed-in-with-data']],
      ['provider', ['login-provider']],
      ['invited', ['invited']],
    ])
    expect(db.user.findMany.mock.calls[0][0].where).toEqual({
      accountVerifiedAt: null,
      AND: protectedAccountExclusions(settings),
    })
  })
})

describe('systemAuditActorId', () => {
  it('is the oldest active super admin, or null', async () => {
    const findFirst = jest.fn().mockResolvedValueOnce({ id: 'admin-1' }).mockResolvedValueOnce(null)
    const db = { user: { findFirst } }
    expect(await systemAuditActorId(db as any)).toBe('admin-1')
    expect(await systemAuditActorId(db as any)).toBeNull()
    expect(findFirst.mock.calls[0][0]).toMatchObject({
      where: { isSuperAdmin: true, isActive: true },
      orderBy: { createdAt: 'asc' },
    })
  })
})
