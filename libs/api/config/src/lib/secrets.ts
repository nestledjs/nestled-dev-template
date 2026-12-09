// The signing and encryption secrets every installation needs, and the rules they are held to.
//
// The values `.env.example` and the setup docs once showed for them are public, so an installation
// that still runs with one signs its sessions with a key anyone can read. Outside local
// development and tests the API therefore refuses to start with such a value (validation.ts), and
// nothing in the code falls back to a built-in one.

export type SecretName = 'JWT_SECRET' | 'API_COOKIE_SECRET' | 'TWO_FACTOR_ENCRYPTION_KEY'

/** The shortest value that is not warned about. `openssl rand -hex 32` gives 64 characters. */
export const MIN_SECRET_LENGTH = 32

const HOW_TO_GENERATE = 'Generate one with `openssl rand -hex 32`.'

/**
 * What the API signs with when JWT_SECRET is empty under NODE_ENV=development or test, so a fresh
 * clone runs without inventing a secret first. It is published here, so it is also a refused
 * placeholder: a value copied from this file never passes the check below.
 */
export const DEVELOPMENT_ONLY_JWT_SECRET =
  'dev-only-jwt-secret-published-in-the-template-never-use-outside-local-development'

// Every value the template has shown for these variables: in `.env.example`, in the setup docs, and
// as a fallback in code. Compared in lower case.
const PUBLISHED_PLACEHOLDERS = new Set([
  'jwt_secret',
  'secret',
  'change-this-in-production',
  'change-this-to-a-random-32-character-key',
  'replace-with-a-real-secret',
  'replace-with-a-real-cookie-secret',
])

// What a placeholder is written like, so one from a later example file or a guide is caught too.
const PLACEHOLDER_PREFIXES = ['change-this', 'change-me', 'changeme', 'replace-with', 'your-']

/** Is this one of the published example values (or written like one), not a secret of its own? */
export function isPlaceholderSecret(name: string, value: string): boolean {
  const normalized = value.trim().toLowerCase()
  return (
    normalized === name.toLowerCase() ||
    normalized === DEVELOPMENT_ONLY_JWT_SECRET ||
    PUBLISHED_PLACEHOLDERS.has(normalized) ||
    PLACEHOLDER_PREFIXES.some(prefix => normalized.startsWith(prefix))
  )
}

// NODE_ENV as the API build compiled it in: webpack replaces this expression with the build's mode,
// so a production build reads `production` here whatever the variable says at run time. Run from
// source (tests, scripts) it is simply the variable.
const BUILT_NODE_ENV: string | null = process.env['NODE_ENV'] ?? null

const isLocal = (nodeEnv: string | null | undefined): boolean =>
  nodeEnv === 'development' || nodeEnv === 'test'

/**
 * Are the secrets held to the production rules? Yes unless NODE_ENV is exactly `development` or
 * `test`: an unset or unknown NODE_ENV (`stage`, a typo) is a deployment as far as this check can
 * tell. A production build of the API always answers yes, even when it is started with
 * NODE_ENV=development, so the development default below cannot be reached in one. A development
 * build (`nx serve api`) started without NODE_ENV counts as development.
 *
 * `builtNodeEnv` is for specs; leave it out.
 */
export function secretsAreEnforced(
  env: NodeJS.ProcessEnv = process.env,
  builtNodeEnv: string | null = BUILT_NODE_ENV,
): boolean {
  return builtNodeEnv === 'production' || !isLocal(env['NODE_ENV'] ?? builtNodeEnv)
}

interface SecretRule {
  name: SecretName
  /** Said when the variable is empty. A rule with `required` stops startup instead. */
  whenMissing: string
  required?: boolean
}

// Only a missing JWT_SECRET stops startup: the API has never started without one. The other two
// were optional before this check existed (the deploy checklist never listed them), so an
// installation without them is warned, not stopped; what it runs with then is never a known value.
const SECRET_RULES: SecretRule[] = [
  {
    name: 'JWT_SECRET',
    required: true,
    whenMissing: `JWT_SECRET is not set. It signs every session. ${HOW_TO_GENERATE}`,
  },
  {
    name: 'API_COOKIE_SECRET',
    whenMissing:
      'API_COOKIE_SECRET is not set, so the API cannot sign cookies (nothing in the template ' +
      `signs one; \`res.cookie(..., { signed: true })\` would throw). ${HOW_TO_GENERATE}`,
  },
  {
    name: 'TWO_FACTOR_ENCRYPTION_KEY',
    whenMissing:
      'TWO_FACTOR_ENCRYPTION_KEY is not set, so stored 2FA secrets are encrypted with JWT_SECRET. ' +
      'Changing either one later needs `pnpm auth:rotate-two-factor-key` first, or users who ' +
      'set up 2FA cannot sign in.',
  },
]

