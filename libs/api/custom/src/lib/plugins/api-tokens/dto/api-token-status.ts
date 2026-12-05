import { registerEnumType } from '@nestjs/graphql'

/**
 * Whether a token works right now, by the same rules {@link apiTokenStatus} applies when the token
 * is presented. A token can be unrevoked and still not work, so `revoked` alone must never be read
 * as "active".
 */
export enum ApiTokenStatus {
  /** Accepted when presented. */
  ACTIVE = 'ACTIVE',
  /** Revoked by its owner or an admin. */
  REVOKED = 'REVOKED',
  /** Past `expiresAt`. */
  EXPIRED = 'EXPIRED',
  /** Issued before the owner's credentials were last reset or revoked (an older auth generation). */
  SUPERSEDED = 'SUPERSEDED',
  /** Its owner's account is disabled. */
  OWNER_INACTIVE = 'OWNER_INACTIVE',
}

registerEnumType(ApiTokenStatus, { name: 'ApiTokenStatus' })

/** The token fields the status rules read. */
export interface ApiTokenStatusToken {
  revoked: boolean
  expiresAt: Date | null
  authGeneration: number
}

/** The owner fields the status rules read. */
export interface ApiTokenStatusOwner {
  authGeneration: number
  isActive: boolean
}

/**
 * The single source of truth for whether a token works. ApiTokensService.validateApiToken refuses
 * every token this does not call ACTIVE, and the token lists report the same value, so a list can
 * never call a refused token active.
 */
export function apiTokenStatus(
  token: ApiTokenStatusToken,
  owner: ApiTokenStatusOwner,
  now: Date = new Date(),
): ApiTokenStatus {
  if (token.revoked) return ApiTokenStatus.REVOKED
  if (token.authGeneration !== owner.authGeneration) return ApiTokenStatus.SUPERSEDED
  if (!owner.isActive) return ApiTokenStatus.OWNER_INACTIVE
  if (token.expiresAt && token.expiresAt < now) return ApiTokenStatus.EXPIRED
  return ApiTokenStatus.ACTIVE
}
