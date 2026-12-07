import { createHmac, randomInt, timingSafeEqual } from 'node:crypto'

/** How long a mailed verification code works. The link in the same email lives longer. */
export const EMAIL_VERIFICATION_CODE_TTL_MINUTES = 15

/** Wrong codes allowed against one code before it is thrown away (a new email brings a new one). */
export const EMAIL_VERIFICATION_CODE_MAX_ATTEMPTS = 5

/**
 * Attempts allowed per account (and per address, for the signed-out form) in
 * EMAIL_VERIFICATION_CODE_WINDOW_MS, across codes: a resend does not buy a fresh run of guesses.
 */
export const EMAIL_VERIFICATION_CODE_ACCOUNT_LIMIT = 10
export const EMAIL_VERIFICATION_CODE_WINDOW_MS = 15 * 60 * 1000

const CODE_PATTERN = /^\d{6}$/

// Keeps the hash from ever matching anything else signed with the same secret.
const CODE_PURPOSE = 'nestled-email-verification-code'

/** A uniformly random 6-digit code, leading zeros kept. */
export function generateVerificationCode(): string {
  return randomInt(0, 1_000_000).toString().padStart(6, '0')
}

/** The code as typed, without spaces or dashes, when it is six digits; otherwise null. */
export function normalizeVerificationCode(code: string | null | undefined): string | null {
  const digits = (code ?? '').replaceAll(/[\s-]/g, '')
  return CODE_PATTERN.test(digits) ? digits : null
}

/**
 * What is stored for a code: an HMAC (keyed with the server secret) of the code, the account and
 * the address it was mailed to. A stolen row reveals no code, and a code only verifies the account
 * and the primary address it was issued for: after an email change it no longer matches.
 */
export function hashVerificationCode(
  secret: string,
  userId: string,
  email: string,
  code: string,
): string {
  return createHmac('sha256', secret)
    .update(`${CODE_PURPOSE}:${userId}:${email}:${code}`)
    .digest('base64url')
}

/** Constant-time comparison of two stored-form hashes. */
export function verificationCodeHashesMatch(expected: string, given: string): boolean {
  const a = Buffer.from(expected)
  const b = Buffer.from(given)
  return a.length === b.length && timingSafeEqual(a, b)
}

export function verificationCodeExpiry(now: Date = new Date()): Date {
  return new Date(now.getTime() + EMAIL_VERIFICATION_CODE_TTL_MINUTES * 60 * 1000)
}
