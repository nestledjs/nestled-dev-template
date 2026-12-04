import { SPEC_MODELS } from '../../testing/admin-data-fixtures'
import {
  buildAdminDataCatalog,
  deleteEffects,
  MCP_ADMIN_DATA_DEFAULT_LIMITS,
  resolveAdminDataLimits,
} from './admin-data.catalog'
import type { McpDataModel } from './admin-data.types'

const model = (name: string, fields: McpDataModel['fields'] = []): McpDataModel => ({
  name,
  modelPropertyName: name.charAt(0).toLowerCase() + name.slice(1),
  fields: [{ name: 'id', kind: 'scalar', type: 'String', isId: true }, ...fields],
})

describe('buildAdminDataCatalog', () => {
  const catalog = buildAdminDataCatalog(SPEC_MODELS)
  const user = catalog.models.get('User')!

  it('hides the default credential and platform-role models, whatever the policy', () => {
    const names = [
      'UserSession',
      'Session',
      'PasswordHistory',
      'McpOAuthClient',
      'McpOAuthCode',
      'McpOAuthPendingAuthorization',
      'PlatformRole',
      'PlatformRoleAssignment',
      'PlatformPermission',
    ]
    const built = buildAdminDataCatalog(
      names.map(name => model(name)),
      {
        // Nothing in the policy can lift a default: these only add.
        hiddenModels: [],
        readOnlyModels: [],
        unredactFields: names.map(name => `${name}.id`),
      },
    )
    expect([...built.models.keys()]).toEqual([])
    expect([...built.hidden].sort()).toEqual([...names].sort())
  })

  it('keeps the default read-only models read-only and adds the policy ones', () => {
    const names = [
      'ApiToken',
      'AuditLog',
      'OAuthAccount',
      'SecurityEvent',
      'LoginAttempt',
      'Email',
      'Invite',
      'Plan',
    ]
    const built = buildAdminDataCatalog(
      names.map(name => model(name)),
      {
        readOnlyModels: ['Plan'],
      },
    )
    for (const name of names) expect(built.models.get(name)?.access).toBe('read-only')
  })

  it('keeps Email and Invite read-only whatever the policy says', () => {
    // There is no policy key that makes a model writable; unredacting its fields does not either.
    const built = buildAdminDataCatalog([model('Email'), model('Invite')], {
      readOnlyModels: [],
      hiddenModels: [],
      unredactFields: ['Email.id', 'Invite.id'],
    } as never)
    expect(built.models.get('Email')?.access).toBe('read-only')
    expect(built.models.get('Invite')?.access).toBe('read-only')
    for (const name of ['Email', 'Invite']) {
      const fields = [...built.models.get(name)!.fields.values()]
      expect(fields.some(field => field.writableOnCreate || field.writableOnUpdate)).toBe(false)
    }
  })

  it('adds the policy hidden models, with a prefix wildcard', () => {
    const built = buildAdminDataCatalog([model('Billing'), model('BillingEvent'), model('Post')], {
      hiddenModels: ['Billing*'],
    })
    expect([...built.models.keys()]).toEqual(['Post'])
  })

  it('hides models it cannot address safely: no single id, or a client property that is not an identifier', () => {
    expect(catalog.models.has('NoId')).toBe(false)
    expect(catalog.models.has('Weird')).toBe(false)
    expect(catalog.hidden).toEqual(new Set(['UserSession', 'NoId', 'Weird']))
  })

  it('redacts scalar names matching the default pattern, and lists them', () => {
    expect(user.redactedFields).toEqual(['password', 'twoFactorSecret'])
    expect(user.fields.get('password')).toMatchObject({
      readable: false,
      filterable: false,
      writableOnCreate: false,
    })
    expect(user.readableFields).not.toContain('password')
    for (const name of [
      'apiKey',
      'api_key',
      'privateKey',
      'resetTOKEN',
      'salt',
      'otpCode',
      'recoveryCodes',
      'credentialId',
      'passwd',
      'refreshHash',
    ]) {
      const built = buildAdminDataCatalog([
        model('Thing', [{ name, kind: 'scalar', type: 'String' }]),
      ])
      expect(built.models.get('Thing')!.redactedFields).toEqual([name])
    }
  })

  it('lifts the pattern only for a field named exactly in unredactFields', () => {
    const built = buildAdminDataCatalog(SPEC_MODELS, {
      unredactFields: ['User.twoFactorSecret', '*.password'],
    })
    expect(built.models.get('User')!.redactedFields).toEqual(['password'])
  })

  it('redacts policy fields (exact or *.), and those win over unredactFields', () => {
    const built = buildAdminDataCatalog(SPEC_MODELS, {
      redactFields: ['User.firstName', '*.title', 'User.password'],
      unredactFields: ['User.password'],
    })
    expect(built.models.get('User')!.redactedFields).toEqual([
      'firstName',
      'password',
      'twoFactorSecret',
    ])
    expect(built.models.get('Post')!.redactedFields).toEqual(['title'])
  })

  it('a policy-redacted relation cannot be filtered through', () => {
    const built = buildAdminDataCatalog(SPEC_MODELS, { redactFields: ['User.posts'] })
    expect(built.models.get('User')!.fields.get('posts')!.filterable).toBe(false)
  })

  it('marks a model wide above wideModelFields readable fields', () => {
    expect(catalog.models.get('Wide')!.wide).toBe(true)
    expect(user.wide).toBe(false)
    expect(
      buildAdminDataCatalog(SPEC_MODELS, {}, { wideModelFields: 5 }).models.get('User')!.wide,
    ).toBe(true)
  })

  it('never writes the id on update, updatedAt, @crudReadOnly fields or relations', () => {
    const field = (name: string) => user.fields.get(name)!
    expect(field('id')).toMatchObject({ writableOnCreate: true, writableOnUpdate: false })
    expect(field('updatedAt')).toMatchObject({ writableOnCreate: false, writableOnUpdate: false })
    expect(field('isSuperAdmin')).toMatchObject({
      readable: true,
      writableOnCreate: false,
      writableOnUpdate: false,
    })
    expect(field('posts')).toMatchObject({
      readable: false,
      writableOnCreate: false,
      filterable: true,
    })
    expect(field('email')).toMatchObject({ writableOnCreate: true, writableOnUpdate: true })
  })

  it('writes a foreign key (Prisma marks it isReadOnly) only into a visible model; other isReadOnly fields never', () => {
    const post = catalog.models.get('Post')!
    expect(post.fields.get('authorId')).toMatchObject({
      foreignKeyOf: 'author',
      writableOnUpdate: true,
    })
    const built = buildAdminDataCatalog([
      model('Thing', [
        { name: 'sessionId', kind: 'scalar', type: 'String', isReadOnly: true },
        { name: 'session', kind: 'object', type: 'UserSession', relationFromFields: ['sessionId'] },
        { name: 'locked', kind: 'scalar', type: 'Boolean', isReadOnly: true },
      ]),
      model('UserSession'),
    ])
    const thing = built.models.get('Thing')!
    expect(thing.fields.get('sessionId')!.writableOnCreate).toBe(false)
    expect(thing.fields.get('session')!.filterable).toBe(false)
    expect(thing.fields.get('locked')!.writableOnCreate).toBe(false)
  })

  it('never writes a foreign key into a read-only model: a row cannot be moved to another tenant or owner', () => {
    const built = buildAdminDataCatalog(
      [
        model('Account', [
          { name: 'name', kind: 'scalar', type: 'String' },
          { name: 'organizationId', kind: 'scalar', type: 'String', isReadOnly: true },
          {
            name: 'organization',
            kind: 'object',
            type: 'Organization',
            relationFromFields: ['organizationId'],
          },
          {
            name: 'categoryId',
            kind: 'scalar',
            type: 'String',
            isReadOnly: true,
            isOptional: true,
          },
          {
            name: 'category',
            kind: 'object',
            type: 'Category',
            relationFromFields: ['categoryId'],
          },
        ]),
        model('Organization'),
        model('Category'),
      ],
      { readOnlyModels: ['Organization'] },
    )
    const account = built.models.get('Account')!
    expect(account.access).toBe('writable')
    expect(account.fields.get('organizationId')).toMatchObject({
      writableOnCreate: false,
      writableOnUpdate: false,
    })
    // Still readable and filterable: only the write is refused.
    expect(account.fields.get('organizationId')!.readable).toBe(true)
    expect(account.fields.get('organization')!.filterable).toBe(true)
    // A foreign key into a writable model, and the row's own scalars, stay writable.
    expect(account.fields.get('categoryId')!.writableOnUpdate).toBe(true)
    expect(account.fields.get('name')!.writableOnUpdate).toBe(true)
    // The default read-only models count too.
    const post = buildAdminDataCatalog([
      model('Note', [
        { name: 'auditLogId', kind: 'scalar', type: 'String', isReadOnly: true },
        { name: 'auditLog', kind: 'object', type: 'AuditLog', relationFromFields: ['auditLogId'] },
      ]),
      model('AuditLog'),
    ]).models.get('Note')!
    expect(post.fields.get('auditLogId')!.writableOnUpdate).toBe(false)
  })

  it('writes nothing on a read-only model', () => {
    const token = catalog.models.get('ApiToken')!
    expect([...token.fields.values()].some(f => f.writableOnCreate || f.writableOnUpdate)).toBe(
      false,
    )
  })

  it('does not filter on Json or Bytes fields, nor through a relation into a hidden model', () => {
    expect(user.fields.get('meta')).toMatchObject({ readable: true, filterable: false })
    expect(user.fields.get('avatar')).toMatchObject({ readable: true, filterable: false })
    expect(user.fields.get('sessions')!.filterable).toBe(false)
  })

  it('lists what a delete cascades to or clears', () => {
    expect(deleteEffects(catalog, 'User')).toEqual([
      { model: 'Post', field: 'author', foreignKey: 'authorId', effect: 'cascade' },
    ])
    expect(deleteEffects(catalog, 'Post')).toEqual([
      { model: 'Comment', field: 'post', foreignKey: 'postId', effect: 'set-null' },
    ])
  })

  it("applies Prisma's default when a relation has no onDelete: SetNull if optional, else none", () => {
    const rel = (name: string, isOptional: boolean) => ({
      name,
      kind: 'object',
      type: 'Country',
      isOptional,
      relationFromFields: [`${name}Id`],
      relationToFields: ['id'],
    })
    const fk = (name: string) => ({
      name: `${name}Id`,
      kind: 'scalar',
      type: 'String',
      isReadOnly: true,
    })
    const id = { name: 'id', kind: 'scalar', type: 'String', isId: true }
    const defaults = buildAdminDataCatalog([
      { name: 'Country', modelPropertyName: 'country', fields: [id] },
      {
        name: 'Address',
        modelPropertyName: 'address',
        fields: [id, fk('country'), rel('country', true), fk('billing'), rel('billing', false)],
      },
    ])
    expect(deleteEffects(defaults, 'Country')).toEqual([
      { model: 'Address', field: 'country', foreignKey: 'countryId', effect: 'set-null' },
    ])
  })
})

describe('resolveAdminDataLimits', () => {
  it('defaults, and lets the app lower each limit but never raise it (bulk to 10000)', () => {
    expect(resolveAdminDataLimits()).toEqual(MCP_ADMIN_DATA_DEFAULT_LIMITS)
    expect(
      resolveAdminDataLimits({
        maxTake: 500,
        wideModelFields: 10,
        bulkRowCeiling: 50_000,
        confirmTtlSeconds: 3600,
        maxRelationHops: 9,
        maxWhereNodes: 1000,
      }),
    ).toEqual({
      maxTake: 100,
      wideModelFields: 10,
      bulkRowCeiling: 10_000,
      confirmTtlSeconds: 300,
      maxRelationHops: 3,
      maxWhereNodes: 200,
    })
  })

  it('refuses a limit that is not a positive integer', () => {
    expect(() => resolveAdminDataLimits({ maxTake: 0 })).toThrow(/maxTake/)
    expect(() => resolveAdminDataLimits({ bulkRowCeiling: 1.5 })).toThrow(/bulkRowCeiling/)
  })
})
