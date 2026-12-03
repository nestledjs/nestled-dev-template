import {
  canonicalHash,
  canonicalJson,
  compareCodeUnits,
  confirmSecretBytes,
  idSetHash,
  signConfirm,
  verifyConfirm,
  type McpAdminConfirmClaims,
} from './admin-data.confirm'
import {
  hasMcpScope,
  isReservedMcpScope,
  MCP_ADMIN_DATA_SCOPE,
  MCP_ADMIN_DATA_WRITE_SCOPE,
  stripReservedScopes,
} from './admin-data.scopes'

const SECRET = confirmSecretBytes('spec-confirm-secret-0123456789abcdef')
const NOW = 1_800_000_000

const claims = (overrides: Partial<McpAdminConfirmClaims> = {}): McpAdminConfirmClaims => ({
  v: 1,
  op: 'update_many',
  model: 'User',
  where: canonicalHash({ email: 'a' }),
  data: canonicalHash({ isActive: false }),
  ids: idSetHash(['u-2', 'u-1']),
  count: 2,
  userId: 'admin-1',
  tokenId: 'token-1',
  exp: NOW + 300,
  ...overrides,
})
const expected = ({ v, exp, ids, count, ...rest }: McpAdminConfirmClaims) => rest

describe('confirm tokens', () => {
  it('verifies a token it signed and returns its claims', () => {
    const token = signConfirm(SECRET, claims())
    expect(verifyConfirm(SECRET, token, expected(claims()), NOW)).toEqual({ claims: claims() })
  })

  it('refuses a tampered payload or signature, another secret, or garbage', () => {
    const token = signConfirm(SECRET, claims())
    const [prefix, body, signature] = token.split('.')
    const forged = Buffer.from(JSON.stringify(claims({ count: 1 }))).toString('base64url')
    const other = confirmSecretBytes('another-confirm-secret-0123456789abcdef')
    const check = (value: unknown) => verifyConfirm(SECRET, value, expected(claims()), NOW)

    expect(check(`${prefix}.${forged}.${signature}`)).toEqual({ failure: 'signature' })
    expect(check(`${prefix}.${body}.${signature.slice(0, -2)}AA`)).toEqual({ failure: 'signature' })
    expect(verifyConfirm(other, token, expected(claims()), NOW)).toEqual({ failure: 'signature' })
    expect(check('not-a-token')).toEqual({ failure: 'malformed' })
    expect(check(42)).toEqual({ failure: 'malformed' })
    expect(check(`x.${body}.${signature}`)).toEqual({ failure: 'malformed' })
  })

  it('refuses an expired token', () => {
    const token = signConfirm(SECRET, claims())
    expect(verifyConfirm(SECRET, token, expected(claims()), NOW + 300)).toEqual({
      failure: 'expired',
    })
  })

  it.each([
    ['operation', { op: 'delete_many' as const }],
    ['model', { model: 'Post' }],
    ['where', { where: canonicalHash({ email: 'b' }) }],
    ['data', { data: canonicalHash({ isActive: true }) }],
    ['user', { userId: 'admin-2' }],
    ['token', { tokenId: 'token-2' }],
  ])('is bound to the %s', (_label, change) => {
    const token = signConfirm(SECRET, claims())
    expect(verifyConfirm(SECRET, token, expected(claims(change)), NOW)).toEqual({
      failure: 'mismatch',
    })
  })

  it('hashes canonically: key order and id order do not matter, values do', () => {
    expect(canonicalJson({ b: 1, a: { d: BigInt('2'), c: [1, { f: 1, e: 2 }] } })).toBe(
      '{"a":{"c":[1,{"e":2,"f":1}],"d":"2"},"b":1}',
    )
    expect(canonicalHash({ a: 1, b: 2 })).toBe(canonicalHash({ b: 2, a: 1 }))
    expect(idSetHash(['b', 'a'])).toBe(idSetHash(['a', 'b']))
    expect(idSetHash(['a'])).not.toBe(idSetHash(['a', 'b']))
    expect(canonicalJson(undefined)).toBe('null')
  })

  it('sorts by code unit, not locale, so hashes match on every server', () => {
    expect(['b', 'a', 'B', 'é', 'Z'].sort(compareCodeUnits)).toEqual(['B', 'Z', 'a', 'b', 'é'])
    expect(compareCodeUnits('a', 'a')).toBe(0)
    expect(idSetHash(['é', 'e'])).toBe(idSetHash(['e', 'é']))
  })

  it('refuses a secret under 32 bytes', () => {
    expect(() => confirmSecretBytes('short')).toThrow(/at least 32 bytes/)
    expect(confirmSecretBytes(Buffer.alloc(32, 1))).toHaveLength(32)
  })
})

describe('admin scopes', () => {
  it('reserves every admin: scope, in any case', () => {
    expect(isReservedMcpScope(MCP_ADMIN_DATA_SCOPE)).toBe(true)
    expect(isReservedMcpScope(MCP_ADMIN_DATA_WRITE_SCOPE)).toBe(true)
    expect(isReservedMcpScope('ADMIN:anything')).toBe(true)
    expect(isReservedMcpScope('openid')).toBe(false)
  })

  it('strips reserved scopes, duplicates and whitespace, falling back to openid', () => {
    expect(stripReservedScopes('openid admin:data:write')).toBe('openid')
    expect(stripReservedScopes('  profile\topenid profile admin:data ')).toBe('profile openid')
    expect(stripReservedScopes('admin:data')).toBe('openid')
    expect(stripReservedScopes(undefined)).toBe('openid')
    expect(stripReservedScopes(null, '')).toBe('')
  })

  it('matches scopes exactly', () => {
    expect(hasMcpScope(['admin:data'], 'admin:data')).toBe(true)
    expect(hasMcpScope(['admin:data:write'], 'admin:data')).toBe(false)
    expect(hasMcpScope(undefined, 'admin:data')).toBe(false)
  })
})
