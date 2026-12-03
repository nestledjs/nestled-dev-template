import type { Request } from 'express'
import {
  adminAuth,
  connectTools,
  createFakeClient,
  SPEC_MODELS,
} from '../../testing/admin-data-fixtures'
import { resolveMcpCaller } from '../mcp-auth'
import {
  MCP_ADMIN_DATA_SCOPE as READ,
  MCP_ADMIN_DATA_WRITE_SCOPE as WRITE,
} from './admin-data.scopes'
import {
  createMcpAdminDataTools,
  MCP_ADMIN_DATA_READ_TOOLS,
  MCP_ADMIN_DATA_WRITE_TOOLS,
  mcpAdminDataAccess,
} from './admin-data.tools'
import type { McpAdminAuditRecord, McpAdminDataOptions } from './admin-data.types'

/* eslint-disable @typescript-eslint/no-explicit-any -- the fake client */

const SECRET = 'spec-confirm-secret-0123456789abcdef'
const READ_TOOLS = [...MCP_ADMIN_DATA_READ_TOOLS]
const ALL_TOOLS = [...MCP_ADMIN_DATA_READ_TOOLS, ...MCP_ADMIN_DATA_WRITE_TOOLS]

function users(count: number) {
  return Array.from({ length: count }, (_, i) => ({
    id: `u-${String(i).padStart(4, '0')}`,
    email: `user${i}@example.com`,
    firstName: `User ${i}`,
    password: 'hash-never-returned',
    twoFactorSecret: 'never-returned',
    isSuperAdmin: false,
    isActive: true,
    age: i,
    balance: BigInt('9007199254740993'),
    tags: [],
    role: 'MEMBER',
  }))
}

function setup(overrides: Partial<McpAdminDataOptions> = {}, seed?: Record<string, any[]>) {
  const client = createFakeClient(
    seed ?? {
      user: users(3),
      post: [{ id: 'p-1', title: 'Hello', views: 1, authorId: 'u-0000' }],
    },
  )
  const audits: { tx: any; records: McpAdminAuditRecord[] }[] = []
  const logs: string[] = []
  const isPlatformSuperAdmin = jest.fn(async () => true)
  let now = new Date('2026-12-03T12:00:00.000Z')
  const options: McpAdminDataOptions = {
    models: SPEC_MODELS,
    client,
    isPlatformSuperAdmin,
    writeAudit: jest.fn(async (tx: any, records: McpAdminAuditRecord[]) => {
      audits.push({ tx, records })
    }),
    confirmSecret: SECRET,
    logger: { log: message => logs.push(message), warn: message => logs.push(`WARN ${message}`) },
    now: () => now,
    ...overrides,
  }
  const registrar = createMcpAdminDataTools(options)
  return {
    client,
    audits,
    logs,
    options,
    isPlatformSuperAdmin,
    registrar,
    advance: (seconds: number) => {
      now = new Date(now.getTime() + seconds * 1000)
    },
    connect: (auth = adminAuth([READ, WRITE])) => connectTools(registrar, auth),
  }
}

