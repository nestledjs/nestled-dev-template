import { describe, expect, it } from 'vitest'
import {
  getCreateBlockingFields,
  getMissingArgumentName,
  getRelationSearchFields,
} from './model-fields'
import { isAbortError } from './abort'

const scalar = (name: string, type = 'String', extra: Record<string, unknown> = {}) => ({
  name,
  type,
  kind: 'scalar',
  ...extra,
})

describe('getRelationSearchFields', () => {
  it('keeps preferred fields the model has as strings', () => {
    const model = {
      name: 'Organization',
      fields: [scalar('id', 'String', { isId: true }), scalar('name')],
    }
    expect(getRelationSearchFields(model, ['name', 'title'])).toEqual(['name'])
  })

  it('falls back to the model’s own string fields, not its foreign keys or booleans', () => {
    const model = {
      name: 'Membership',
      fields: [
        scalar('id', 'String', { isId: true }),
        scalar('active', 'Boolean'),
        scalar('userId'),
        {
          name: 'user',
          type: 'User',
          kind: 'object',
          relationName: 'r',
          relationFromFields: ['userId'],
        },
        scalar('email'),
      ],
    }
    expect(getRelationSearchFields(model, ['name', 'title'])).toEqual(['email'])
  })

  it('uses foreign keys when they are the only strings, then a String id, then nothing', () => {
    const fkOnly = {
      name: 'Link',
      fields: [
        scalar('id', 'String', { isId: true }),
        scalar('userId'),
        {
          name: 'user',
          type: 'User',
          kind: 'object',
          relationName: 'r',
          relationFromFields: ['userId'],
        },
      ],
    }
    expect(getRelationSearchFields(fkOnly)).toEqual(['userId'])
    expect(
      getRelationSearchFields({ name: 'Flag', fields: [scalar('id', 'String', { isId: true })] }),
    ).toEqual(['id'])
    expect(
      getRelationSearchFields({ name: 'Counter', fields: [scalar('id', 'Int', { isId: true })] }),
    ).toEqual([])
  })

  it('never searches a list field', () => {
    const model = {
      name: 'Tagged',
      fields: [scalar('id', 'Int', { isId: true }), scalar('tags', 'String', { isList: true })],
    }
    expect(getRelationSearchFields(model)).toEqual([])
  })
})

describe('getCreateBlockingFields', () => {
  const inviteFields = [
    scalar('id', 'String', { isId: true, isOptional: false, hasDefaultValue: true }),
    scalar('email', 'String', { isOptional: false, hasDefaultValue: false }),
    scalar('organizationId', 'String', {
      isOptional: false,
      hasDefaultValue: false,
      isReadOnly: true,
    }),
    {
      name: 'organization',
      type: 'Organization',
      kind: 'object',
      isOptional: false,
      hasDefaultValue: false,
      relationName: 'r',
      relationFromFields: ['organizationId'],
    },
    scalar('updatedAt', 'DateTime', {
      isOptional: false,
      hasDefaultValue: false,
      isUpdatedAt: true,
    }),
  ]

  it('names a required, default-less field the generated create input leaves out', () => {
    const model = {
      name: 'Invite',
      fields: [
        ...inviteFields,
        // `/// @crudReadOnly token String`: absent from the create input, required by Prisma.
        scalar('token', 'String', {
          isOptional: false,
          hasDefaultValue: false,
          isReadOnly: true,
          isCrudReadOnly: true,
        }),
      ],
    }
    expect(getCreateBlockingFields(model)).toEqual(['token'])
  })

  it('does not count a foreign key Prisma marks read-only (the relation picker fills it)', () => {
    expect(getCreateBlockingFields({ name: 'Invite', fields: inviteFields })).toEqual([])
  })

  it('names a foreign key whose relation is @crudReadOnly', () => {
    const fields = inviteFields.map(field =>
      field.name === 'organizationId' ? { ...field, isCrudReadOnly: true } : field,
    )
    expect(getCreateBlockingFields({ name: 'Invite', fields })).toEqual(['organizationId'])
  })

  it('ignores read-only fields that are optional, defaulted, or carry no default flag', () => {
    const model = {
      name: 'Invite',
      fields: [
        scalar('a', 'String', { isOptional: true, hasDefaultValue: false, isCrudReadOnly: true }),
        scalar('b', 'String', { isOptional: false, hasDefaultValue: true, isCrudReadOnly: true }),
        scalar('c', 'String', { isOptional: false, isCrudReadOnly: true }),
      ],
    }
    expect(getCreateBlockingFields(model)).toEqual([])
  })
})

describe('getMissingArgumentName', () => {
  it('reads the argument from Prisma’s missing-argument error', () => {
    expect(
      getMissingArgumentName(
        'Invalid `prisma.invite.create()` invocation: Argument `token` is missing.',
      ),
    ).toBe('token')
    expect(getMissingArgumentName('Unique constraint failed')).toBeNull()
  })
})

describe('isAbortError', () => {
  it('recognises a DOMException or Error named AbortError, and nothing else', () => {
    expect(isAbortError(new DOMException('The operation was aborted.', 'AbortError'))).toBe(true)
    expect(
      isAbortError(Object.assign(new Error('The operation was aborted.'), { name: 'AbortError' })),
    ).toBe(true)
    expect(isAbortError(new Error('The operation was aborted.'))).toBe(false)
    expect(isAbortError(null)).toBe(false)
  })
})
