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
  isSuperAdmin: boolean
}

/**
 * An Express request after the app's bearer-token middleware ran. The middleware sets `user` for a
 * credential that authenticated someone, and `apiTokenOrganizationId` for an organization-scoped
 * one. The default {@link resolveMcpCaller} reads exactly these.
 */
export type McpAuthenticatedRequest = Request & {
  user?: {
    id: string
    isSuperAdmin?: boolean
  }
  apiTokenOrganizationId?: string | null
}

/**
 * The default caller resolution: the user the app's middleware put on the request, scoped to the
 * organization its token names. Null (no caller) answers the request with a `401` challenge.
 */
export function resolveMcpCaller(req: Request): McpAuthContext | null {
  const mcpReq = req as McpAuthenticatedRequest
  const user = mcpReq.user
  if (!user) return null
  return {
    userId: user.id,
    organizationId: mcpReq.apiTokenOrganizationId ?? null,
    isSuperAdmin: Boolean(user.isSuperAdmin),
  }
}