describe('createMcpAdminDataTools', () => {
  describe('registration', () => {
    it.each([
      ['a non-superadmin', adminAuth([READ, WRITE], { isSuperAdmin: false }), []],
      ['an organization-scoped token', adminAuth([READ, WRITE], { organizationId: 'org-1' }), []],
      [
        'a credential that is not an API token',
        adminAuth([READ, WRITE], { tokenId: undefined }),
        [],
      ],
      ['a token without admin scopes', adminAuth([]), []],
      ['a token with no scopes field (OAuth)', adminAuth([], { scopes: undefined }), []],
      ['write without read', adminAuth([WRITE]), []],
      ['admin:data', adminAuth([READ]), READ_TOOLS],
      ['admin:data and admin:data:write', adminAuth([READ, WRITE]), ALL_TOOLS],
    ])('%s gets %p', async (_label, auth, tools) => {
      const { connect } = setup()
      const session = await connect(auth)
      expect(await session.list()).toEqual(tools)
      expect(mcpAdminDataAccess(auth)).toBe(
        tools.length === 0 ? 'none' : tools.length === READ_TOOLS.length ? 'read' : 'write',
      )
    })

    it('offers only visible models, and only writable ones to the write tools', async () => {
      const tools = await (await setup().connect()).tools()
      const enumOf = (name: string) =>
        tools.find(tool => tool.name === name).inputSchema.properties.model.enum
      expect(enumOf('data_list')).toEqual(['ApiToken', 'Comment', 'Post', 'User', 'Wide'])
      expect(enumOf('data_update')).toEqual(['Comment', 'Post', 'User', 'Wide'])
      for (const tool of tools) expect(tool.inputSchema.additionalProperties).toBe(false)
    })

    it('refuses to start without a 32-byte secret, the callbacks or a client', () => {
      expect(() => setup({ confirmSecret: 'short' })).toThrow(/at least 32 bytes/)
      expect(() => setup({ writeAudit: undefined as any })).toThrow(/writeAudit is required/)
      expect(() => setup({ isPlatformSuperAdmin: undefined as any })).toThrow(
        /isPlatformSuperAdmin/,
      )
      expect(() => setup({ client: {} as any })).toThrow(/Prisma client/)
    })

    it('resolveMcpCaller copies the API token id and scopes the middleware set', () => {
      const req = {
        user: { id: 'admin-1', isSuperAdmin: true },
        apiTokenOrganizationId: null,
        apiTokenId: 'token-1',
        apiTokenScopes: [READ, 7],
      } as unknown as Request
      expect(resolveMcpCaller(req)).toEqual(adminAuth([READ]))
      const plain = { user: { id: 'user-1' } } as unknown as Request
      expect(resolveMcpCaller(plain)).toEqual({
        userId: 'user-1',
        organizationId: null,
        isSuperAdmin: false,
      })
    })
  })

  describe('per-call superadmin check', () => {
    it.each(ALL_TOOLS)(
      '%s refuses a user demoted after the token was issued, before any query',
      async tool => {
        const { connect, client, isPlatformSuperAdmin } = setup()
        const session = await connect()
        isPlatformSuperAdmin.mockResolvedValue(false)
        const args: Record<string, Record<string, unknown>> = {
          data_models: {},
          data_list: { model: 'User' },
          data_get: { model: 'User', id: 'u-0000' },
          data_count: { model: 'User' },
          data_create: { model: 'Post', data: { title: 'x' } },
          data_update: { model: 'User', id: 'u-0000', data: { firstName: 'x' } },
          data_delete: { model: 'User', id: 'u-0000' },
          data_update_many: {
            model: 'User',
            where: { isActive: true },
            data: { firstName: 'x' },
            dryRun: true,
          },
          data_delete_many: { model: 'User', where: { isActive: true }, dryRun: true },
        }
        const result = await session.call(tool, args[tool])
        expect(result.isError).toBe(true)
        expect(result.text).toMatch(/platform superadmin/)
        expect(client.calls).toEqual([])
        expect(client.$transaction).not.toHaveBeenCalled()
        expect(isPlatformSuperAdmin).toHaveBeenCalledWith('admin-1')
      },
    )

    it('treats a failing check as a refusal', async () => {
      const { connect, client, isPlatformSuperAdmin, logs } = setup()
      isPlatformSuperAdmin.mockRejectedValue(new Error('db down'))
      const result = await (await connect()).call('data_list', { model: 'User' })
      expect(result.isError).toBe(true)
      expect(client.calls).toEqual([])
      expect(logs.some(line => line.includes('superadmin check failed'))).toBe(true)
    })
  })

  describe('reads', () => {
    it('lists rows with an explicit select, never a redacted field, BigInt as a string', async () => {
      const { connect, client, logs } = setup()
      const result = await (await connect()).call('data_list', { model: 'User', take: 2 })
      expect(result.isError).toBe(false)
      const call = client.calls[0]
      expect(call.method).toBe('findMany')
      expect(Object.keys(call.args.select)).not.toContain('password')
      expect(call.args.select.email).toBe(true)
      expect(result.json.rows).toHaveLength(2)
      expect(result.json.rows[0]).toMatchObject({ id: 'u-0000', balance: '9007199254740993' })
      expect(result.text).not.toMatch(/hash-never-returned|never-returned/)
      expect(result.json.redactedFields).toEqual(['password', 'twoFactorSecret'])
      expect(result.json.nextCursor).toBe('u-0001')
      expect(logs).toEqual(['mcp-admin data_list model=User user=admin-1 token=token-1 rows=2'])

      const next = await (
        await connect()
      ).call('data_list', { model: 'User', take: 2, cursor: 'u-0001' })
      expect(next.json.rows.map((row: any) => row.id)).toEqual(['u-0002'])
      expect(next.json.nextCursor).toBeNull()
    })

    it('refuses take over 100, a redacted select, and select omitted on a wide model', async () => {
      const session = await setup().connect()
      expect((await session.call('data_list', { model: 'User', take: 101 })).isError).toBe(true)
      expect(
        (await session.call('data_list', { model: 'User', select: ['password'] })).text,
      ).toMatch(/redacted/)
      expect((await session.call('data_list', { model: 'Wide' })).text).toMatch(/pass select/)
      expect((await session.call('data_list', { model: 'UserSession' })).isError).toBe(true)
      expect((await session.call('data_list', { model: 'User', extra: 1 })).isError).toBe(true)
      expect(
        (
          await session.call('data_list', {
            model: 'User',
            where: { posts: { some: { author: { is: { password: 'x' } } } } },
          })
        ).text,
      ).toMatch(/redacted/)
    })

    it('gets one row and counts', async () => {
      const session = await setup().connect()
      const got = await session.call('data_get', { model: 'User', id: 'u-0001', select: ['email'] })
      expect(got.json.row).toEqual({ id: 'u-0001', email: 'user1@example.com' })
      expect((await session.call('data_get', { model: 'User', id: 'nope' })).text).toMatch(
        /No User with id nope/,
      )
      expect(
        (await session.call('data_count', { model: 'User', where: { email: 'user1@example.com' } }))
          .json,
      ).toEqual({ model: 'User', count: 1 })
    })

    it('describes models and one model', async () => {
      const session = await setup().connect()
      const all = await session.call('data_models', {})
      expect(all.json.models.map((m: any) => m.name)).toEqual([
        'ApiToken',
        'Comment',
        'Post',
        'User',
        'Wide',
      ])
      expect(all.json.hiddenModels).toEqual(['NoId', 'UserSession', 'Weird'])
      const one = await session.call('data_models', { model: 'User' })
      expect(one.json.fields.find((f: any) => f.name === 'password')).toMatchObject({
        redacted: true,
        readable: false,
      })
      expect(one.json.deleteEffects).toEqual([
        { model: 'Post', field: 'author', foreignKey: 'authorId', effect: 'cascade' },
      ])
    })
  })

  describe('single-row writes', () => {
    it('creates in a transaction with its audit record', async () => {
      const { connect, client, audits } = setup()
      const result = await (
        await connect()
      ).call('data_create', { model: 'Post', data: { title: 'New', views: 0, authorId: 'u-0001' } })
      expect(result.isError).toBe(false)
      const created = result.json.created
      expect(client.tables.post.get(created.id)).toMatchObject({ title: 'New' })
      expect(audits).toHaveLength(1)
      expect(audits[0].tx.isTransaction).toBe(true)
      // Serializable, so the row the audit's `before` was read from is the row that was written.
      expect(client.$transaction).toHaveBeenCalledWith(
        expect.any(Function),
        expect.objectContaining({ isolationLevel: 'Serializable' }),
      )
      expect(audits[0].records).toEqual([
        {
          operation: 'create',
          model: 'Post',
          recordId: created.id,
          userId: 'admin-1',
          tokenId: 'token-1',
          fields: ['title', 'views', 'authorId'],
        },
      ])
      expect(client.calls.find((c: any) => c.method === 'create').source).toBe('tx')
    })

    it('rolls the write back when the audit write fails', async () => {
      const { connect, client } = setup({
        writeAudit: jest.fn(async () => {
          throw new Error('audit table is gone')
        }),
      })
      const session = await connect()
      const create = await session.call('data_create', {
        model: 'Post',
        data: { title: 'New', views: 0, authorId: 'u-0001' },
      })
      const update = await session.call('data_update', {
        model: 'User',
        id: 'u-0001',
        data: { firstName: 'Changed' },
      })
      expect(create.isError).toBe(true)
      expect(create.text).toBe('data_create failed; the error was logged on the server')
      expect(update.isError).toBe(true)
      expect(client.tables.post.size).toBe(1)
      expect(client.tables.user.get('u-0001').firstName).toBe('User 1')
    })

    it('a dry-run create or update writes nothing', async () => {
      const { connect, client, audits } = setup()
      const session = await connect()
      const create = await session.call('data_create', {
        model: 'Post',
        data: { title: 'New', views: 0, authorId: 'u-0001' },
        dryRun: true,
      })
      expect(create.json).toEqual({
        dryRun: true,
        model: 'Post',
        data: { title: 'New', views: 0, authorId: 'u-0001' },
      })
      const update = await session.call('data_update', {
        model: 'User',
        id: 'u-0001',
        data: { firstName: 'Changed' },
        dryRun: true,
      })
      expect(update.json).toEqual({
        dryRun: true,
        model: 'User',
        before: { id: 'u-0001', firstName: 'User 1' },
        after: { id: 'u-0001', firstName: 'Changed' },
      })
      expect(client.$transaction).not.toHaveBeenCalled()
      expect(audits).toEqual([])
      expect(client.tables.user.get('u-0001').firstName).toBe('User 1')
    })

    it('updates with the before values in the audit record', async () => {
      const { connect, client, audits } = setup()
      const result = await (
        await connect()
      ).call('data_update', { model: 'User', id: 'u-0001', data: { firstName: 'Changed' } })
      expect(result.json).toEqual({
        model: 'User',
        before: { id: 'u-0001', firstName: 'User 1' },
        after: { id: 'u-0001', firstName: 'Changed' },
      })
      expect(client.tables.user.get('u-0001').firstName).toBe('Changed')
      expect(audits[0].records[0]).toMatchObject({
        operation: 'update',
        recordId: 'u-0001',
        fields: ['firstName'],
        before: { firstName: 'User 1' },
      })
    })

    it('refuses writes to protected fields and read-only models', async () => {
      const session = await setup().connect()
      expect(
        (
          await session.call('data_update', {
            model: 'User',
            id: 'u-0001',
            data: { isSuperAdmin: true },
          })
        ).text,
      ).toMatch(/cannot be written/)
      expect(
        (
          await session.call('data_update', {
            model: 'User',
            id: 'u-0001',
            data: { password: 'x' },
          })
        ).text,
      ).toMatch(/redacted/)
      expect(
        (await session.call('data_update', { model: 'ApiToken', id: 't-1', data: { name: 'x' } }))
          .isError,
      ).toBe(true)
      expect(
        (await session.call('data_update', { model: 'User', id: 'nope', data: { firstName: 'x' } }))
          .text,
      ).toMatch(/No User with id nope/)
    })

    it('refuses every write to Email: an added address would take over its account', async () => {
      const email = {
        name: 'Email',
        modelPropertyName: 'email',
        fields: [
          { name: 'id', kind: 'scalar', type: 'String', isId: true, hasDefaultValue: true },
          { name: 'email', kind: 'scalar', type: 'String', isUnique: true },
          { name: 'userId', kind: 'scalar', type: 'String', isOptional: true, isReadOnly: true },
          {
            name: 'user',
            kind: 'object',
            type: 'User',
            isOptional: true,
            relationFromFields: ['userId'],
            relationToFields: ['id'],
          },
        ],
      }
      const { connect, client, audits } = setup({ models: [...SPEC_MODELS, email] })
      const session = await connect()
      const calls: [string, Record<string, unknown>][] = [
        [
          'data_create',
          { model: 'Email', data: { email: 'attacker@example.com', userId: 'u-0000' } },
        ],
        ['data_update', { model: 'Email', id: 'e-1', data: { userId: 'u-0000' } }],
        ['data_delete', { model: 'Email', id: 'e-1' }],
        [
          'data_update_many',
          { model: 'Email', where: { userId: 'u-0001' }, data: { userId: 'u-0000' }, dryRun: true },
        ],
        ['data_delete_many', { model: 'Email', where: { userId: 'u-0001' }, dryRun: true }],
      ]
      for (const [tool, args] of calls) {
        const result = await session.call(tool, args)
        expect(result.isError).toBe(true)
        // Refused by the tool's own input schema: Email is not one of the writable models.
        expect(result.text).toMatch(/model must be equal to one of the allowed values/)
      }
      const tools = await session.tools()
      for (const name of [
        'data_create',
        'data_update',
        'data_delete',
        'data_update_many',
        'data_delete_many',
      ]) {
        const tool = tools.find((t: { name: string }) => t.name === name)
        expect(tool.inputSchema.properties.model.enum).not.toContain('Email')
      }
      expect(
        tools.find((t: { name: string }) => t.name === 'data_list').inputSchema.properties.model
          .enum,
      ).toContain('Email')
      expect(client.$transaction).not.toHaveBeenCalled()
      expect(audits).toHaveLength(0)
      // Still listed, as a read-only model.
      const models = await session.call('data_models', {})
      expect(JSON.stringify(models.json)).toContain('Email')
    })

    it('deletes, lists the cascades and audits the readable before values', async () => {
      const { connect, client, audits } = setup()
      const session = await connect()
      const dry = await session.call('data_delete', { model: 'User', id: 'u-0000', dryRun: true })
      expect(dry.json.cascades).toEqual([
        { model: 'Post', field: 'authorId', effect: 'cascade', rows: 1 },
      ])
      expect(client.tables.user.has('u-0000')).toBe(true)

      const result = await session.call('data_delete', { model: 'User', id: 'u-0000' })
      expect(result.json.cascades).toEqual([
        { model: 'Post', field: 'authorId', effect: 'cascade', rows: 1 },
      ])
      expect(client.tables.user.has('u-0000')).toBe(false)
      const before = audits[0].records[0].before!
      expect(before).toMatchObject({ id: 'u-0000', email: 'user0@example.com' })
      expect(before).not.toHaveProperty('password')
    })

    it('maps database errors to clear messages', async () => {
      const { connect, client } = setup()
      const session = await connect()
      client.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('x'), { code: 'P2002', meta: { target: 'email' } }),
      )
      expect(
        (await session.call('data_update', { model: 'User', id: 'u-0001', data: { email: 'dup' } }))
          .text,
      ).toBe('A unique constraint failed on email')
      client.$transaction.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'P2003' }))
      expect((await session.call('data_delete', { model: 'User', id: 'u-0001' })).text).toMatch(
        /foreign key/,
      )
      client.$transaction.mockRejectedValueOnce(
        Object.assign(new Error('line\nArgument `x` is invalid.'), {
          name: 'PrismaClientValidationError',
        }),
      )
      expect(
        (await session.call('data_update', { model: 'User', id: 'u-0001', data: { email: 'y' } }))
          .text,
      ).toMatch(/refused the arguments: line Argument `x` is invalid./)
    })

    it('retries a transaction that hits a serialization conflict', async () => {
      const { connect, client } = setup()
      const session = await connect()
      client.$transaction.mockRejectedValueOnce(Object.assign(new Error('x'), { code: 'P2034' }))
      const result = await session.call('data_update', {
        model: 'User',
        id: 'u-0001',
        data: { firstName: 'Again' },
      })
      expect(result.isError).toBe(false)
      expect(client.$transaction).toHaveBeenCalledTimes(2)
    })
  })

  describe('bulk writes', () => {
    const where = { isActive: true }
    const data = { isActive: false }

    it('requires a non-empty where, and exactly one of dryRun and confirm', async () => {
      const session = await setup().connect()
      expect(
        (await session.call('data_update_many', { model: 'User', where: {}, data, dryRun: true }))
          .isError,
      ).toBe(true)
      expect((await session.call('data_update_many', { model: 'User', where, data })).text).toMatch(
        /dryRun: true first/,
      )
      expect(
        (
          await session.call('data_update_many', {
            model: 'User',
            where,
            data,
            dryRun: true,
            confirm: 'x',
          })
        ).text,
      ).toMatch(/not both/)
      expect(
        (
          await session.call('data_delete_many', {
            model: 'User',
            where: { AND: [] },
            dryRun: true,
          })
        ).text,
      ).toMatch(/must not be empty/)
    })

    it('dry-runs, then updates every matched row in one transaction with one audit record each', async () => {
      const { connect, client, audits } = setup()
      const session = await connect()
      const dry = await session.call('data_update_many', {
        model: 'User',
        where,
        data,
        dryRun: true,
      })
      expect(dry.json).toMatchObject({ dryRun: true, count: 3, changes: { isActive: false } })
      expect(dry.json.sample).toHaveLength(3)
      expect([...client.tables.user.values()].every((u: any) => u.isActive)).toBe(true)

      const real = await session.call('data_update_many', {
        model: 'User',
        where,
        data,
        confirm: dry.json.confirm,
      })
      expect(real.isError).toBe(false)
      expect(real.json.count).toBe(3)
      expect([...client.tables.user.values()].every((u: any) => u.isActive === false)).toBe(true)
      const call = client.calls.find((c: any) => c.method === 'updateMany')
      expect(call.source).toBe('tx')
      expect(call.args.where).toEqual({
        AND: [where, { id: { in: ['u-0000', 'u-0001', 'u-0002'] } }],
      })
      const records = audits[0].records
      expect(records).toHaveLength(3)
      expect(new Set(records.map(r => r.batchId))).toEqual(new Set([real.json.batchId]))
      expect(records[0]).toMatchObject({
        operation: 'update_many',
        recordId: 'u-0000',
        fields: ['isActive'],
        before: { isActive: true },
      })
    })

    it('refuses a confirm token for other arguments, another token, or after it expired', async () => {
      const { connect, advance } = setup()
      const session = await connect()
      const dry = await session.call('data_update_many', {
        model: 'User',
        where,
        data,
        dryRun: true,
      })
      const confirm = dry.json.confirm
      expect(
        (
          await session.call('data_update_many', {
            model: 'User',
            where,
            data: { isActive: true },
            confirm,
          })
        ).text,
      ).toMatch(/different arguments/)
      expect(
        (
          await session.call('data_update_many', {
            model: 'User',
            where: { isActive: false },
            data,
            confirm,
          })
        ).text,
      ).toMatch(/different arguments/)
      expect(
        (await session.call('data_delete_many', { model: 'User', where, confirm })).text,
      ).toMatch(/different arguments/)
      const other = await connect(adminAuth([READ, WRITE], { tokenId: 'token-2' }))
      expect(
        (await other.call('data_update_many', { model: 'User', where, data, confirm })).text,
      ).toMatch(/different arguments/)
      expect(
        (
          await session.call('data_update_many', {
            model: 'User',
            where,
            data,
            confirm: `${confirm}x`,
          })
        ).text,
      ).toMatch(/not valid/)
      advance(301)
      expect(
        (await session.call('data_update_many', { model: 'User', where, data, confirm })).text,
      ).toMatch(/expired/)
    })

    it('refuses when the matched rows changed since the dry run, writing nothing', async () => {
      const { connect, client, audits } = setup()
      const session = await connect()
      const dry = await session.call('data_update_many', {
        model: 'User',
        where,
        data,
        dryRun: true,
      })
      client.tables.user.set('u-9999', { ...users(1)[0], id: 'u-9999' })
      const real = await session.call('data_update_many', {
        model: 'User',
        where,
        data,
        confirm: dry.json.confirm,
      })
      expect(real.text).toMatch(/changed since the dry run \(3 then, 4 now\)/)
      expect(audits).toEqual([])
      expect([...client.tables.user.values()].every((u: any) => u.isActive)).toBe(true)
    })

    it('refuses a match over the ceiling, at the dry run', async () => {
      const { connect, client } = setup({ limits: { bulkRowCeiling: 2 } })
      const dry = await (
        await connect()
      ).call('data_delete_many', { model: 'User', where, dryRun: true })
      expect(dry.text).toMatch(/more than 2 rows/)
      expect(client.calls[0].args.take).toBe(3)
    })

    it('rolls back when the write changes a different number of rows than were confirmed', async () => {
      const { connect, client, audits } = setup()
      const session = await connect()
      const dry = await session.call('data_delete_many', { model: 'User', where, dryRun: true })
      const original = client.$transaction.getMockImplementation()
      client.$transaction.mockImplementationOnce(async (fn: any) =>
        original(async (tx: any) => {
          tx.user.deleteMany = jest.fn(async () => ({ count: 2 }))
          return fn(tx)
        }),
      )
      const real = await session.call('data_delete_many', {
        model: 'User',
        where,
        confirm: dry.json.confirm,
      })
      expect(real.text).toMatch(/2 rows matched at write time, not 3; rolled back/)
      expect(audits).toEqual([])
      expect(client.tables.user.size).toBe(3)
    })

    it('deletes with cascades and the readable before values per row', async () => {
      const { connect, client, audits } = setup()
      const session = await connect()
      const dry = await session.call('data_delete_many', {
        model: 'User',
        where: { email: 'user0@example.com' },
        dryRun: true,
      })
      expect(dry.json.cascades).toEqual([
        { model: 'Post', field: 'authorId', effect: 'cascade', rows: 1 },
      ])
      const real = await session.call('data_delete_many', {
        model: 'User',
        where: { email: 'user0@example.com' },
        confirm: dry.json.confirm,
      })
      expect(real.json).toMatchObject({ count: 1, cascades: [{ model: 'Post', rows: 1 }] })
      expect(client.tables.user.has('u-0000')).toBe(false)
      expect(audits[0].records[0].before).not.toHaveProperty('password')
      expect(audits[0].records[0]).toMatchObject({ operation: 'delete_many', fields: [] })
    })

    it('returns no token when nothing matches', async () => {
      const dry = await (
        await setup().connect()
      ).call('data_delete_many', { model: 'User', where: { email: 'none' }, dryRun: true })
      expect(dry.json).toEqual({ dryRun: true, model: 'User', count: 0, sample: [], confirm: null })
    })
  })
})
