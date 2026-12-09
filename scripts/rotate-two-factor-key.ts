/**
 * Re-encrypts stored 2FA secrets when their encryption key changes.
 *
 * The key is TWO_FACTOR_ENCRYPTION_KEY, or JWT_SECRET when that is empty. Once it changes, the API
 * can no longer read the secrets stored under the old one, and every user who set up 2FA is
 * refused at sign-in. This happens when you
 *
 *   - replace a placeholder TWO_FACTOR_ENCRYPTION_KEY (or JWT_SECRET) from an old `.env.example`,
 *     which the API now refuses to start with outside local development;
 *   - set TWO_FACTOR_ENCRYPTION_KEY for the first time on an installation that ran without it; or
 *   - rotate either secret.
 *
 * Run it with the NEW settings in the environment (as the API will have them) and the key that was
 * in effect until now in TWO_FACTOR_OLD_ENCRYPTION_KEY:
 *
 *   TWO_FACTOR_OLD_ENCRYPTION_KEY=<old key> pnpm auth:rotate-two-factor-key            # dry run
 *   TWO_FACTOR_OLD_ENCRYPTION_KEY=<old key> pnpm auth:rotate-two-factor-key --apply
 *
 * The old key is the old TWO_FACTOR_ENCRYPTION_KEY, or the old JWT_SECRET if that variable was not
 * set. Dry run by default: it counts and changes nothing. With --apply, deploy the API with the new
 * settings straight afterwards: until then the running API still holds the old key and refuses 2FA
 * sign-ins. Running it again is harmless; secrets the new key already reads are left alone.
 *
 * Runs against DATABASE_URL (DATABASE_SSL honored, as the API does). Prints user ids only, never a
 * key or a secret.
 */
import 'dotenv/config'
import { PrismaPg } from '@prisma/adapter-pg'
import { PrismaClient } from '@nestled-template/api/prisma'
import { isPlaceholderSecret, twoFactorEncryptionKey } from '@nestled-template/api/config'
import { databaseSsl } from '../libs/api/core/data-access/src/lib/database-ssl'
import { planTwoFactorKeyRotation } from '../libs/api/custom/src/lib/plugins/auth/twofa-key-rotation'

const apply = process.argv.slice(2).includes('--apply')

function keys(): { oldKey: string; newKey: string } {
  const oldKey = process.env['TWO_FACTOR_OLD_ENCRYPTION_KEY']
  if (oldKey === undefined) {
    throw new Error(
      'TWO_FACTOR_OLD_ENCRYPTION_KEY is not set: give the key in effect until now (the old ' +
        'TWO_FACTOR_ENCRYPTION_KEY, or the old JWT_SECRET if that variable was not set).',
    )
  }
  const newKey = twoFactorEncryptionKey()
  if (!newKey) {
    throw new Error('Neither TWO_FACTOR_ENCRYPTION_KEY nor JWT_SECRET is set: there is no new key.')
  }
  if (isPlaceholderSecret('TWO_FACTOR_ENCRYPTION_KEY', newKey)) {
    throw new Error(
      'The new key is a placeholder value published with the template. Generate one with ' +
        '`openssl rand -hex 32`.',
    )
  }
  if (newKey === oldKey) {
    throw new Error('The new key is the same as TWO_FACTOR_OLD_ENCRYPTION_KEY: nothing to do.')
  }
  return { oldKey, newKey }
}

async function main(): Promise<void> {
  const connectionString = process.env['DATABASE_URL']
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set')
  }
  const { oldKey, newKey } = keys()
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString, ssl: databaseSsl(connectionString) }),
  })
  try {
    const users = await db.user.findMany({
      where: { twoFactorSecret: { not: null } },
      select: { id: true, twoFactorSecret: true },
    })
    const plan = planTwoFactorKeyRotation(
      users.flatMap(user =>
        user.twoFactorSecret ? [{ id: user.id, twoFactorSecret: user.twoFactorSecret }] : [],
      ),
      oldKey,
      newKey,
    )
    console.log(
      `${users.length} stored 2FA secret(s): ${plan.rotate.length} ` +
        `${apply ? 'to re-encrypt' : 'would be re-encrypted'}, ${plan.alreadyCurrent.length} ` +
        `already under the new key, ${plan.unreadable.length} that neither key reads.`,
    )
    for (const id of plan.unreadable) {
      console.log(`  unreadable with either key, left as it is: user ${id}`)
    }

    if (!apply) {
      console.log('\nDry run: nothing changed. Run again with --apply.')
      return
    }
    await db.$transaction(
      plan.rotate.map(user =>
        db.user.update({
          where: { id: user.id },
          data: { twoFactorSecret: user.twoFactorSecret },
        }),
      ),
    )
    console.log(
      `\nRe-encrypted ${plan.rotate.length} secret(s). Deploy the API with the new settings now.`,
    )
  } finally {
    await db.$disconnect()
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error)
  process.exit(1)
})
