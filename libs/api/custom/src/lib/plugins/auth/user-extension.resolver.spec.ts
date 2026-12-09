import { ForbiddenException } from '@nestjs/common'
import type { AuthService } from './auth.service'
import { UserExtensionResolver } from './user-extension.resolver'

describe('UserExtensionResolver.emailVerificationPending', () => {
  const refusal = jest.fn()
  const resolver = new UserExtensionResolver({
    emailVerificationRefusal: refusal,
  } as unknown as AuthService)

  beforeEach(() => refusal.mockReset())

  it('answers from the account when its verification state was loaded', () => {
    refusal.mockReturnValueOnce(new ForbiddenException()).mockReturnValueOnce(null)

    expect(resolver.emailVerificationPending({ id: 'u1', accountVerifiedAt: null } as never)).toBe(
      true,
    )
    expect(
      resolver.emailVerificationPending({ id: 'u1', accountVerifiedAt: new Date() } as never),
    ).toBe(false)
  })

  it('answers null, not false, for a user whose verification state was not loaded', () => {
    // A colleague in a member list: only the profile fields are selected.
    expect(resolver.emailVerificationPending({ id: 'u2', firstName: 'Ada' } as never)).toBeNull()
    expect(refusal).not.toHaveBeenCalled()
  })

  it('still answers for an emulated session', () => {
    refusal.mockReturnValue(null)
    expect(resolver.emailVerificationPending({ id: 'u3', isEmulating: true } as never)).toBe(false)
  })
})
