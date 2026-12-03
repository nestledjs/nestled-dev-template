import { SPEC_MODELS } from '../../testing/admin-data-fixtures'
import { buildAdminDataCatalog } from './admin-data.catalog'
import {
  coerceId,
  sanitizeOrderBy,
  sanitizeSelect,
  sanitizeWriteData,
  serializeRow,
} from './admin-data.input'
import type { McpDataModel } from './admin-data.types'

const catalog = buildAdminDataCatalog(SPEC_MODELS)
const user = catalog.models.get('User')!
const wide = catalog.models.get('Wide')!

describe('sanitizeSelect', () => {
  it('defaults to every readable field, never a redacted one', () => {
    const fields = sanitizeSelect(user, undefined)
    expect(fields).toEqual(user.readableFields)
    expect(fields).not.toContain('password')
    expect(fields).not.toContain('posts')
  })

  it('requires select on a wide model', () => {
    expect(() => sanitizeSelect(wide, undefined)).toThrow(/pass select/)
    expect(sanitizeSelect(wide, ['f1'])).toEqual(['id', 'f1'])
  })

  it.each([
    [['password'], /redacted/],
    [['posts'], /relation/],
    [['nope'], /no field/],
    [['__proto__'], /field names/],
    [[], /field names/],
    ['email', /field names/],
    [Array.from({ length: 101 }, (_, i) => `f${i}`), /at most 100/],
  ])('refuses %p', (select, message) => {
    expect(() => sanitizeSelect(user, select)).toThrow(message)
  })
})

describe('sanitizeOrderBy', () => {
  it('keeps up to three sortable fields and adds the id as a tie-breaker', () => {
    expect(sanitizeOrderBy(user, [{ email: 'desc' }])).toEqual([{ email: 'desc' }, { id: 'asc' }])
    expect(sanitizeOrderBy(user, [{ id: 'desc' }])).toEqual([{ id: 'desc' }])
    expect(sanitizeOrderBy(user, undefined)).toEqual([{ id: 'asc' }])
  })

  it.each([
    [[{ password: 'asc' }], /cannot be sorted/],
    [[{ meta: 'asc' }], /cannot be sorted/],
    [[{ posts: 'asc' }], /cannot be sorted/],
    [[{ email: 'up' }], /asc or desc/],
    [[{ email: 'asc', age: 'asc' }], /each orderBy entry/],
    [[{ a: 'asc' }, { b: 'asc' }, { c: 'asc' }, { d: 'asc' }], /at most 3/],
    [{ email: 'asc' }, /must be an array/],
  ])('refuses %p', (orderBy, message) => {
    expect(() => sanitizeOrderBy(user, orderBy)).toThrow(message)
  })
})

describe('coerceId', () => {
  const intModel = (type: string): McpDataModel => ({
    name: 'Counter',
    modelPropertyName: 'counter',
    fields: [{ name: 'id', kind: 'scalar', type, isId: true }],
  })
  const typed = (type: string) => buildAdminDataCatalog([intModel(type)]).models.get('Counter')!

  it('takes a string id for a String model and refuses anything else', () => {
    expect(coerceId(user, 'abc')).toBe('abc')
    expect(() => coerceId(user, 1)).toThrow(/non-empty string/)
    expect(() => coerceId(user, '')).toThrow(/non-empty string/)
  })

  it('takes integers for Int and BigInt ids', () => {
    expect(coerceId(typed('Int'), '42')).toBe(42)
    expect(coerceId(typed('Int'), 7)).toBe(7)
    expect(() => coerceId(typed('Int'), 1.5)).toThrow(/integer/)
    expect(coerceId(typed('BigInt'), '9007199254740993')).toBe(BigInt('9007199254740993'))
    expect(() => coerceId(typed('BigInt'), 'x')).toThrow(/integer/)
    expect(() => coerceId(typed('Bytes'), 'x')).toThrow(/do not address/)
  })
})

describe('sanitizeWriteData', () => {
  it('converts each value to its field type', () => {
    const data = sanitizeWriteData(
      user,
      {
        email: 'a@example.com',
        firstName: null,
        age: 3,
        balance: '9007199254740993',
        score: '1.50',
        meta: { a: [1] },
        avatar: Buffer.from('hi').toString('base64'),
        tags: ['x'],
        role: 'ADMIN',
        createdAt: '2026-01-02T03:04:05.000Z',
        isActive: true,
      },
      'update',
    )
    expect(data).toEqual({
      email: 'a@example.com',
      firstName: null,
      age: 3,
      balance: BigInt('9007199254740993'),
      score: '1.50',
      meta: { a: [1] },
      avatar: Buffer.from('hi'),
      tags: ['x'],
      role: 'ADMIN',
      createdAt: new Date('2026-01-02T03:04:05.000Z'),
      isActive: true,
    })
  })

  it('writes the id on create only, and foreign keys', () => {
    expect(sanitizeWriteData(user, { id: 'u-1', email: 'x' }, 'create')).toEqual({
      id: 'u-1',
      email: 'x',
    })
    expect(() => sanitizeWriteData(user, { id: 'u-2' }, 'update')).toThrow(/id cannot be changed/)
    const post = catalog.models.get('Post')!
    expect(sanitizeWriteData(post, { authorId: 'u-1' }, 'update')).toEqual({ authorId: 'u-1' })
  })

  it.each([
    [{ password: 'x' }, /redacted/],
    [{ isSuperAdmin: true }, /cannot be written/],
    [{ updatedAt: '2026-01-01T00:00:00Z' }, /cannot be written/],
    [{ posts: { create: {} } }, /relation; set its foreign key/],
    [{ nope: 1 }, /no field/],
    [JSON.parse('{"__proto__": {"isSuperAdmin": true}}'), /no field/],
    [{}, /at least one field/],
    [{ email: 1 }, /must be a string/],
    [{ email: null }, /required/],
    [{ age: 1.5 }, /integer/],
    [{ age: { increment: 1 } }, /integer/],
    [{ isActive: 'yes' }, /true or false/],
    [{ createdAt: 'yesterday' }, /ISO 8601/],
    [{ balance: '1.5' }, /integer/],
    [{ score: 'abc' }, /decimal/],
    [{ meta: null }, /JSON null/],
    [{ avatar: '***' }, /base64/],
    [{ tags: 'x' }, /array/],
    [{ role: 1 }, /Role values/],
    [{ email: 'x'.repeat(70_000) }, /bytes/],
  ])('refuses %p', (data, message) => {
    expect(() => sanitizeWriteData(user, data, 'update')).toThrow(message)
  })

  it('refuses every write to a read-only model', () => {
    const token = catalog.models.get('ApiToken')!
    expect(() => sanitizeWriteData(token, { name: 'x' }, 'update')).toThrow(/read-only/)
  })
})

describe('serializeRow', () => {
  it('keeps only the given fields and makes BigInt, Decimal, Bytes and dates JSON-safe', () => {
    const decimal = { toString: () => '1.50' }
    const row = serializeRow(
      user,
      {
        id: 'u-1',
        balance: BigInt('12'),
        score: decimal,
        avatar: Buffer.from('hi'),
        createdAt: new Date('2026-01-02T00:00:00.000Z'),
        password: 'never',
        tags: ['a'],
        firstName: null,
      },
      ['id', 'balance', 'score', 'avatar', 'createdAt', 'tags', 'firstName'],
    )
    expect(row).toEqual({
      id: 'u-1',
      balance: '12',
      score: '1.50',
      avatar: 'aGk=',
      createdAt: '2026-01-02T00:00:00.000Z',
      tags: ['a'],
      firstName: null,
    })
  })
})
