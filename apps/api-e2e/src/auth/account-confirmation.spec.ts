import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { TestHelpers, type TestUser } from '../support/test-helpers'
import { UserFactory } from '../support/factories/user.factory'
import { sql } from '../support/test-db'
import { accountConfirmationCodeHash } from '../support/verification'

// A session alone must not be able to add a way into the account, mint a credential that outlives
// the session, delete the account or hand an organization on. Each of these mutations asks for
// the current password first, or, for an account with no password, the code mailed to it.

const CONFIRMATION = `$confirmation: AccountConfirmationInput`
const GENERATE_TOKEN = `mutation($input: GenerateApiTokenInput!, ${CONFIRMATION}) {
  generateApiToken(input: $input, confirmation: $confirmation) { token apiToken { id } }
}`
const ROTATE_TOKEN = `mutation($input: RotateApiTokenInput!, ${CONFIRMATION}) {
  rotateApiToken(input: $input, confirmation: $confirmation) { token }
}`
const LINK_PROVIDER = `mutation($input: LinkOAuthInput!, ${CONFIRMATION}) {
  linkOAuthAccount(input: $input, confirmation: $confirmation)
}`
const UNLINK_PROVIDER = `mutation($input: UnlinkOAuthInput!, ${CONFIRMATION}) {
  unlinkOAuthAccount(input: $input, confirmation: $confirmation)
}`
const TRANSFER = `mutation($input: TransferOwnershipInput!, ${CONFIRMATION}) {
  transferOrganizationOwnership(input: $input, confirmation: $confirmation)
}`
const DELETE_ACCOUNT = `mutation(${CONFIRMATION}) { deleteUserAccount(confirmation: $confirmation) }`

type Confirmation = { currentPassword?: string; emailCode?: string }

function count(statement: string, userId: string): string {
  return sql(statement, { userId })
}

async function account() {
  const userData = UserFactory.create()
  const user = await TestHelpers.registerUser(userData)
  return { user, password: userData.password }
}

/** The code of the first error, or its message when it has none. */
function refusal(response: { data: { errors?: Array<Record<string, any>> } }): string {
  const error = response.data.errors?.[0]
  return String(error?.['extensions']?.['code'] ?? error?.['message'] ?? 'no error')
}

function message(response: { data: { errors?: Array<Record<string, any>> } }): string {
  return String(response.data.errors?.[0]?.['message'] ?? 'no error')
}

