import { createCipheriv, randomBytes } from 'node:crypto'
import { planTwoFactorKeyRotation } from './twofa-key-rotation'
import { decryptSecret, encryptSecret, generate2FASecret } from './twofa.helper'

const OLD_KEY = 'change-this-to-a-random-32-character-key'
// Built here, not written out: a literal that looks like a key trips the secret scanner.
const NEW_KEY = 'the-new-key-of-this-spec-'.repeat(3)

const totpSecret = () => generate2FASecret('App', 'user@example.com').secret

// The format stored before GCM: `<iv hex>:<ciphertext hex>`, AES-256-CBC.
function encryptLegacy(secret: string, encryptionKey: string): string {
  const key = Buffer.from(encryptionKey.slice(0, 32).padEnd(32, '0'))
  const iv = randomBytes(16)
  const cipher = createCipheriv('aes-256-cbc', key, iv)
  return `${iv.toString('hex')}:${cipher.update(secret, 'utf8', 'hex') + cipher.final('hex')}`
}

describe('planTwoFactorKeyRotation', () => {
  it('re-encrypts a secret stored under the old key so the new key reads the same secret', () => {
    const secret = totpSecret()
    const stored = encryptSecret(secret, OLD_KEY)

    const plan = planTwoFactorKeyRotation([{ id: 'u1', twoFactorSecret: stored }], OLD_KEY, NEW_KEY)

    expect(plan.alreadyCurrent).toEqual([])
    expect(plan.unreadable).toEqual([])
    expect(plan.rotate).toHaveLength(1)
    expect(plan.rotate[0].id).toBe('u1')
    // What a conditional write compares against, so a concurrent change is not overwritten.
    expect(plan.rotate[0].previous).toBe(stored)
    expect(plan.rotate[0].twoFactorSecret).not.toBe(stored)
    expect(decryptSecret(plan.rotate[0].twoFactorSecret, NEW_KEY)).toBe(secret)
    expect(() => decryptSecret(plan.rotate[0].twoFactorSecret, OLD_KEY)).toThrow()
  })

  it('moves a secret in the older CBC format to the new key and the current format', () => {
    const secret = totpSecret()

    const plan = planTwoFactorKeyRotation(
      [{ id: 'u1', twoFactorSecret: encryptLegacy(secret, OLD_KEY) }],
      OLD_KEY,
      NEW_KEY,
    )

    expect(plan.rotate).toHaveLength(1)
    expect(plan.rotate[0].twoFactorSecret.split(':')).toHaveLength(3)
    expect(decryptSecret(plan.rotate[0].twoFactorSecret, NEW_KEY)).toBe(secret)
  })

  it('leaves a secret the new key already reads alone, so running it twice changes nothing', () => {
    const users = [{ id: 'u1', twoFactorSecret: encryptSecret(totpSecret(), OLD_KEY) }]
    const first = planTwoFactorKeyRotation(users, OLD_KEY, NEW_KEY)

    const second = planTwoFactorKeyRotation(first.rotate, OLD_KEY, NEW_KEY)

    expect(second).toEqual({ rotate: [], alreadyCurrent: ['u1'], unreadable: [] })
  })

  it('reports a secret neither key reads and plans no write for it', () => {
    const plan = planTwoFactorKeyRotation(
      [
        {
          id: 'other-key',
          twoFactorSecret: encryptSecret(totpSecret(), 'some-third-key-entirely'),
        },
        { id: 'legacy-other-key', twoFactorSecret: encryptLegacy(totpSecret(), 'a-fourth-key') },
        { id: 'garbage', twoFactorSecret: 'not-a-stored-secret' },
        { id: 'ok', twoFactorSecret: encryptSecret(totpSecret(), OLD_KEY) },
      ],
      OLD_KEY,
      NEW_KEY,
    )

    expect(plan.unreadable).toEqual(['other-key', 'legacy-other-key', 'garbage'])
    expect(plan.rotate.map(user => user.id)).toEqual(['ok'])
  })
})
