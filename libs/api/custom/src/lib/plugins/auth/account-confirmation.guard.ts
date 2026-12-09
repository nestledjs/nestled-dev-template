import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common'
import { ModuleRef } from '@nestjs/core'
import { GqlExecutionContext } from '@nestjs/graphql'
import { AuthService } from './auth.service'

/** The GraphQL argument a mutation under AccountConfirmationGuard declares. */
export const ACCOUNT_CONFIRMATION_ARG = 'confirmation'

const MAX_CODE_LENGTH = 16

/** Guards run before the validation pipe, so the argument is read as untrusted input. */
function boundedString(value: unknown, maxLength: number): string | undefined {
  return typeof value === 'string' && value.length <= maxLength ? value : undefined
}

/**
 * No length limit on the password: sign-in sets none, and password change and reset can store one
 * longer than registration allows, so a limit here would lock those accounts out of confirming.
 */
function passwordString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined
}

/**
 * Makes a mutation ask "is this really the account's owner?" before it runs: the current password,
 * or for an account with no password the code mailed to its current address (see
 * AuthService.confirmAccountAction). For the mutations that would let a borrowed or stolen session
 * keep the account or hand it on: adding or removing a way to sign in, issuing an API token,
 * deleting the account, transferring an organization.
 *
 * Put it AFTER the guard that authenticates the request, and declare the argument:
 *
 *   @UseGuards(GqlAuthGuard, AccountConfirmationGuard)
 *   ...(@Args('confirmation', { nullable: true }) _confirmation?: AccountConfirmationInput)
 *
 * AuthService is looked up at request time, so a module can use the guard without importing
 * AuthModule (which itself imports some of them).
 */
@Injectable()
export class AccountConfirmationGuard implements CanActivate {
  constructor(private readonly moduleRef: ModuleRef) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const gql = GqlExecutionContext.create(context)
    const userId = (gql.getContext<{ req?: { user?: { id?: string } } }>().req?.user ?? {}).id
    if (!userId) {
      throw new UnauthorizedException()
    }
    const given = gql.getArgs<Record<string, unknown>>()[ACCOUNT_CONFIRMATION_ARG]
    const fields = given && typeof given === 'object' ? (given as Record<string, unknown>) : {}
    await this.moduleRef.get(AuthService, { strict: false }).confirmAccountAction(userId, {
      currentPassword: passwordString(fields['currentPassword']),
      emailCode: boundedString(fields['emailCode'], MAX_CODE_LENGTH),
    })
    return true
  }
}