export interface SecretsReport {
  /** Each one stops startup. */
  errors: string[]
  /** Logged at startup; the API still starts. */
  warnings: string[]
}

/**
 * The secrets checked against the rules above. Messages name the variable and never contain its
 * value. Empty under NODE_ENV=development or test.
 *
 * - not set: an error for JWT_SECRET, a warning for the other two;
 * - a published placeholder: an error, always;
 * - its own value but shorter than MIN_SECRET_LENGTH: a warning only, so an installation that
 *   already runs on a short secret keeps starting after an upgrade.
 */
export function secretsReport(
  env: NodeJS.ProcessEnv = process.env,
  builtNodeEnv: string | null = BUILT_NODE_ENV,
): SecretsReport {
  const report: SecretsReport = { errors: [], warnings: [] }
  if (!secretsAreEnforced(env, builtNodeEnv)) return report

  for (const rule of SECRET_RULES) {
    const value = env[rule.name]?.trim() ?? ''
    if (value.length === 0) {
      const target = rule.required ? report.errors : report.warnings
      target.push(rule.whenMissing)
    } else if (isPlaceholderSecret(rule.name, value)) {
      report.errors.push(
        `${rule.name} is still a placeholder value published with the template, which anyone can ` +
          `read. Set it to a secret of your own. ${HOW_TO_GENERATE}`,
      )
    } else if (value.length < MIN_SECRET_LENGTH) {
      report.warnings.push(
        `${rule.name} is shorter than ${MIN_SECRET_LENGTH} characters. The API starts, but ` +
          `replace it with a longer one when you can. ${HOW_TO_GENERATE}`,
      )
    }
  }
  return report
}

/**
 * Under NODE_ENV=development or test only, give an empty JWT_SECRET the published development
 * value, so `cp .env.example .env` is enough to run locally. Returns whether it did.
 */
export function applyDevelopmentSecretDefaults(
  env: NodeJS.ProcessEnv = process.env,
  builtNodeEnv: string | null = BUILT_NODE_ENV,
): boolean {
  if (secretsAreEnforced(env, builtNodeEnv)) return false
  if ((env['JWT_SECRET']?.trim() ?? '').length > 0) return false
  env['JWT_SECRET'] = DEVELOPMENT_ONLY_JWT_SECRET
  return true
}

// The value as it was given (an installation's key must not change under it), or undefined when
// it is empty or only white space.
const present = (value: string | undefined): string | undefined =>
  value !== undefined && value.trim().length > 0 ? value : undefined

/**
 * The key stored 2FA secrets are encrypted with: TWO_FACTOR_ENCRYPTION_KEY, or JWT_SECRET when
 * that is empty (an empty string counts as unset, so the key is never the empty string). Either
 * way it is a value the checks above have accepted, never a built-in one.
 */
export function twoFactorEncryptionKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return present(env['TWO_FACTOR_ENCRYPTION_KEY']) ?? present(env['JWT_SECRET'])
}

/** API_COOKIE_SECRET, or undefined when empty: the API then signs no cookie at all. */
export function cookieSecret(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return present(env['API_COOKIE_SECRET'])
}

// Applied when this module is first imported, which is before anything reads JWT_SECRET: main.ts
// imports `dotenv/config` and then this library ahead of the application modules, and several of
// those read `process.env['JWT_SECRET']` while they are being imported
// (`JwtModule.register({ secret: process.env['JWT_SECRET'] })`). A call from bootstrap() would come
// too late for them.
export const DEVELOPMENT_JWT_SECRET_APPLIED = applyDevelopmentSecretDefaults()

/**
 * What bootstrap logs as warnings: the report's warnings, or under development and test a note
 * that the built-in JWT_SECRET is in use.
 */
export function secretsStartupWarnings(
  env: NodeJS.ProcessEnv = process.env,
  developmentSecretApplied: boolean = DEVELOPMENT_JWT_SECRET_APPLIED,
): string[] {
  const notice = developmentSecretApplied
    ? [
        'JWT_SECRET is empty: using the development-only value built into the template. It is ' +
          'public, and the API refuses it outside NODE_ENV=development and test.',
      ]
    : []
  return [...notice, ...secretsReport(env).warnings]
}
