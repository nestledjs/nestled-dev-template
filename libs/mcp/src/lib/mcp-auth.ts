import type { Request } from 'express'

/**
 * The caller one MCP request is served for, as the tools see it.
 *
 * These are the fields the package itself relies on. An app that needs more (permissions, a token
 * id, a locale) extends this type and returns the extended value from `resolveCaller`; the same
 * value reaches every tool registrar.
 */
export interface McpAuthContext {
  userId: string
  /** The organization the credential is scoped to, or null for a user-wide credential. */
  organizationId: string | null
  /**
   * The platform superadmin flag. An app that adds its own admin flag makes it true for every
   * superadmin too, so a tool checking either never refuses one.
   */
  isSuperAdmin: boolean
  /**
   * The id of the API token the request authenticated with, when it did. Added in 0.4.0; the admin
   * data tools register only when it is set (they audit by it).
   */
  tokenId?: string
  /**
   * The scopes the credential carries (`admin:data`, `admin:data:write`), when it carries any.
   * Added in 0.4.0. OAuth-issued tokens carry none: the package never grants an `admin:` scope.
   */
  scopes?: string[]
}

/**
 * An Express request after the app's bearer-token middleware ran. The middleware sets `user` for a
 * credential that authenticated someone, and `apiTokenOrganizationId` for an organization-scoped
 * one, and (0.4.0) `apiTokenId` and `apiTokenScopes` for an API token. The default
 * {@link resolveMcpCaller} reads exactly these.
 */
export type McpAuthenticatedRequest = Request & {
  user?: {
    id: string
    isSuperAdmin?: boolean
  }
  apiTokenOrganizationId?: string | null
  /** The API token's id, set by the app's middleware. Added in 0.4.0. */
  apiTokenId?: string
  /** The API token's scopes, set by the app's middleware. Added in 0.4.0. */
  apiTokenScopes?: string[]
}

/**
 * The default caller resolution: the user the app's middleware put on the request, scoped to the
 * organization its token names. Null (no caller) answers the request with a `401` challenge.
 */
export function resolveMcpCaller(req: Request): McpAuthContext | null {
  const mcpReq = req as McpAuthenticatedRequest
  const user = mcpReq.user
  if (!user) return null
  const auth: McpAuthContext = {
    userId: user.id,
    organizationId: mcpReq.apiTokenOrganizationId ?? null,
    isSuperAdmin: Boolean(user.isSuperAdmin),
  }
  if (typeof mcpReq.apiTokenId === 'string' && mcpReq.apiTokenId) auth.tokenId = mcpReq.apiTokenId
  if (Array.isArray(mcpReq.apiTokenScopes)) {
    auth.scopes = mcpReq.apiTokenScopes.filter(scope => typeof scope === 'string')
  }
  return auth
}

/**
 * A request whose credential is valid but whose owner may not use the endpoint (no tools, a
 * suspended plan, a role without MCP access). `resolveCaller` (or an external authorization
 * server's `verifyAccessToken`) returns it to answer `403` with
 * `WWW-Authenticate: Bearer error="insufficient_scope"`, so the client does not discard a good
 * token as it would on a `401`. `reason` is the response's message.
 */
export interface McpCallerDenial {
  denied: 'forbidden'
  reason?: string
  /** A machine-readable reason, sent as the `403` body's `code` when given. Added in 0.3.0. */
  code?: string
}

/** What `resolveCaller` answers: the caller, a denial (`403`), or null for nobody (`401`). */
export type McpCallerResolution<TAuth extends McpAuthContext = McpAuthContext> =
  TAuth | McpCallerDenial | null

/** Whether `resolveCaller` denied the request rather than naming a caller or nobody. */
export function isMcpCallerDenial(value: unknown): value is McpCallerDenial {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { denied?: unknown }).denied === 'forbidden'
  )
}
