import { Logger } from '@nestjs/common'
import { Prisma, type PrismaClient } from '@nestled-template/api/prisma'

/**
 * Account maintenance around email verification, shared by the daily cleanup job and the two
 * operator scripts (scripts/backfill-verified-accounts.ts, scripts/cleanup-unverified-accounts.ts).
 * Every function takes the database client, so the scripts run it without the Nest app.
 */

type Db = PrismaClient
type Tx = Prisma.TransactionClient

const logger = new Logger('UnverifiedAccounts')

const DAY_MS = 24 * 60 * 60 * 1000

/** Thrown inside the delete transaction to roll it back and keep the account. */
class KeepAccount extends Error {}

/**
 * Accounts neither the backfill nor the cleanup may ever touch, beyond the excluded email domains:
 * return a condition here for any field your installation uses to mark a service or agent identity
 * (`[{ isAgent: true }]`, say). The template has no such field.
 */
export function protectedAccountConditions(): Prisma.UserWhereInput[] {
  return []
}

/** Tables whose `organizationId` rows a freshly bootstrapped organization holds by itself. */
const ORGANIZATION_SCAFFOLDING_TABLES = new Set(['Role', 'OrganizationMember', 'AuditLog'])

export type MaintenanceSettings = {
  /** CLEANUP_EXCLUDED_EMAIL_DOMAINS: accounts with any address in these domains are never touched. */
  excludedEmailDomains: string[]
}

export type CleanupSettings = MaintenanceSettings & {
  deactivateDays: number
  deleteDays: number
}

export type AccountSummary = {
  id: string
  email: string | null
  createdAt: Date
  lastSuccessfulLogin: Date | null
}

export type GrandfatherCandidate = AccountSummary & {
  reasons: Array<'signed-in-with-data' | 'login-provider' | 'invited'>
}

export type CleanupResult = {
  dryRun: boolean
  /** Accounts past UNVERIFIED_ACCOUNT_DELETE_DAYS. */
  deleteCandidates: number
  /** Active accounts past UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS (and not yet due for deletion). */
  deactivateCandidates: number
  deleted: number
  deactivated: number
  /** Deletion candidates left in place: they hold data, or verified or signed in meanwhile. */
  kept: number
  /** The accounts selected for deletion, for the owner to review (the dry run prints them). */
  toDelete: AccountSummary[]
  /** The accounts selected for deactivation (none whose organization holds data). */
  toDeactivate: AccountSummary[]
}

/** A Prisma condition matching an address in one of `domains` or a subdomain of one. */
function inDomains(domains: string[]): Prisma.EmailWhereInput {
  return {
    OR: domains.flatMap(domain => [
      { email: { endsWith: `@${domain}`, mode: 'insensitive' as const } },
      { email: { endsWith: `.${domain}`, mode: 'insensitive' as const } },
    ]),
  }
}

/** Conditions that keep excluded-domain and protected accounts out of any maintenance query. */
export function protectedAccountExclusions(settings: MaintenanceSettings): Prisma.UserWhereInput[] {
  const exclusions: Prisma.UserWhereInput[] = protectedAccountConditions().map(condition => ({
    NOT: condition,
  }))
  if (settings.excludedEmailDomains.length > 0) {
    exclusions.push({ emails: { none: inDomains(settings.excludedEmailDomains) } })
  }
  return exclusions
}

/**
 * The accounts the cleanup may consider: never verified, never signed in, never held a session,
 * not a super admin, no login-provider account, no platform role, created before `cutoff`, and not
 * protected. A session row counts as having signed in: register with verification optional signs
 * the account in without setting lastSuccessfulLogin.
 */
export function unverifiedAccountWhere(
  cutoff: Date,
  settings: MaintenanceSettings,
): Prisma.UserWhereInput {
  return {
    accountVerifiedAt: null,
    emailValidated: false,
    lastSuccessfulLogin: null,
    activeSessions: { none: {} },
    isSuperAdmin: false,
    createdAt: { lt: cutoff },
    oAuthAccounts: { none: {} },
    platformRoleAssignments: { none: {} },
    AND: protectedAccountExclusions(settings),
  }
}

