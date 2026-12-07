import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TestHelpers } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { sql, testDatabaseUrl } from '../support/test-db'

// The grandfather backfill and the unverified-account cleanup, run as an operator runs them (the
// scripts behind `pnpm accounts:backfill-verified` and `pnpm accounts:cleanup-unverified`), against
// accounts this spec creates and backdates. Spec files run one at a time, so no other spec writes
// while these run.

const workspaceRoot = resolve(__dirname, '../../../..')
const EXCLUDED_DOMAIN = 'agents.example.com'

function runScript(
  script: string,
  args: string[] = [],
  env: Record<string, string> = { REQUIRE_EMAIL_VERIFICATION: 'true' },
): string {
  return execFileSync(
    'pnpm',
    ['exec', 'tsx', '--tsconfig', 'scripts/tsconfig.json', `scripts/${script}`, ...args],
    {
      cwd: workspaceRoot,
      env: {
        ...process.env,
        DATABASE_URL: testDatabaseUrl,
        CLEANUP_EXCLUDED_EMAIL_DOMAINS: EXCLUDED_DOMAIN,
        ...env,
      },
      encoding: 'utf8',
      timeout: 120_000,
    },
  )
}

function userIdFor(email: string): string {
  return sql(`SELECT "userId" FROM "Email" WHERE "primary" AND lower(email) = lower(:'email')`, {
    email,
  })
}

/** A password signup that never verified, created `daysAgo` days ago. */
async function abandonedSignup(daysAgo: number, email?: string): Promise<string> {
  const { email: registered } = await TestHelpers.registerUnverified(UserFactory.create({ email }))
  const id = userIdFor(registered)
  sql(`UPDATE "User" SET "createdAt" = now() - (:'days' || ' days')::interval WHERE id = :'id'`, {
    id,
    days: String(daysAgo),
  })
  return id
}

/**
 * A verified account made to look like one from before verification was required: never verified,
 * created `daysAgo` days ago, and (until a spec says otherwise) never signed in.
 */
async function legacyAccount(daysAgo: number): Promise<{ id: string; email: string }> {
  const user = await TestHelpers.registerUser()
  sql(
    `UPDATE "Email" SET verified = false WHERE "userId" = :'id' AND "primary";
     UPDATE "User" SET "accountVerifiedAt" = NULL, "lastSuccessfulLogin" = NULL,
       "createdAt" = now() - (:'days' || ' days')::interval WHERE id = :'id';`,
    { id: user.id, days: String(daysAgo) },
  )
  return { id: user.id, email: user.email }
}

function organizationOf(userId: string): string {
  return sql(`SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'id' LIMIT 1`, {
    id: userId,
  })
}

function addInvite(organizationId: string, inviterId: string, email: string, status: string) {
  sql(
    `INSERT INTO "Invite" (id, "updatedAt", "expiresAt", email, token, "inviterId", "organizationId", status)
     VALUES (:'id', now(), now() + interval '7 days', :'email', :'token', :'inviter', :'org', :'status'::"InviteStatus")`,
    {
      id: randomUUID(),
      email,
      token: randomUUID(),
      inviter: inviterId,
      org: organizationId,
      status,
    },
  )
}

function userState(id: string): string {
  return sql(
    `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM "User" WHERE id = :'id') THEN 'deleted'
       WHEN (SELECT "isActive" FROM "User" WHERE id = :'id') THEN 'active' ELSE 'deactivated' END`,
    { id },
  )
}

function isVerified(id: string): boolean {
  return sql(`SELECT "accountVerifiedAt" IS NOT NULL FROM "User" WHERE id = :'id'`, { id }) === 't'
}

