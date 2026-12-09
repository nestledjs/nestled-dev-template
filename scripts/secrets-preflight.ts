/**
 * Checks the API's secrets the way the API does at startup, and exits non-zero on a configuration
 * it would refuse to start with: a missing JWT_SECRET, or a placeholder value published with the
 * template in JWT_SECRET, API_COOKIE_SECRET or TWO_FACTOR_ENCRYPTION_KEY
 * (libs/api/config/src/lib/secrets.ts).
 *
 * `pnpm prisma:deploy`, the documented pre-deploy command, runs it first, so such a deploy stops
 * BEFORE its migrations are applied rather than after them, when the new release fails to start
 * against a database that has already moved on. Like the API, it checks nothing under
 * NODE_ENV=development or test. It prints variable names, never values.
 */
import 'dotenv/config'
import { secretsReport } from '../libs/api/config/src/lib/secrets'

const { errors } = secretsReport()
if (errors.length > 0) {
  for (const error of errors) console.error(`[Secrets] ${error}`)
  console.error(
    '[Secrets] The API would refuse to start with this configuration, so nothing was migrated. ' +
      'Fix the variable(s) above on the service and deploy again. (Applying migrations from a ' +
      "machine that does not hold the service's variables: `pnpm exec prisma migrate deploy`.)",
  )
  process.exit(1)
}