const summarySelect = {
  id: true,
  createdAt: true,
  lastSuccessfulLogin: true,
  emails: { select: { email: true, primary: true } },
} as const

type SummaryRow = {
  id: string
  createdAt: Date
  lastSuccessfulLogin: Date | null
  emails: Array<{ email: string | null; primary: boolean }>
}

function summarize(row: SummaryRow): AccountSummary {
  const primary = row.emails.find(entry => entry.primary) ?? row.emails[0]
  return {
    id: row.id,
    email: primary?.email ?? null,
    createdAt: row.createdAt,
    lastSuccessfulLogin: row.lastSuccessfulLogin,
  }
}

/** The lower-cased addresses that accepted an invitation, among `emails`. */
async function acceptedInvitationEmails(db: Db | Tx, emails: string[]): Promise<Set<string>> {
  if (emails.length === 0) return new Set()
  const invites = await db.invite.findMany({
    where: { status: 'ACCEPTED', email: { in: emails, mode: 'insensitive' } },
    select: { email: true },
  })
  return new Set(invites.map(invite => invite.email.toLowerCase()))
}

/**
 * The organizations among `userIds`' memberships that have another member: such an account was
 * invited or added by someone, so it is never abandoned signup debris.
 */
async function usersSharingAnOrganization(db: Db | Tx, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const memberships = await db.organizationMember.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, organization: { select: { _count: { select: { members: true } } } } },
  })
  return new Set(
    memberships
      .filter(membership => membership.organization._count.members > 1)
      .map(membership => membership.userId),
  )
}

/** Cleanup candidates created before `cutoff`, minus invited accounts and shared organizations. */
export async function findUnverifiedAccounts(
  db: Db,
  cutoff: Date,
  settings: MaintenanceSettings,
  extra: Prisma.UserWhereInput = {},
): Promise<AccountSummary[]> {
  const rows = await db.user.findMany({
    where: { ...unverifiedAccountWhere(cutoff, settings), ...extra },
    select: summarySelect,
    orderBy: { createdAt: 'asc' },
  })
  const allEmails = rows.flatMap(row => row.emails.flatMap(entry => entry.email ?? []))
  const invited = await acceptedInvitationEmails(db, allEmails)
  const sharing = await usersSharingAnOrganization(
    db,
    rows.map(row => row.id),
  )
  return rows
    .filter(row => !sharing.has(row.id))
    .filter(row => !row.emails.some(entry => entry.email && invited.has(entry.email.toLowerCase())))
    .map(summarize)
}

let organizationTables: Promise<string[]> | undefined

/** Every table with an `organizationId` column, product tables included, read from the database. */
function tablesWithOrganizationId(db: Db | Tx): Promise<string[]> {
  organizationTables ??= db
    .$queryRaw<Array<{ table_name: string }>>(
      Prisma.sql`SELECT DISTINCT table_name FROM information_schema.columns
        WHERE column_name = 'organizationId' AND table_schema = current_schema()`,
    )
    .then(rows => rows.map(row => row.table_name))
    .catch((error: unknown) => {
      organizationTables = undefined
      throw error
    })
  return organizationTables
}

/** Forget the cached table list (specs, and a long-running process after a migration). */
export function resetOrganizationTableCache(): void {
  organizationTables = undefined
}

