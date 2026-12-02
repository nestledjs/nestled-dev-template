import type { Request, Response } from 'express'
import {
  DEFAULT_MCP_OAUTH_RATE_LIMITS,
  type McpOAuthRateLimits,
  type McpRateLimitRule,
  type McpSessionClaims,
} from './mcp-options'
import { McpRateLimiter } from './mcp-rate-limit'

/** A limit in {@link McpOAuthRateLimits}, by name. */
export type McpOAuthRateLimitName = keyof typeof DEFAULT_MCP_OAUTH_RATE_LIMITS

/** A `client_id` longer than this is not counted per client (it cannot be a real one). */
const MAX_CLIENT_KEY_LENGTH = 2048

function checkedRule(name: string, rule: McpRateLimitRule): McpRateLimitRule {
  const { limit, windowSeconds } = rule ?? ({} as McpRateLimitRule)
  if (
    !Number.isInteger(limit) ||
    limit <= 0 ||
    typeof windowSeconds !== 'number' ||
    !Number.isFinite(windowSeconds) ||
    windowSeconds <= 0
  ) {
    throw new Error(
      `@nestledjs/mcp: oauthRateLimits.${name} must be false or { limit: a positive integer, ` +
        `windowSeconds: a positive number }; got ${JSON.stringify(rule)}`,
    )
  }
  return { limit, windowSeconds }
}

/** The client's address as Express sees it (`req.ip`, which honours the app's `trust proxy`). */
export function mcpClientIp(req: Request | undefined): string {
  return req?.ip || req?.socket?.remoteAddress || 'unknown'
}

/** The default consent-decision bucket: the signed-in user, else the client IP. */
export function defaultConsentDecisionKey(req: Request, session: McpSessionClaims | null): string {
  return session?.userId ? `user:${session.userId}` : `ip:${mcpClientIp(req)}`
}

/**
 * The built-in authorization server's per-instance rate limits (`oauthRateLimits`): one
 * fixed-window counter per limit and key, in this process.
 */
export class McpOAuthRateLimiter {
  private readonly limiters = new Map<McpOAuthRateLimitName, McpRateLimiter>()
  private readonly customConsentDecisionKey: McpOAuthRateLimits['consentDecisionKey']

  constructor(config: McpOAuthRateLimits | false | undefined, now: () => number = Date.now) {
    this.customConsentDecisionKey = config ? config.consentDecisionKey : undefined
    if (config === false) return
    for (const name of Object.keys(DEFAULT_MCP_OAUTH_RATE_LIMITS) as McpOAuthRateLimitName[]) {
      const configured = config?.[name]
      if (configured === false) continue
      const rule = checkedRule(name, configured ?? DEFAULT_MCP_OAUTH_RATE_LIMITS[name])
      this.limiters.set(name, new McpRateLimiter(rule.limit, now, rule.windowSeconds * 1000))
    }
  }

  /**
   * Count a request against the named limit for `key`. Returns 0 when it is allowed (or the limit
   * is off, or there is no key), else the seconds until the window ends (the `Retry-After`).
   */
  take(name: McpOAuthRateLimitName, key: string | null | undefined): number {
    if (!key) return 0
    return this.limiters.get(name)?.take(key) ?? 0
  }

  /**
   * Count a request against a per-client limit. The key is the `client_id` together with the
   * client's address: a `client_id` is chosen by whoever sends the request, so a bucket per
   * `client_id` alone would let a flood naming a popular client lock out every real user of it.
   */
  takeClient(name: McpOAuthRateLimitName, clientId: unknown, req: Request | undefined): number {
    if (typeof clientId !== 'string' || clientId.length > MAX_CLIENT_KEY_LENGTH) return 0
    return this.take(name, `${mcpClientIp(req)} ${clientId}`)
  }

  /**
   * The bucket a consent decision counts against: the app's `consentDecisionKey`, or the default
   * (the user, else the address) when there is none or it returns no key, so a key function can
   * never turn the limit off by returning nothing.
   */
  consentDecisionKey(req: Request, session: McpSessionClaims | null): string {
    const custom = this.customConsentDecisionKey?.(req, session)
    return typeof custom === 'string' && custom ? custom : defaultConsentDecisionKey(req, session)
  }

  /** Whether the named limit is on. */
  has(name: McpOAuthRateLimitName): boolean {
    return this.limiters.has(name)
  }
}

/**
 * Answers a rate-limited OAuth request: `429` with `Retry-After` and an OAuth error body, which
 * RFC 6749 clients parse on every endpoint (and which `/token` must send as JSON).
 */
export function sendOAuthRateLimited(res: Response, retryAfterSeconds: number): Response {
  res.setHeader('Retry-After', String(retryAfterSeconds))
  res.setHeader('Cache-Control', 'no-store')
  return res.status(429).json(oauthRateLimitedBody(retryAfterSeconds))
}

/** The OAuth error body for a rate-limited request. */
export function oauthRateLimitedBody(retryAfterSeconds: number): Record<string, string> {
  return {
    error: 'temporarily_unavailable',
    error_description: `Too many requests; retry after ${retryAfterSeconds} seconds`,
  }
}
