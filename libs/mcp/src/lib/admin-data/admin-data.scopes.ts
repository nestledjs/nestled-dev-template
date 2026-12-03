/**
 * Token scopes for the superadmin data tools. Neither is ever granted by the package's OAuth flow:
 * an `admin:` scope a client asks for at /authorize is dropped before it is stored, and dropped
 * again at /token. An app grants them only on a credential it mints deliberately (the template's
 * settings page, for a platform superadmin).
 */

/** Read access to the data tools: `data_models`, `data_list`, `data_get`, `data_count`. */
export const MCP_ADMIN_DATA_SCOPE = 'admin:data'

/** Write access to the data tools; meaningful only together with {@link MCP_ADMIN_DATA_SCOPE}. */
export const MCP_ADMIN_DATA_WRITE_SCOPE = 'admin:data:write'

/** The prefix of every scope the package reserves for credentials an app mints itself. */
export const MCP_RESERVED_SCOPE_PREFIX = 'admin:'

/** Whether `scope` is reserved: never granted through OAuth consent. Case-insensitive. */
export function isReservedMcpScope(scope: string): boolean {
  return scope.trim().toLowerCase().startsWith(MCP_RESERVED_SCOPE_PREFIX)
}

/**
 * A space-separated OAuth `scope` string without its reserved (`admin:`) scopes, duplicates or
 * extra whitespace. `fallback` (default `openid`) when nothing is left.
 */
export function stripReservedScopes(scope: string | null | undefined, fallback = 'openid'): string {
  const kept: string[] = []
  for (const part of (scope ?? '').split(/\s+/)) {
    if (part && !isReservedMcpScope(part) && !kept.includes(part)) kept.push(part)
  }
  return kept.length > 0 ? kept.join(' ') : fallback
}

/** Whether a credential's scopes include `scope` (exact match). */
export function hasMcpScope(scopes: readonly string[] | null | undefined, scope: string): boolean {
  return Array.isArray(scopes) && scopes.includes(scope)
}