function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`
}

/**
 * Whether an organization holds anything beyond what signup created for it (its default roles, its
 * one membership, its audit rows): any row, in any table with an `organizationId` column, so an
 * installation's own tables count without listing them. Used to decide that an organization is
 * empty enough to delete with its only member.
 */
export async function organizationHoldsData(db: Db | Tx, organizationId: string): Promise<boolean> {
  const tables = (await tablesWithOrganizationId(db)).filter(
    table => !ORGANIZATION_SCAFFOLDING_TABLES.has(table),
  )
  for (const table of tables) {
    // The table name comes from information_schema, quoted as an identifier; the id is a parameter.
    const [row] = await db.$queryRaw<Array<{ found: boolean }>>(
      Prisma.sql`SELECT EXISTS (SELECT 1 FROM ${Prisma.raw(quoteIdentifier(table))}
        WHERE "organizationId" = ${organizationId}) AS found`,
    )
    if (row?.found) return true
  }
  return false
}

/**
 * Deletes one abandoned account, with any organization it is the only member of, in a transaction.
 * Returns 'kept' (and changes nothing) when the account no longer qualifies (it verified or signed in
 * since it was selected), when an organization it belongs to has another member or holds data, or
 * when some other table still refers to it.
 */
export async function deleteUnverifiedAccount(
  db: Db,
  userId: string,
  settings: CleanupSettings,
  now: Date,
): Promise<'deleted' | 'kept'> {
  const cutoff = new Date(now.getTime() - settings.deleteDays * DAY_MS)
  try {
    return await db.$transaction(async (tx): Promise<'deleted'> => {
      // Locks the row and re-checks the criteria: a verify racing this waits, then finds no user.
      // Every way out short of the delete throws KeepAccount, so nothing written here survives.
      const locked = await tx.user.updateMany({
        where: { id: userId, ...unverifiedAccountWhere(cutoff, settings) },
        data: { activeOrganizationId: null },
      })
      if (locked.count === 0) throw new KeepAccount()

      const memberships = await tx.organizationMember.findMany({
        where: { userId },
        select: { organizationId: true },
      })
      const organizationIds = memberships.map(membership => membership.organizationId)
      if (await anyOrganizationHoldsData(tx, organizationIds)) throw new KeepAccount()

      if (organizationIds.length > 0) {
        const inOrganizations = { organizationId: { in: organizationIds } }
        await tx.auditLog.deleteMany({ where: inOrganizations })
        await tx.organizationMember.deleteMany({ where: inOrganizations })
        await tx.role.deleteMany({ where: inOrganizations })
        await tx.organization.deleteMany({ where: { id: { in: organizationIds } } })
      }
      await deleteAccountRecords(tx, userId)
      await tx.user.delete({ where: { id: userId } })
      return 'deleted'
    })
  } catch (error) {
    if (error instanceof KeepAccount) return 'kept'
    // A table the cleanup does not know about still refers to the account (a foreign key), or the
    // delete failed some other way. The account stays, deactivated; the next run tries again.
    logger.warn(
      `Kept unverified account ${userId}: ${error instanceof Error ? error.message : 'unknown error'}`,
    )
    return 'kept'
  }
}

/** The account's own auth records: everything that refers to a user who never signed in. */
async function deleteAccountRecords(tx: Tx, userId: string): Promise<void> {
  await tx.userSession.deleteMany({ where: { userId } })
  await tx.loginAttempt.deleteMany({ where: { userId } })
  await tx.securityEvent.deleteMany({ where: { userId } })
  await tx.passwordHistory.deleteMany({ where: { userId } })
  await tx.userPreference.deleteMany({ where: { userId } })
  await tx.apiToken.deleteMany({ where: { userId } })
  await tx.phoneNumber.deleteMany({ where: { userId } })
  await tx.email.deleteMany({ where: { userId } })
  await tx.auditLog.deleteMany({ where: { userId } })
}

/**
 * One cleanup pass. Accounts past UNVERIFIED_ACCOUNT_DELETE_DAYS are deleted (see
 * deleteUnverifiedAccount); active accounts past UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS are deactivated
 * (`isActive = false`, `deactivatedAt`), which also retires any session or token they hold. A dry run
 * counts both and changes nothing.
 *
 * Never touched: verified accounts, anyone who has ever signed in or held a session, super admins,
 * login-provider and invited accounts, members of an organization with someone else in it, excluded
 * email domains and protectedAccountConditions(). An account whose organization holds data is
 * neither deleted nor deactivated.
 */
export async function runUnverifiedAccountCleanup(
  db: Db,
  settings: CleanupSettings,
  options: { dryRun: boolean; now?: Date },
): Promise<CleanupResult> {
  const now = options.now ?? new Date()
  const deleteCutoff = new Date(now.getTime() - settings.deleteDays * DAY_MS)
  const deactivateCutoff = new Date(now.getTime() - settings.deactivateDays * DAY_MS)

  const deletable = await findUnverifiedAccounts(db, deleteCutoff, settings)
  const deleteIds = new Set(deletable.map(account => account.id))
  const deactivatable = (
    await findUnverifiedAccounts(db, deactivateCutoff, settings, { isActive: true })
  ).filter(account => !deleteIds.has(account.id))
  // Someone used an account whose organization holds data: it is not abandoned signup debris, so
  // it is neither deleted nor deactivated, and the dry run does not list it.
  const holdingData = await accountsHoldingData(db, [
    ...deleteIds,
    ...deactivatable.map(account => account.id),
  ])
  const toDelete = deletable.filter(account => !holdingData.has(account.id))
  const toDeactivate = deactivatable.filter(account => !holdingData.has(account.id))

  const result: CleanupResult = {
    dryRun: options.dryRun,
    deleteCandidates: toDelete.length,
    deactivateCandidates: toDeactivate.length,
    deleted: 0,
    deactivated: 0,
    kept: 0,
    toDelete,
    toDeactivate,
  }
  if (options.dryRun) return result

  // One account at a time: each delete is its own transaction, and a nightly pass of a few rows
  // gains nothing from holding many connections at once.
  const keptIds: string[] = []
  for (const account of toDelete) {
    const outcome = await deleteUnverifiedAccount(db, account.id, settings, now) // NOSONAR typescript:S9382
    if (outcome === 'deleted') result.deleted++
    else keptIds.push(account.id)
  }
  result.kept = keptIds.length

  // A kept account is deactivated only when it was kept for another reason (a foreign key the
  // delete did not know about, say), never because its organization holds data.
  const keptHoldingData = await accountsHoldingData(db, keptIds)
  const deactivateIds = [
    ...toDeactivate.map(account => account.id),
    ...keptIds.filter(id => !keptHoldingData.has(id)),
  ]
  if (deactivateIds.length > 0) {
    // The criteria again in the write, so an account that verified or signed in meanwhile is left.
    const deactivated = await db.user.updateMany({
      where: {
        id: { in: deactivateIds },
        isActive: true,
        ...unverifiedAccountWhere(deactivateCutoff, settings),
      },
      data: { isActive: false, deactivatedAt: now },
    })
    result.deactivated = deactivated.count
  }
  return result
}

/**
 * The accounts the grandfather backfill would mark verified: not verified yet, not protected, and
 * either signed in at least once and a member of an organization that holds data, or holding a
 * login-provider account, or invited (their address accepted an invitation).
 */
export async function findGrandfatherCandidates(
  db: Db,
  settings: MaintenanceSettings,
): Promise<GrandfatherCandidate[]> {
  const rows = await db.user.findMany({
    where: { accountVerifiedAt: null, AND: protectedAccountExclusions(settings) },
    select: {
      ...summarySelect,
      _count: { select: { oAuthAccounts: true } },
      organizations: { select: { organizationId: true } },
    },
    orderBy: { createdAt: 'asc' },
  })
  const invited = await acceptedInvitationEmails(
    db,
    rows.flatMap(row => row.emails.flatMap(entry => entry.email ?? [])),
  )

  const candidates: GrandfatherCandidate[] = []
  for (const row of rows) {
    const reasons: GrandfatherCandidate['reasons'] = []
    const organizationIds = row.organizations.map(membership => membership.organizationId)
    // Sequential on purpose (typescript:S9382): one connection for the whole dry run.
    const holdsData =
      row.lastSuccessfulLogin && (await anyOrganizationHoldsData(db, organizationIds)) // NOSONAR
    if (holdsData) {
      reasons.push('signed-in-with-data')
    }
    if (row._count.oAuthAccounts > 0) reasons.push('login-provider')
    if (row.emails.some(entry => entry.email && invited.has(entry.email.toLowerCase()))) {
      reasons.push('invited')
    }
    if (reasons.length > 0) candidates.push({ ...summarize(row), reasons })
  }
  return candidates
}

/** Among `userIds`, the accounts that belong to an organization holding data. */
async function accountsHoldingData(db: Db, userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set()
  const memberships = await db.organizationMember.findMany({
    where: { userId: { in: userIds } },
    select: { userId: true, organizationId: true },
  })
  const byUser = new Map<string, string[]>()
  for (const membership of memberships) {
    byUser.set(membership.userId, [
      ...(byUser.get(membership.userId) ?? []),
      membership.organizationId,
    ])
  }
  const holding = new Set<string>()
  for (const [userId, organizationIds] of byUser) {
    // Sequential on purpose (typescript:S9382): a nightly pass of a few rows, one connection.
    if (await anyOrganizationHoldsData(db, organizationIds)) holding.add(userId) // NOSONAR
  }
  return holding
}

/**
 * Whether any of these organizations holds real data: another member, or any row beyond the
 * scaffolding signup created (see organizationHoldsData).
 */
async function anyOrganizationHoldsData(db: Db | Tx, organizationIds: string[]): Promise<boolean> {
  if (organizationIds.length === 0) return false
  const shared = await db.organizationMember.groupBy({
    by: ['organizationId'],
    where: { organizationId: { in: organizationIds } },
    _count: { _all: true },
  })
  if (shared.some(group => group._count._all > 1)) return true
  // One at a time, and stopping at the first: on a transaction client queries run one at a time
  // anyway, and most organizations are answered by the first table that holds a row.
  for (const organizationId of organizationIds) {
    if (await organizationHoldsData(db, organizationId)) return true // NOSONAR typescript:S9382
  }
  return false
}

/**
 * Marks the reviewed accounts verified (`accountVerifiedAt`), so they keep working once
 * REQUIRE_EMAIL_VERIFICATION is on. Only accounts still unverified and not protected are written.
 * With `markEmailVerified`, their primary address is recorded as verified too (which sets
 * `emailValidated`); without it, the settings page keeps offering them a verification link.
 */
export async function applyGrandfather(
  db: Db,
  userIds: string[],
  settings: MaintenanceSettings,
  options: { markEmailVerified: boolean; now?: Date },
): Promise<number> {
  if (userIds.length === 0) return 0
  const now = options.now ?? new Date()
  return db.$transaction(async tx => {
    const where: Prisma.UserWhereInput = {
      id: { in: userIds },
      accountVerifiedAt: null,
      AND: protectedAccountExclusions(settings),
    }
    const eligible = await tx.user.findMany({ where, select: { id: true } })
    const ids = eligible.map(user => user.id)
    if (ids.length === 0) return 0
    const updated = await tx.user.updateMany({
      where: { id: { in: ids } },
      data: { accountVerifiedAt: now },
    })
    if (options.markEmailVerified) {
      await tx.email.updateMany({
        where: { userId: { in: ids }, primary: true },
        data: { verified: true },
      })
    }
    return updated.count
  })
}

/** The oldest active super admin, the actor a system job's audit row is attributed to. */
export async function systemAuditActorId(db: Db): Promise<string | null> {
  const admin = await db.user.findFirst({
    where: { isSuperAdmin: true, isActive: true },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
  })
  return admin?.id ?? null
}
