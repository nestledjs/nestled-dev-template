import { ApiTokenStatus, apiTokenStatus } from './api-token-status'

describe('apiTokenStatus', () => {
  const now = new Date('2026-06-01T12:00:00Z')
  const token = { revoked: false, expiresAt: null as Date | null, authGeneration: 2 }
  const owner = { authGeneration: 2, isActive: true }

  it('is ACTIVE for an unrevoked, current, unexpired token of an active owner', () => {
    expect(apiTokenStatus(token, owner, now)).toBe(ApiTokenStatus.ACTIVE)
    expect(
      apiTokenStatus({ ...token, expiresAt: new Date('2026-06-02T00:00:00Z') }, owner, now),
    ).toBe(ApiTokenStatus.ACTIVE)
  })

  it('is EXPIRED once expiresAt has passed, though nothing revoked it', () => {
    expect(
      apiTokenStatus({ ...token, expiresAt: new Date('2026-05-31T00:00:00Z') }, owner, now),
    ).toBe(ApiTokenStatus.EXPIRED)
  })

  it("is SUPERSEDED once the owner's credentials were reset or revoked (a newer auth generation)", () => {
    expect(apiTokenStatus(token, { ...owner, authGeneration: 3 }, now)).toBe(
      ApiTokenStatus.SUPERSEDED,
    )
  })

  it('is OWNER_INACTIVE when the owner is disabled', () => {
    expect(apiTokenStatus(token, { ...owner, isActive: false }, now)).toBe(
      ApiTokenStatus.OWNER_INACTIVE,
    )
  })

  it('reports REVOKED first, whatever else is true', () => {
    expect(
      apiTokenStatus(
        { ...token, revoked: true, expiresAt: new Date('2020-01-01T00:00:00Z') },
        { authGeneration: 9, isActive: false },
        now,
      ),
    ).toBe(ApiTokenStatus.REVOKED)
  })
})
