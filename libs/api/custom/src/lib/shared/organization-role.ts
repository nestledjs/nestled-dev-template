import type { Prisma } from '@nestled-template/api/prisma'

/** The name of the role every organization's owners hold. */
export const OWNER_ROLE_NAME = 'Owner'

type RoleReader = {
  role: {
    findFirst(args: {
      where: { id: string; organizationId: string }
      select: typeof ORGANIZATION_ROLE_SELECT
    }): Promise<OrganizationRole | null>
  }
}

const ORGANIZATION_ROLE_SELECT = {
  id: true,
  name: true,
  organizationId: true,
  permissions: { select: { subject: true, action: true } },
} satisfies Prisma.RoleSelect

export type OrganizationRole = {
  id: string
  name: string
  organizationId: string | null
  permissions: { subject: string; action: string }[]
}

/**
 * The role, only when it belongs to the organization. Roles are per organization: an id from
 * another organization, or one that does not exist, is null here and must be refused by the
 * caller, never treated as "some ordinary role".
 */
export async function findOrganizationRole(
  data: RoleReader,
  organizationId: string,
  roleId: string,
): Promise<OrganizationRole | null> {
  return data.role.findFirst({
    where: { id: roleId, organizationId },
    select: ORGANIZATION_ROLE_SELECT,
  })
}

/**
 * Whether the role is the organization's own Owner role. The name alone is not enough: every
 * organization has a role called Owner, and only this organization's one makes an owner here.
 */
export function isOrganizationOwnerRole(
  role: { name: string; organizationId?: string | null } | null | undefined,
  organizationId: string,
): boolean {
  return role?.name === OWNER_ROLE_NAME && role.organizationId === organizationId
}

/**
 * What one organization member may see of another: who they are, nothing about how their account
 * is secured (second factor, verification, sign-in history, lockout) or what else they belong to.
 */
export const ORGANIZATION_MEMBER_USER_SELECT = {
  id: true,
  firstName: true,
  lastName: true,
  displayName: true,
  avatar: {
    select: {
      id: true,
      url: true,
      publicUrl: true,
      filename: true,
      mimeType: true,
      createdAt: true,
    },
  },
  emails: {
    where: { primary: true },
    select: { id: true, email: true, primary: true },
  },
} satisfies Prisma.UserSelect
