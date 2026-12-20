/** What `Retry-After` says with a `503`: how long a client waits before it tries again. */
export const MCP_OUTAGE_RETRY_AFTER_SECONDS = 5

// Prisma: cannot reach the server, timed out reaching it, the operation timed out, the server closed
// the connection, no free connection in the pool, too many connections. Then Node's connection
// errors, those of its `fetch`, and PostgreSQL's connection failures and shutdown or start-up states.
const OUTAGE_CODES = new Set([
  ...['P1001', 'P1002', 'P1008', 'P1017', 'P2024', 'P2037'],
  ...['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN'],
  ...['EHOSTUNREACH', 'ENETUNREACH'],
  ...[
    'UND_ERR_CONNECT_TIMEOUT',
    'UND_ERR_HEADERS_TIMEOUT',
    'UND_ERR_BODY_TIMEOUT',
    'UND_ERR_SOCKET',
  ],
  ...['08000', '08001', '08003', '08004', '08006', '53300', '57P01', '57P02', '57P03'],
])

// How far a chain of wrapped errors is followed.
const MAX_CAUSES = 5

/**
 * Whether an error means that something the request needs is down for the moment, rather than that
 * the request or the code is wrong: a `503` HttpException, or a database or network connection
 * error, itself or wrapped (`cause`, `AggregateError.errors`). Recognized by shape, because the
 * package depends on no database client.
 */
export function isMcpOutage(error: unknown, depth = 0): boolean {
  if (typeof error !== 'object' || error === null || depth > MAX_CAUSES) return false
  const { code, errorCode, cause, errors, getStatus } = error as {
    code?: unknown
    /** Where PrismaClientInitializationError keeps its code. */
    errorCode?: unknown
    cause?: unknown
    errors?: unknown
    getStatus?: unknown
  }
  if (typeof getStatus === 'function' && getStatus.call(error) === 503) return true
  if ([code, errorCode].some(value => typeof value === 'string' && OUTAGE_CODES.has(value))) {
    return true
  }
  return [cause, ...(Array.isArray(errors) ? errors : [])].some(inner =>
    isMcpOutage(inner, depth + 1),
  )
}
