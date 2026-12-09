import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import type { CookieOptions } from 'express'

/** The provider sign-ins the API starts and receives the callback for. */
export type OAuthRedirectProvider = 'google' | 'github'

/**
 * The cookie that binds a provider sign-in to the browser that started it. One per provider, so
 * two sign-ins in progress do not overwrite each other. Scoped to the callback routes.
 */
export function oauthStateCookieName(provider: OAuthRedirectProvider): string {
  return `nestled_oauth_state_${provider}`
}

/** A provider sign-in must come back within this long. */
export const OAUTH_STATE_TTL_MS = 10 * 60 * 1000

const STATE_PURPOSE = 'nestled-oauth-state'

function constantTimeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a)
  const right = Buffer.from(b)
  return left.length === right.length && timingSafeEqual(left, right)
}

function sign(secret: string, provider: OAuthRedirectProvider, state: string, expires: number) {
  return createHmac('sha256', secret)
    .update(`${STATE_PURPOSE}:${provider}:${state}:${expires}`)
    .digest('base64url')
}

/**
 * A fresh `state` for one provider sign-in: an unguessable value sent to the provider, and the
 * signed cookie value that lets the callback recognise the browser the sign-in started in.
 */
export function issueOAuthState(
  secret: string,
  provider: OAuthRedirectProvider,
  now: number = Date.now(),
): { state: string; cookieValue: string } {
  const state = randomBytes(32).toString('base64url')
  const expires = now + OAUTH_STATE_TTL_MS
  return { state, cookieValue: `${state}.${expires}.${sign(secret, provider, state, expires)}` }
}

/**
 * Whether the `state` a callback carries is the one this browser was given for `provider`: the
 * cookie is ours (its signature verifies), unexpired, and names exactly this state. Compared in
 * constant time. With no cookie, several cookies of the name (one may have been planted from a
 * sibling host), or no state, the answer is no.
 */
export function oauthStateMatches(
  secret: string,
  provider: OAuthRedirectProvider,
  state: string | null | undefined,
  cookieValues: readonly string[],
  now: number = Date.now(),
): boolean {
  if (typeof state !== 'string' || !state || cookieValues.length !== 1) return false
  const [cookieState, expiresText, signature, ...rest] = cookieValues[0].split('.')
  if (!cookieState || !expiresText || !signature || rest.length > 0) return false
  const expires = Number(expiresText)
  if (!Number.isSafeInteger(expires) || expires <= now) return false
  if (!constantTimeEqual(signature, sign(secret, provider, cookieState, expires))) return false
  return constantTimeEqual(cookieState, state)
}

/**
 * The OpenID Connect `nonce` for a Google sign-in, derived from the state: Google returns it
 * inside the signed ID token, so a code issued for another sign-in cannot be swapped in.
 */
export function oauthNonceFor(state: string): string {
  return createHash('sha256').update(`nestled-oauth-nonce:${state}`).digest('base64url')
}

/**
 * Options for the state cookie: never readable by scripts, sent on the provider's top-level
 * redirect back (`lax`), host-only, and limited to the provider routes. `secure` follows the
 * session cookie's setting.
 */
export function oauthStateCookieOptions(secure: boolean): CookieOptions {
  return { httpOnly: true, sameSite: 'lax', secure, path: '/api/auth' }
}
