import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

/** The smallest confirm secret accepted, in bytes. */
export const MCP_ADMIN_CONFIRM_SECRET_MIN_BYTES = 32

const TOKEN_PREFIX = 'mcpc1'

/** What a bulk dry run commits the real call to. */
export interface McpAdminConfirmClaims {
  v: 1
  op: 'update_many' | 'delete_many'
  model: string
  /** sha256 of the canonical JSON of the call's `where`. */
  where: string
  /** sha256 of the canonical JSON of the call's `data` (of `null` for a delete). */
  data: string
  /** sha256 of the matched ids, as strings, sorted, as canonical JSON. */
  ids: string
  count: number
  userId: string
  tokenId: string
  /** Expiry, seconds since the epoch. */
  exp: number
}

/**
 * Orders strings by UTF-16 code unit, the same on every machine. Not localeCompare: a confirm
 * token's hashes must not depend on the server's locale.
 */
export function compareCodeUnits(a: string, b: string): number {
  if (a < b) return -1
  return a > b ? 1 : 0
}

function canonical(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (Array.isArray(value)) return value.map(canonical)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value).sort(compareCodeUnits)) {
      out[key] = canonical((value as Record<string, unknown>)[key])
    }
    return out
  }
  return value
}

/** JSON with object keys sorted at every level (BigInt as a string), so equal values hash equal. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(canonical(value === undefined ? null : value))
}

/** Hex sha256 of {@link canonicalJson}. */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

/** The hash of an id set, whatever order the rows came back in. */
export function idSetHash(ids: readonly unknown[]): string {
  return canonicalHash(ids.map(String).sort(compareCodeUnits))
}

/** The secret as a Buffer, refusing one shorter than 32 bytes. */
export function confirmSecretBytes(secret: string | Buffer): Buffer {
  const bytes = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.from(secret)
  if (bytes.length < MCP_ADMIN_CONFIRM_SECRET_MIN_BYTES) {
    throw new Error(
      `@nestledjs/mcp admin data: confirmSecret must be at least ${MCP_ADMIN_CONFIRM_SECRET_MIN_BYTES} bytes`,
    )
  }
  return bytes
}

function sign(secret: Buffer, body: string): string {
  return createHmac('sha256', secret).update(`${TOKEN_PREFIX}.${body}`).digest('base64url')
}

/** A stateless confirm token: the claims, HMAC-SHA256 signed. */
export function signConfirm(secret: Buffer, claims: McpAdminConfirmClaims): string {
  const body = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
  return `${TOKEN_PREFIX}.${body}.${sign(secret, body)}`
}

/** Why a confirm token was refused. */
export type McpAdminConfirmFailure = 'malformed' | 'signature' | 'expired' | 'mismatch'

/**
 * The token's claims when its signature verifies, it has not expired, and every claim in
 * `expected` matches; otherwise the reason it does not. `ids` and `count` are returned for the
 * caller to compare with the rows it reads again.
 */
export function verifyConfirm(
  secret: Buffer,
  token: unknown,
  expected: Omit<McpAdminConfirmClaims, 'v' | 'exp' | 'ids' | 'count'>,
  nowSeconds: number,
): { claims: McpAdminConfirmClaims } | { failure: McpAdminConfirmFailure } {
  if (typeof token !== 'string' || token.length > 4096) return { failure: 'malformed' }
  const parts = token.split('.')
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return { failure: 'malformed' }
  const [, body, signature] = parts
  const want = Buffer.from(sign(secret, body), 'utf8')
  const got = Buffer.from(signature, 'utf8')
  if (want.length !== got.length || !timingSafeEqual(want, got)) return { failure: 'signature' }
  let claims: McpAdminConfirmClaims
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as McpAdminConfirmClaims
  } catch {
    return { failure: 'malformed' }
  }
  if (claims?.v !== 1 || typeof claims.exp !== 'number') return { failure: 'malformed' }
  if (claims.exp <= nowSeconds) return { failure: 'expired' }
  const keys = ['op', 'model', 'where', 'data', 'userId', 'tokenId'] as const
  if (keys.some(key => claims[key] !== expected[key])) return { failure: 'mismatch' }
  return { claims }
}