describe('grandfather backfill', () => {
  it('lists, then on --apply marks verified, only the real users from before verification was required', async () => {
    // Signed in, in an organization that holds data (a pending invitation).
    const worker = await legacyAccount(200)
    addInvite(organizationOf(worker.id), worker.id, `${randomUUID()}@example.org`, 'PENDING')
    sql(`UPDATE "User" SET "lastSuccessfulLogin" = now() WHERE id = :'id'`, { id: worker.id })
    // Signed in, but its organization holds nothing: not listed.
    const idle = await legacyAccount(200)
    sql(`UPDATE "User" SET "lastSuccessfulLogin" = now() WHERE id = :'id'`, { id: idle.id })
    // A login-provider account.
    const provider = await legacyAccount(200)
    sql(
      `INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'id', now(), 'google', :'sub', :'user')`,
      { id: randomUUID(), sub: randomUUID(), user: provider.id },
    )
    // Invited: its address accepted an invitation.
    const invited = await legacyAccount(200)
    addInvite(organizationOf(worker.id), worker.id, invited.email, 'ACCEPTED')
    // An agent/service identity, which would qualify, but is in an excluded domain.
    const agent = await legacyAccount(200)
    sql(`UPDATE "Email" SET email = :'email' WHERE "userId" = :'id' AND "primary"`, {
      id: agent.id,
      email: `svc-${randomUUID()}@${EXCLUDED_DOMAIN}`,
    })
    sql(
      `INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'id', now(), 'google', :'sub', :'user')`,
      { id: randomUUID(), sub: randomUUID(), user: agent.id },
    )
    // A bot signup: never signed in.
    const bot = await abandonedSignup(3)

    const dryRun = runScript('backfill-verified-accounts.ts')
    expect(dryRun).toContain('Dry run: nothing changed')
    expect(dryRun).toContain(`excluding ${EXCLUDED_DOMAIN}`)
    expect(dryRun).toMatch(new RegExp(`${worker.id}.*signed-in-with-data`))
    expect(dryRun).toMatch(new RegExp(`${provider.id}.*login-provider`))
    expect(dryRun).toMatch(new RegExp(`${invited.id}.*invited`))
    for (const id of [idle.id, agent.id, bot]) expect(dryRun).not.toContain(id)
    // A dry run writes nothing.
    for (const id of [worker.id, provider.id, invited.id]) expect(isVerified(id)).toBe(false)

    const applied = runScript('backfill-verified-accounts.ts', ['--apply'])
    expect(applied).toMatch(/Marked \d+ account\(s\) verified\./)
    for (const id of [worker.id, provider.id, invited.id]) expect(isVerified(id)).toBe(true)
    for (const id of [idle.id, agent.id, bot]) expect(isVerified(id)).toBe(false)
  }, 300_000)
})

describe('unverified-account cleanup', () => {
  it('deactivates after 7 days, deletes after 30, and never touches protected accounts', async () => {
    const old = await abandonedSignup(40)
    const week = await abandonedSignup(10)
    const fresh = await abandonedSignup(2)
    const agent = await abandonedSignup(40, `svc-${randomUUID()}@${EXCLUDED_DOMAIN}`)
    // Signed in once (from before verification was required): never touched.
    const signedIn = await abandonedSignup(40)
    sql(`UPDATE "User" SET "lastSuccessfulLogin" = now() - interval '39 days' WHERE id = :'id'`, {
      id: signedIn,
    })
    // A login-provider account.
    const provider = await abandonedSignup(40)
    sql(
      `INSERT INTO "OAuthAccount" (id, "updatedAt", provider, "providerUserId", "userId")
       VALUES (:'id', now(), 'github', :'sub', :'user')`,
      { id: randomUUID(), sub: randomUUID(), user: provider },
    )
    // Invited: its address accepted an invitation.
    const inviter = await TestHelpers.registerUser()
    const invitedEmail = UserFactory.create().email
    const invited = await abandonedSignup(40, invitedEmail)
    addInvite(organizationOf(inviter.id), inviter.id, invitedEmail, 'ACCEPTED')
    // Verified long ago, never signed in.
    const verified = await legacyAccount(40)
    sql(`UPDATE "User" SET "accountVerifiedAt" = now() - interval '40 days' WHERE id = :'id'`, {
      id: verified.id,
    })
    // An old unverified account whose organization holds data: neither deleted nor deactivated.
    const holdsData = await legacyAccount(40)
    addInvite(organizationOf(holdsData.id), holdsData.id, `${randomUUID()}@example.org`, 'PENDING')
    sql(`DELETE FROM "UserSession" WHERE "userId" = :'id'`, { id: holdsData.id })
    // Signed in by register (a session, no lastSuccessfulLogin), never verified, no data: kept.
    const sessionOnly = await legacyAccount(40)

    const before = [
      old,
      week,
      fresh,
      agent,
      signedIn,
      provider,
      invited,
      verified.id,
      holdsData.id,
      sessionOnly.id,
    ]
    const dryRun = runScript('cleanup-unverified-accounts.ts')
    expect(dryRun).toContain('Dry run: nothing changed')
    // The dry run lists the accounts, for the owner to review.
    expect(dryRun).toContain(old)
    expect(dryRun).toContain(week)
    expect(dryRun).not.toContain(holdsData.id)
    expect(dryRun).not.toContain(sessionOnly.id)
    for (const id of before) expect(userState(id)).toBe('active')

    // Refused while verification is optional: real users who never clicked the link would match.
    expect(() =>
      runScript('cleanup-unverified-accounts.ts', ['--apply'], {
        REQUIRE_EMAIL_VERIFICATION: 'false',
      }),
    ).toThrow()
    for (const id of before) expect(userState(id)).toBe('active')

    const applied = runScript('cleanup-unverified-accounts.ts', ['--apply'])
    expect(applied).toMatch(/Deleted \d+, deactivated \d+, kept \d+/)

    expect(userState(old)).toBe('deleted')
    expect(userState(week)).toBe('deactivated')
    for (const id of [
      fresh,
      agent,
      signedIn,
      provider,
      invited,
      verified.id,
      holdsData.id,
      sessionOnly.id,
    ]) {
      expect(userState(id)).toBe('active')
    }
  }, 300_000)
})
