import { decryptSecret, encryptSecret } from './twofa.helper'

// A stored TOTP secret is base32 (speakeasy). The older CBC format carries no authentication, so a
// wrong key can decrypt it to noise without an error; this is how that is told from a real one.
const BASE32_SECRET = /^[A-Z2-7]{16,}=*$/

export interface StoredTwoFactorSecret {
  id: string
  twoFactorSecret: string
}

export interface RotatedTwoFactorSecret extends StoredTwoFactorSecret {
  /**
   * What was stored when the plan was made. Write only where this is still the stored value, so a
   * secret the running API changed in the meantime (a new enrollment) is never overwritten.
   */
  previous: string
}

export interface TwoFactorKeyRotationPlan {
  /** Rows to write: the same secret, encrypted with the new key. */
  rotate: RotatedTwoFactorSecret[]
  /** Ids whose secret the new key already reads: left as they are, so a second run is harmless. */
  alreadyCurrent: string[]
  /** Ids whose secret neither key reads: left as they are, for the operator to look at. */
  unreadable: string[]
}

function readable(stored: string, key: string): string | undefined {
  try {
    const secret = decryptSecret(stored, key)
    return BASE32_SECRET.test(secret) ? secret : undefined
  } catch {
    return undefined
  }
}

/**
 * What changing the 2FA encryption key from `oldKey` to `newKey` has to write, without writing it.
 * The keys are whatever `twoFactor.encryptionKey` was and will be (TWO_FACTOR_ENCRYPTION_KEY, or
 * JWT_SECRET when that is empty). Nothing here logs or returns a key or a decrypted secret.
 */
export function planTwoFactorKeyRotation(
  users: StoredTwoFactorSecret[],
  oldKey: string,
  newKey: string,
): TwoFactorKeyRotationPlan {
  const plan: TwoFactorKeyRotationPlan = { rotate: [], alreadyCurrent: [], unreadable: [] }
  for (const user of users) {
    if (readable(user.twoFactorSecret, newKey) !== undefined) {
      plan.alreadyCurrent.push(user.id)
      continue
    }
    const secret = readable(user.twoFactorSecret, oldKey)
    if (secret === undefined) plan.unreadable.push(user.id)
    else {
      plan.rotate.push({
        id: user.id,
        twoFactorSecret: encryptSecret(secret, newKey),
        previous: user.twoFactorSecret,
      })
    }
  }
  return plan
}
