import { SPEC_MODELS } from '../../testing/admin-data-fixtures'
import { buildAdminDataCatalog } from './admin-data.catalog'
import { McpAdminDataInputError, sanitizeWhere } from './admin-data.where'

const catalog = buildAdminDataCatalog(SPEC_MODELS)
const user = catalog.models.get('User')!
const post = catalog.models.get('Post')!
const where = (value: unknown, model = user) => sanitizeWhere(catalog, model, value)

describe('sanitizeWhere', () => {
  it.each([
    ['a literal', { email: 'a@example.com' }],
    ['null', { firstName: null }],
    ['operators', { age: { gte: 18, lt: 65 }, email: { contains: 'x', mode: 'insensitive' } }],
    ['in and notIn', { email: { in: ['a', 'b'] }, firstName: { notIn: ['c'] } }],
    ['not, literal and nested', { firstName: { not: null }, age: { not: { gt: 3 } } }],
    ['list operators', { tags: { has: 'x', hasSome: ['a'], hasEvery: ['b'], isEmpty: false } }],
    ['list equality', { tags: { equals: ['a', 'b'] } }],
    ['an enum', { role: 'ADMIN' }],
    [
      'AND/OR/NOT',
      { AND: [{ email: 'a' }], OR: [{ age: 1 }, { age: 2 }], NOT: { isActive: false } },
    ],
    ['a list relation', { posts: { some: { title: { startsWith: 'x' } }, none: {} } }],
    ['a to-one relation, direct', { author: { email: 'a' } }],
    ['a to-one relation, is/isNot', { author: { is: { email: 'a' }, isNot: null } }],
    ['a to-one relation, null', { author: null }],
    ['an empty top level', {}],
  ])('accepts %s, as a new object', (_label, input) => {
    const model = 'author' in (input as object) ? post : user
    const out = where(input, model)
    expect(out).toEqual(input)
    expect(out).not.toBe(input)
  })

  it('accepts three relation hops and refuses a fourth', () => {
    const three = { posts: { some: { comments: { some: { post: { is: { title: 'x' } } } } } } }
    expect(where(three)).toEqual(three)
    const four = {
      posts: { some: { comments: { some: { post: { is: { author: { email: 'x' } } } } } } },
    }
    expect(() => where(four)).toThrow(/at most 3 relations/)
  })

  it.each([
    ['a redacted field', { password: 'x' }, /redacted/],
    [
      'a redacted field through a relation',
      { posts: { some: { author: { is: { password: { startsWith: 'a' } } } } } },
      /redacted/,
    ],
    [
      'a redacted field directly on a to-one',
      { posts: { some: { author: { twoFactorSecret: 'x' } } } },
      /redacted/,
    ],
    ['an unknown field', { nope: 1 }, /no field "nope"/],
    ['a relation into a hidden model', { sessions: { some: {} } }, /not allowed/],
    ['a Json field', { meta: { equals: 1 } }, /cannot be filtered/],
    ['a Bytes field', { avatar: 'x' }, /cannot be filtered/],
    ['_count', { _count: 1 }, /no field "_count"/],
    ['_relevance', { _relevance: { fields: ['email'], search: 'x' } }, /no field/],
    ['search', { email: { search: 'x' } }, /unknown filter operator/],
    ['__proto__', JSON.parse('{"__proto__": {"email": "x"}}'), /not allowed/],
    ['constructor', { constructor: 1 }, /not allowed/],
    ['prototype in an operator', { email: { prototype: 1 } }, /not allowed/],
    ['an object as a value', { email: { equals: { not: 'x' } } }, /must be a string/],
    [
      'a field reference',
      { email: { equals: { _ref: 'firstName', _container: 'User' } } },
      /must be a string/,
    ],
    ['an array literal on a scalar', { email: ['a'] }, /must be a string/],
    ['an empty operator object', { email: {} }, /must not be empty/],
    ['an empty AND', { AND: [] }, /must not be empty/],
    ['an empty OR item', { OR: [{}] }, /must not be empty/],
    ['an unknown mode', { email: { contains: 'a', mode: 'regex' } }, /insensitive/],
    ['contains on a number', { age: { contains: '1' } }, /text fields only/],
    ['has on a scalar', { email: { has: 'x' } }, /list fields only/],
    ['in on a list', { tags: { in: ['x'] } }, /list field/],
    ['lt on a boolean', { isActive: { lt: true } }, /does not apply/],
    ['a nested not in not', { age: { not: { not: { gt: 1 } } } }, /may not nest/],
    ['a wrong list relation key', { posts: { is: {} } }, /some, every or none/],
    ['a list without an operator', { tags: 'x' }, /takes an operator/],
    ['NaN', { age: Number.NaN }, /must be a string/],
    ['in with an object', { email: { in: [{}] } }, /strings, numbers or booleans/],
    ['in with null', { email: { in: [null] } }, /strings, numbers or booleans/],
    ['a non-object where', 'email = 1', /must be an object/],
  ])('refuses %s', (_label, input, message) => {
    expect(() => where(input)).toThrow(McpAdminDataInputError)
    expect(() => where(input)).toThrow(message)
  })

  it('refuses an in list over 500 values', () => {
    const values = Array.from({ length: 501 }, (_, i) => `v${i}`)
    expect(() => where({ email: { in: values } })).toThrow(/at most 500/)
  })

  it('refuses more than maxWhereNodes keys and values', () => {
    const many = { OR: Array.from({ length: 120 }, (_, i) => ({ age: i })) }
    expect(() => where(many)).toThrow(/too large/)
  })

  it('refuses a where over 16 KB', () => {
    expect(() => where({ email: 'x'.repeat(17_000) })).toThrow(/bytes/)
  })

  it('returns undefined for no where', () => {
    expect(where(undefined)).toBeUndefined()
  })
})
