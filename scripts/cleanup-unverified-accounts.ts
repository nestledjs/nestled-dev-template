/**
 * The unverified-account cleanup, run by hand (the daily job runs the same pass when
 * UNVERIFIED_ACCOUNT_CLEANUP_ENABLED=true).
 *
 * Dry run by default: prints how many abandoned signups would be deactivated
 * (UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS, default 7) and deleted (UNVERIFIED_ACCOUNT_DELETE_DAYS,
 * default 30), and changes nothing. Never touches verified accounts, anyone who has signed in,
 * super admins, invited or login-provider accounts, or CLEANUP_EXCLUDED_EMAIL_DOMAINS.
 *
 *   pnpm accounts:cleanup-unverified            # dry run: counts only
 *   pnpm accounts:cleanup-unverified --apply    # deactivate and delete
 *
 * Runs against DATABASE_URL. Run the grandfather backfill first (scripts/backfill-verified-accounts.ts).
 */
import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@nestled-template/api/prisma'
import { configuration } from '@nestled-template/api/config'
import { databaseSsl } from '../libs/api/core/data-access/src/lib/database-ssl'
import { runUnverifiedAccountCleanup } from '../libs/api/custom/src/lib/plugins/auth/unverified-accounts/unverified-accounts'

const apply = process.argv.slice(2).includes('--apply')

async function main(): Promise<void> {
  const connectionString = process.env['DATABASE_URL']
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set')
  }
  const settings = configuration().unverifiedAccountCleanup
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString, ssl: databaseSsl(connectionString) }),
  })
  try {
    const result = await runUnverifiedAccountCleanup(db, settings, { dryRun: !apply })
    console.log(
      `Unverified accounts past ${settings.deleteDays} days (delete): ${result.deleteCandidates}`,
    )
    console.log(
      `Unverified accounts past ${settings.deactivateDays} days (deactivate): ${result.deactivateCandidates}`,
    )
    if (result.dryRun) {
      console.log('\nDry run: nothing changed. Run again with --apply to clean up.')
      return
    }
    console.log(
      `\nDeleted ${result.deleted}, deactivated ${result.deactivated}, kept ${result.kept} ` +
        '(kept: holds data, or verified or signed in meanwhile).',
    )
  } finally {
    await db.$disconnect()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
