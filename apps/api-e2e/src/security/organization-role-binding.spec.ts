import { beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import type { AxiosResponse } from 'axios'
import { TestHelpers, type GraphQLResponse, type TestUser } from '../support/test-helpers'
import { sql } from '../support/test-db'

// Organization roles are per organization, the Owner role is handed out by owners only, an
// invitation's token is never returned by the API, and a member list shows colleagues, not
// accounts. One organization with an owner, an Admin and a Member; the Admin also owns an
// organization of their own, whose roles must be worthless here.

const ADD_MEMBER = `mutation Add($input: AddOrganizationMemberInput!) { addOrganizationMember(input: $input) }`
const UPDATE_ROLE = `mutation Update($input: UpdateMemberRoleInput!) { updateOrganizationMemberRole(input: $input) }`
const INVITE = `mutation Invite($input: CreateInvitationInput!) { createOrganizationInvitation(input: $input) }`

type Errors = { message: string }[] | undefined

/** The GraphQL errors of a request, whether it answered 200 with errors or 400 (validation). */
async function errorsOf(
  request: Promise<AxiosResponse<GraphQLResponse<unknown>>>,
): Promise<Errors> {
  try {
    return (await request).data.errors
  } catch (error) {
    const response = (error as { response?: AxiosResponse<GraphQLResponse<unknown>> }).response
    if (!response) throw error
    return response.data.errors
  }
}

function organizationOf(userId: string): string {
  return sql(
    `SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'id' ORDER BY "createdAt" LIMIT 1`,
    { id: userId },
  )
}

function roleOf(organizationId: string, name: string): string {
  return sql(`SELECT id FROM "Role" WHERE "organizationId" = :'org' AND name = :'name'`, {
    org: organizationId,
    name,
  })
}

function membershipCount(userId: string, organizationId: string): string {
  return sql(
    `SELECT count(*) FROM "OrganizationMember" WHERE "userId" = :'id' AND "organizationId" = :'org'`,
    { id: userId, org: organizationId },
  )
}

describe('organization role assignment, invitation tokens and member profiles', () => {
  let owner: TestUser
  let admin: TestUser
  let member: TestUser
  let organizationId: string
  let otherOrganizationId: string
  let roles: { owner: string; admin: string; member: string }
  let otherOwnerRoleId: string

  beforeAll(async () => {
    owner = await TestHelpers.registerUser()
    admin = await TestHelpers.registerUser()
    member = await TestHelpers.registerUser()
    organizationId = organizationOf(owner.id)
    otherOrganizationId = organizationOf(admin.id)
    roles = {
      owner: roleOf(organizationId, 'Owner'),
      admin: roleOf(organizationId, 'Admin'),
      member: roleOf(organizationId, 'Member'),
    }
    otherOwnerRoleId = roleOf(otherOrganizationId, 'Owner')

    for (const [user, roleId] of [
      [admin, roles.admin],
      [member, roles.member],
    ] as const) {
      const added = await TestHelpers.authenticatedGraphql(ADD_MEMBER, owner, {
        input: { organizationId, userId: user.id, roleId },
      })
      expect(added.data.errors).toBeUndefined()
    }
  })

  describe('a role is assigned only when it belongs to the organization', () => {
    it('an Admin cannot add a member as Owner', async () => {
      const target = await TestHelpers.registerUser()
      const errors = await errorsOf(
        TestHelpers.authenticatedGraphql(ADD_MEMBER, admin, {
          input: { organizationId, userId: target.id, roleId: roles.owner },
        }),
      )
      expect(errors?.[0]?.message).toMatch(/only organization owners/i)
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })

    it('an Admin cannot add a member with a role of another organization, or an unknown role', async () => {
      const target = await TestHelpers.registerUser()
      for (const roleId of [otherOwnerRoleId, randomUUID()]) {
        const errors = await errorsOf(
          TestHelpers.authenticatedGraphql(ADD_MEMBER, admin, {
            input: { organizationId, userId: target.id, roleId },
          }),
        )
        expect(errors?.[0]?.message).toMatch(/role not found in this organization/i)
      }
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })

    it('an Admin cannot invite with a role of another organization, or as Owner', async () => {
      const email = TestHelpers.generateTestEmail('bound-invite')
      const foreign = await errorsOf(
        TestHelpers.authenticatedGraphql(INVITE, admin, {
          input: { organizationId, email, roleId: otherOwnerRoleId },
        }),
      )
      expect(foreign?.[0]?.message).toMatch(/role not found in this organization/i)
      const asOwner = await errorsOf(
        TestHelpers.authenticatedGraphql(INVITE, admin, {
          input: { organizationId, email, roleId: roles.owner },
        }),
      )
      expect(asOwner?.[0]?.message).toMatch(/only organization owners/i)
      expect(sql(`SELECT count(*) FROM "Invite" WHERE email = :'email'`, { email })).toBe('0')
    })

    it('an owner cannot change a member to a role of another organization', async () => {
      const errors = await errorsOf(
        TestHelpers.authenticatedGraphql(UPDATE_ROLE, owner, {
          input: { organizationId, userId: member.id, roleId: otherOwnerRoleId },
        }),
      )
      expect(errors?.[0]?.message).toMatch(/role not found in this organization/i)
      expect(
        sql(
          `SELECT "roleId" FROM "OrganizationMember" WHERE "userId" = :'id' AND "organizationId" = :'org'`,
          { id: member.id, org: organizationId },
        ),
      ).toBe(roles.member)
    })

    it('an Admin still adds a member with a role they may grant', async () => {
      const target = await TestHelpers.registerUser()
      const added = await TestHelpers.authenticatedGraphql<{ addOrganizationMember: boolean }>(
        ADD_MEMBER,
        admin,
        { input: { organizationId, userId: target.id, roleId: roles.member } },
      )
      expect(added.data.errors).toBeUndefined()
      expect(added.data.data.addOrganizationMember).toBe(true)
      expect(membershipCount(target.id, organizationId)).toBe('1')
    })

    it('the database refuses a membership or an invitation with a role of another organization', async () => {
      const target = await TestHelpers.registerUser()
      expect(() =>
        sql(
          `INSERT INTO "OrganizationMember" (id, "updatedAt", "userId", "organizationId", "roleId")
           VALUES (gen_random_uuid(), now(), :'user', :'org', :'role')`,
          { user: target.id, org: organizationId, role: otherOwnerRoleId },
        ),
      ).toThrow()
      expect(() =>
        sql(
          `UPDATE "OrganizationMember" SET "roleId" = :'role'
           WHERE "userId" = :'user' AND "organizationId" = :'org'`,
          { user: member.id, org: organizationId, role: otherOwnerRoleId },
        ),
      ).toThrow()
      expect(() =>
        sql(
          `INSERT INTO "Invite" (id, "updatedAt", "expiresAt", email, token, "inviterId", "organizationId", "roleId")
           VALUES (gen_random_uuid(), now(), now() + interval '1 day', :'email', :'token', :'user', :'org', :'role')`,
          {
            email: TestHelpers.generateTestEmail('trigger'),
            token: randomUUID(),
            user: owner.id,
            org: organizationId,
            role: otherOwnerRoleId,
          },
        ),
      ).toThrow()
      expect(membershipCount(target.id, organizationId)).toBe('0')
    })
  })

  describe('the invitation token', () => {
    it('is not what creating an invitation returns, and no invitation field carries it', async () => {
      const email = TestHelpers.generateTestEmail('secret-invite')
      const invited = await TestHelpers.authenticatedGraphql<{
        createOrganizationInvitation: string
      }>(INVITE, admin, { input: { organizationId, email, roleId: roles.member } })
      expect(invited.data.errors).toBeUndefined()
      const invitationId = invited.data.data.createOrganizationInvitation
      const token = TestHelpers.invitationTokenFor(invitationId)
      expect(token).toMatch(/^[0-9a-f]{64}$/)
      expect(invitationId).not.toBe(token)

      // The field does not exist: asking for it is refused before anything runs.
      const asked = await errorsOf(
        TestHelpers.authenticatedGraphql(
          `query Q($organizationId: String!) { organizationInvitations(organizationId: $organizationId) { id token } }`,
          member,
          { organizationId },
        ),
      )
      expect(asked?.[0]?.message).toMatch(/cannot query field "token"/i)

      const listed = await TestHelpers.authenticatedGraphql<{
        organizationInvitations: { id: string; email: string }[]
      }>(
        `query Q($organizationId: String!) {
          organizationInvitations(organizationId: $organizationId) {
            id email status expiresAt role { id name } inviter { id firstName lastName }
          }
        }`,
        member,
        { organizationId },
      )
      expect(listed.data.errors).toBeUndefined()
      expect(listed.data.data.organizationInvitations.map(invite => invite.id)).toContain(
        invitationId,
      )
      expect(JSON.stringify(listed.data)).not.toContain(token)

      // The mailed link still works for the invitee.
      const details = await TestHelpers.graphql<{ getInvitationDetails: { email: string } }>(
        `query D($token: String!) { getInvitationDetails(token: $token) { email } }`,
        { token },
      )
      expect(details.data.data.getInvitationDetails.email).toBe(email)
    })
  })

  describe('a member list', () => {
    it('shows who the colleagues are', async () => {
      const listed = await TestHelpers.authenticatedGraphql<{
        userOrganizationMembers: {
          userId: string
          user: { id: string; firstName: string; emails: { email: string; primary: boolean }[] }
          role: { name: string }
        }[]
      }>(
        `query M($organizationId: String!) {
          userOrganizationMembers(organizationId: $organizationId) {
            id userId roleId createdAt
            user { id firstName lastName displayName emails { id email primary } }
            role { id name }
          }
        }`,
        member,
        { organizationId },
      )
      expect(listed.data.errors).toBeUndefined()
      const ownerRow = listed.data.data.userOrganizationMembers.find(row => row.userId === owner.id)
      expect(ownerRow?.role.name).toBe('Owner')
      expect(ownerRow?.user.emails).toEqual([
        expect.objectContaining({ email: owner.email, primary: true }),
      ])
    })

    it('does not carry how a colleague secures or uses their account', async () => {
      // The owner has signed in and verified, so the columns hold values to leak.
      expect(
        sql(
          `SELECT "lastSuccessfulLogin" IS NOT NULL AND "accountVerifiedAt" IS NOT NULL
             AND "activeOrganizationId" IS NOT NULL FROM "User" WHERE id = :'id'`,
          { id: owner.id },
        ),
      ).toBe('t')

      const nullable = await TestHelpers.authenticatedGraphql<{
        userOrganizationMembers: { user: Record<string, unknown> }[]
      }>(
        `query M($organizationId: String!) {
          userOrganizationMembers(organizationId: $organizationId) {
            user { id lastSuccessfulLogin lastFailedLogin lockedUntil accountVerifiedAt activeOrganizationId }
          }
        }`,
        member,
        { organizationId },
      )
      expect(nullable.data.errors).toBeUndefined()
      for (const row of nullable.data.data.userOrganizationMembers) {
        expect(row.user).toEqual({
          id: expect.any(String),
          lastSuccessfulLogin: null,
          lastFailedLogin: null,
          lockedUntil: null,
          accountVerifiedAt: null,
          activeOrganizationId: null,
        })
      }

      for (const field of [
        'isSuperAdmin',
        'twoFactorEnabled',
        'twoFactorMethod',
        'failedLoginCount',
        'emailValidated',
        'isActive',
        'emails { verified }',
      ]) {
        const response = await TestHelpers.authenticatedGraphql<{
          userOrganizationMembers: { user: unknown }[] | null
        }>(
          `query M($organizationId: String!) {
            userOrganizationMembers(organizationId: $organizationId) { user { ${field} } }
          }`,
          member,
          { organizationId },
        )
        // A non-null field that was not loaded: an error, and no value anywhere in the answer.
        expect(response.data.errors, field).toBeDefined()
        expect(JSON.stringify(response.data.data ?? null), field).not.toMatch(/true|false|NONE|\d/)
      }
    })
  })
})
