import {
  findOrganizationRole,
  isOrganizationOwnerRole,
  ORGANIZATION_MEMBER_USER_SELECT,
} from './organization-role'

describe('findOrganizationRole', () => {
  it('asks for the role inside the organization, with its permissions', async () => {
    const role = { id: 'role-1', name: 'Member', organizationId: 'org-1', permissions: [] }
    const findFirst = jest.fn().mockResolvedValue(role)

    await expect(findOrganizationRole({ role: { findFirst } }, 'org-1', 'role-1')).resolves.toBe(
      role,
    )
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: 'role-1', organizationId: 'org-1' },
      select: {
        id: true,
        name: true,
        organizationId: true,
        permissions: { select: { subject: true, action: true } },
      },
    })
  })

  it('answers null for a role the organization does not have', async () => {
    const findFirst = jest.fn().mockResolvedValue(null)
    await expect(
      findOrganizationRole({ role: { findFirst } }, 'org-1', 'role-of-another-organization'),
    ).resolves.toBeNull()
  })
})

describe('isOrganizationOwnerRole', () => {
  it('is true only for the Owner role of that organization', () => {
    expect(isOrganizationOwnerRole({ name: 'Owner', organizationId: 'org-1' }, 'org-1')).toBe(true)
    expect(isOrganizationOwnerRole({ name: 'Owner', organizationId: 'org-2' }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole({ name: 'Owner', organizationId: null }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole({ name: 'Owner' }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole({ name: 'Admin', organizationId: 'org-1' }, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole(null, 'org-1')).toBe(false)
    expect(isOrganizationOwnerRole(undefined, 'org-1')).toBe(false)
  })
})

describe('ORGANIZATION_MEMBER_USER_SELECT', () => {
  it('names identity fields only', () => {
    expect(Object.keys(ORGANIZATION_MEMBER_USER_SELECT)).toEqual([
      'id',
      'firstName',
      'lastName',
      'displayName',
      'avatar',
      'emails',
    ])
    expect(ORGANIZATION_MEMBER_USER_SELECT.emails.select).toEqual({
      id: true,
      email: true,
      primary: true,
    })
  })
})