describe('Mutations that would let a borrowed session keep the account', () => {
  /** Each mutation with harmless input: none of them gets as far as acting on it unconfirmed. */
  function attempts(user: TestUser, organizationId: string) {
    const run =
      (query: string, variables: Record<string, unknown>) => (confirmation?: Confirmation) =>
        TestHelpers.authenticatedGraphql<Record<string, unknown>>(query, user, {
          ...variables,
          ...(confirmation && { confirmation }),
        })
    return {
      generateApiToken: run(GENERATE_TOKEN, { input: { name: 'unconfirmed' } }),
      rotateApiToken: run(ROTATE_TOKEN, { input: { tokenId: randomUUID() } }),
      linkOAuthAccount: run(LINK_PROVIDER, { input: { provider: 'GOOGLE', token: 'not-a-token' } }),
      unlinkOAuthAccount: run(UNLINK_PROVIDER, { input: { provider: 'GOOGLE' } }),
      transferOrganizationOwnership: run(TRANSFER, {
        input: { organizationId, newOwnerUserId: user.id },
      }),
      deleteUserAccount: run(DELETE_ACCOUNT, {}),
    }
  }

  function organizationOf(userId: string): string {
    return count(
      `SELECT "organizationId" FROM "OrganizationMember" WHERE "userId" = :'userId' LIMIT 1`,
      userId,
    )
  }

  it('are refused on the session alone, and nothing happens', async () => {
    const { user } = await account()
    const mutations = attempts(user, organizationOf(user.id))

    for (const [name, attempt] of Object.entries(mutations)) {
      expect(`${name}: ${refusal(await attempt())}`).toBe(`${name}: REAUTHENTICATION_REQUIRED`)
    }

    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('0')
    expect(count(`SELECT count(*) FROM "OAuthAccount" WHERE "userId" = :'userId'`, user.id)).toBe(
      '0',
    )
    expect(count(`SELECT "isActive" FROM "User" WHERE id = :'userId'`, user.id)).toBe('t')
  })

  it('are refused with a wrong password', async () => {
    const { user } = await account()
    const { generateApiToken, deleteUserAccount } = attempts(user, organizationOf(user.id))

    expect(message(await generateApiToken({ currentPassword: 'NotThePassword123!' }))).toMatch(
      /password is incorrect/i,
    )
    expect(message(await deleteUserAccount({ currentPassword: 'NotThePassword123!' }))).toMatch(
      /password is incorrect/i,
    )

    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('0')
    expect(count(`SELECT "isActive" FROM "User" WHERE id = :'userId'`, user.id)).toBe('t')
  })

  it('are not confirmed by an emailed code when the account has a password', async () => {
    const { user } = await account()
    const { generateApiToken } = attempts(user, organizationOf(user.id))

    expect(refusal(await generateApiToken({ emailCode: '482913' }))).toBe(
      'REAUTHENTICATION_REQUIRED',
    )
  })

  it('go through with the current password: a token is issued, rotated, and the account deleted', async () => {
    const { user, password } = await account()
    const confirmation = { currentPassword: password }

    const generated = await TestHelpers.authenticatedGraphql<{
      generateApiToken: { token: string; apiToken: { id: string } }
    }>(GENERATE_TOKEN, user, { input: { name: 'confirmed' }, confirmation })
    expect(generated.data.errors).toBeUndefined()
    expect(generated.data.data.generateApiToken.token).toBeTruthy()

    const rotated = await TestHelpers.authenticatedGraphql<{ rotateApiToken: { token: string } }>(
      ROTATE_TOKEN,
      user,
      { input: { tokenId: generated.data.data.generateApiToken.apiToken.id }, confirmation },
    )
    expect(rotated.data.errors).toBeUndefined()
    expect(rotated.data.data.rotateApiToken.token).toBeTruthy()

    // Confirmed, so each of these reaches its own checks and answers with its own error.
    const mutations = attempts(user, organizationOf(user.id))
    expect(refusal(await mutations.unlinkOAuthAccount(confirmation))).not.toBe(
      'REAUTHENTICATION_REQUIRED',
    )
    expect(refusal(await mutations.linkOAuthAccount(confirmation))).not.toBe(
      'REAUTHENTICATION_REQUIRED',
    )

    const deleted = await mutations.deleteUserAccount(confirmation)
    expect(refusal(deleted)).not.toBe('REAUTHENTICATION_REQUIRED')
  })

  it('stop checking passwords after the attempts allowed, the right one included', async () => {
    const { user, password } = await account()
    const { generateApiToken } = attempts(user, organizationOf(user.id))

    const answers: string[] = []
    for (let index = 0; index < 10; index++) {
      answers.push(message(await generateApiToken({ currentPassword: `Guess${index}Guess123!` })))
    }
    expect(answers.every(answer => /password is incorrect/i.test(answer))).toBe(true)

    // The eleventh attempt in the window is not checked at all.
    expect(message(await generateApiToken({ currentPassword: password }))).toMatch(/too many/i)
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('0')
  })

  it('are confirmed, for an account with no password, by the code mailed to it, once', async () => {
    const { user } = await account()
    sql(`UPDATE "User" SET password = NULL WHERE id = :'userId'`, { userId: user.id })
    const { generateApiToken } = attempts(user, organizationOf(user.id))

    expect(refusal(await generateApiToken())).toBe('REAUTHENTICATION_REQUIRED')
    expect(refusal(await generateApiToken({ currentPassword: 'AnyPassword123!' }))).toBe(
      'REAUTHENTICATION_REQUIRED',
    )

    // The mail is mocked, so the spec plants a code it knows in place of the one sent.
    sql(
      `UPDATE "User" SET "emailVerificationCodeHash" = :'hash',
         "emailVerificationCodeExpires" = now() + interval '10 minutes',
         "emailVerificationCodeAttempts" = 0 WHERE id = :'userId'`,
      {
        userId: user.id,
        hash: accountConfirmationCodeHash(user.id, user.email.toLowerCase(), '482913'),
      },
    )
    const confirmed = await generateApiToken({ emailCode: '482913' })
    expect(confirmed.data.errors).toBeUndefined()
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('1')

    // Single use.
    expect(refusal(await generateApiToken({ emailCode: '482913' }))).not.toBe('no error')
    expect(count(`SELECT count(*) FROM "ApiToken" WHERE "userId" = :'userId'`, user.id)).toBe('1')
  })

  it('leave a confirmation code alone when the public verification form is given wrong codes', async () => {
    const { user } = await account()
    sql(`UPDATE "User" SET password = NULL WHERE id = :'userId'`, { userId: user.id })
    const stored = accountConfirmationCodeHash(user.id, user.email.toLowerCase(), '482913')
    sql(
      `UPDATE "User" SET "emailVerificationCodeHash" = :'hash',
         "emailVerificationCodeExpires" = now() + interval '10 minutes',
         "emailVerificationCodeAttempts" = 0 WHERE id = :'userId'`,
      { userId: user.id, hash: stored },
    )

    // Anyone who knows the address can submit these, signed out.
    for (const code of ['000000', '111111', '222222', '333333', '444444', '482913']) {
      const guess = await TestHelpers.graphql(
        `mutation($input: VerifyEmailCodeInput!) { verifyEmailCode(input: $input) }`,
        { input: { email: user.email, code } },
      )
      expect(guess.data.errors?.[0]?.message).toBeDefined()
    }

    expect(
      count(
        `SELECT "emailVerificationCodeHash" || '|' || "emailVerificationCodeAttempts" FROM "User" WHERE id = :'userId'`,
        user.id,
      ),
    ).toBe(`${stored}|0`)
    const { generateApiToken } = attempts(user, organizationOf(user.id))
    expect((await generateApiToken({ emailCode: '482913' })).data.errors).toBeUndefined()
  })
})
