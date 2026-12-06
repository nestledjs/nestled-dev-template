import { adminAuth, connectTools, createFakeClient } from '../../testing/admin-data-fixtures'
import {
  MCP_ADMIN_DATA_SCOPE as READ,
  MCP_ADMIN_DATA_WRITE_SCOPE as WRITE,
} from './admin-data.scopes'
import { createMcpAdminDataTools } from './admin-data.tools'
import type { McpAdminDataPolicy, McpDataField, McpDataModel } from './admin-data.types'

/* eslint-disable @typescript-eslint/no-explicit-any -- the fake client */

const SECRET = 'spec-confirm-secret-0123456789abcdef'
const TENANT = { model: 'Organization', field: 'organizationId' }

const id: McpDataField = { name: 'id', kind: 'scalar', type: 'String', isId: true }
const scalar = (name: string, extra: Partial<McpDataField> = {}): McpDataField => ({
  name,
  kind: 'scalar',
  type: 'String',
  ...extra,
})
const key = (name: string): McpDataField => scalar(name, { isReadOnly: true, isOptional: true })
const link = (name: string, type: string, from: string): McpDataField => ({
  name,
  kind: 'object',
  type,
  isOptional: true,
  relationFromFields: [from],
  relationToFields: ['id'],
})

/**
 * Organization is the tenant root; Project carries organizationId; Task has no tenant field and
 * belongs to one through its project; Milestone has both; Note holds organizationId as a plain
 * scalar, with no declared relation.
 */
const MODELS: McpDataModel[] = [
  { name: 'Organization', modelPropertyName: 'organization', fields: [id, scalar('name')] },
  {
    name: 'Project',
    modelPropertyName: 'project',
    fields: [
      id,
      scalar('name'),
      key('organizationId'),
      link('organization', 'Organization', 'organizationId'),
    ],
  },
  {
    name: 'Task',
    modelPropertyName: 'task',
    fields: [id, scalar('title'), key('projectId'), link('project', 'Project', 'projectId')],
  },
  {
    name: 'Milestone',
    modelPropertyName: 'milestone',
    fields: [
      id,
      scalar('title'),
      key('organizationId'),
      link('organization', 'Organization', 'organizationId'),
      key('projectId'),
      link('project', 'Project', 'projectId'),
    ],
  },
  {
    name: 'Note',
    modelPropertyName: 'note',
    fields: [id, scalar('body'), scalar('organizationId', { isOptional: true })],
  },
]

const SEED = {
  organization: [
    { id: 'org-a', name: 'A' },
    { id: 'org-b', name: 'B' },
  ],
  project: [
    { id: 'p-a1', name: 'A one', organizationId: 'org-a' },
    { id: 'p-a2', name: 'A two', organizationId: 'org-a' },
    { id: 'p-b1', name: 'B one', organizationId: 'org-b' },
  ],
  task: [
    { id: 't-1', title: 'move', projectId: 'p-a1' },
    { id: 't-2', title: 'move', projectId: 'p-a2' },
    { id: 't-3', title: 'stay', projectId: 'p-a1' },
  ],
  milestone: [{ id: 'm-1', title: 'one', organizationId: 'org-a', projectId: 'p-a1' }],
  note: [{ id: 'n-1', body: 'hello', organizationId: 'org-a' }],
}

async function tools(policy: McpAdminDataPolicy = { tenant: TENANT }) {
  const client = createFakeClient(structuredClone(SEED))
  const warned: string[] = []
  const registrar = createMcpAdminDataTools({
    models: MODELS,
    client,
    isPlatformSuperAdmin: async () => true,
    writeAudit: async () => undefined,
    confirmSecret: SECRET,
    policy,
    logger: { log: () => undefined, warn: message => warned.push(message) },
  })
  const connected = await connectTools(registrar, adminAuth([READ, WRITE]))
  return { ...connected, client, warned }
}

describe('the cross-tenant warning in update dry runs (0.5.0)', () => {
  it('warns when data_update re-points a row at another tenant, and the write still goes', async () => {
    const t = await tools()
    const args = { model: 'Project', id: 'p-a1', data: { organizationId: 'org-b' } }
    const dry = await t.call('data_update', { ...args, dryRun: true })
    expect(dry.isError).toBe(false)
    expect(dry.json.warnings).toEqual([
      expect.objectContaining({
        kind: 'cross-tenant',
        field: 'organizationId',
        oldTenant: 'org-a',
        newTenant: 'org-b',
        rows: 1,
      }),
    ])
    expect(dry.json.warnings[0].message).toMatch(/organizationId.*org-a.*org-b/)

    const written = await t.call('data_update', args)
    expect(written.isError).toBe(false)
    expect(t.client.tables.project.get('p-a1').organizationId).toBe('org-b')
  })

  it('finds the tenant of a row without a tenant field through the record it points at now', async () => {
    const t = await tools()
    const dry = await t.call('data_update', {
      model: 'Task',
      id: 't-1',
      data: { projectId: 'p-b1' },
      dryRun: true,
    })
    expect(dry.json.warnings).toEqual([
      expect.objectContaining({ field: 'projectId', oldTenant: 'org-a', newTenant: 'org-b' }),
    ])
  })

  it('warns once, on the tenant field, when a row moves with its links', async () => {
    const t = await tools()
    const moved = await t.call('data_update', {
      model: 'Milestone',
      id: 'm-1',
      data: { organizationId: 'org-b', projectId: 'p-b1' },
      dryRun: true,
    })
    expect(moved.json.warnings).toEqual([
      expect.objectContaining({ field: 'organizationId', oldTenant: 'org-a', newTenant: 'org-b' }),
    ])
    const linkOnly = await t.call('data_update', {
      model: 'Milestone',
      id: 'm-1',
      data: { projectId: 'p-b1' },
      dryRun: true,
    })
    expect(linkOnly.json.warnings).toEqual([
      expect.objectContaining({ field: 'projectId', oldTenant: 'org-a', newTenant: 'org-b' }),
    ])
  })

  it('does not warn for a change within the tenant, a cleared key, a missing record, or another field', async () => {
    const t = await tools()
    for (const data of [{ projectId: 'p-a2' }, { projectId: null }, { title: 'renamed' }]) {
      const dry = await t.call('data_update', { model: 'Task', id: 't-1', data, dryRun: true })
      expect(dry.isError).toBe(false)
      expect(dry.json).not.toHaveProperty('warnings')
    }
    // A key to a record that does not exist, on the tenant root or below it.
    for (const [model, id, data] of [
      ['Project', 'p-a1', { organizationId: 'org-missing' }],
      ['Task', 't-1', { projectId: 'p-missing' }],
    ] as const) {
      const dry = await t.call('data_update', { model, id, data, dryRun: true })
      expect(dry.isError).toBe(false)
      expect(dry.json).not.toHaveProperty('warnings')
    }
  })

  it('does not warn when no tenant is configured', async () => {
    const t = await tools({})
    const dry = await t.call('data_update', {
      model: 'Project',
      id: 'p-a1',
      data: { organizationId: 'org-b' },
      dryRun: true,
    })
    expect(dry.isError).toBe(false)
    expect(dry.json).not.toHaveProperty('warnings')
  })

  it('warns in a data_update_many dry run, with the row count, and the confirm still succeeds', async () => {
    const t = await tools()
    const args = { model: 'Task', where: { title: 'move' }, data: { projectId: 'p-b1' } }
    const dry = await t.call('data_update_many', { ...args, dryRun: true })
    expect(dry.isError).toBe(false)
    expect(dry.json.count).toBe(2)
    expect(dry.json.warnings).toEqual([
      expect.objectContaining({
        field: 'projectId',
        oldTenant: 'org-a',
        newTenant: 'org-b',
        rows: 2,
      }),
    ])
    // The sample shows only the changed fields, as before.
    expect(Object.keys(dry.json.sample[0]).sort()).toEqual(['id', 'projectId'])

    const confirmed = await t.call('data_update_many', { ...args, confirm: dry.json.confirm })
    expect(confirmed.isError).toBe(false)
    expect(confirmed.json.count).toBe(2)
    expect(t.client.tables.task.get('t-1').projectId).toBe('p-b1')
    expect(t.client.tables.task.get('t-2').projectId).toBe('p-b1')
  })

  it('does not warn in a data_update_many dry run within the tenant, or with no tenant set', async () => {
    const within = await tools()
    const same = await within.call('data_update_many', {
      model: 'Task',
      where: { title: 'move' },
      data: { projectId: 'p-a1' },
      dryRun: true,
    })
    expect(same.json).not.toHaveProperty('warnings')

    const unset = await tools({})
    const cross = await unset.call('data_update_many', {
      model: 'Task',
      where: { title: 'move' },
      data: { projectId: 'p-b1' },
      dryRun: true,
    })
    expect(cross.json).not.toHaveProperty('warnings')
  })

  it('checks a tenant field that is not a declared foreign key against the tenant root', async () => {
    const t = await tools()
    const cross = await t.call('data_update', {
      model: 'Note',
      id: 'n-1',
      data: { organizationId: 'org-b' },
      dryRun: true,
    })
    expect(cross.json.warnings).toEqual([
      expect.objectContaining({ field: 'organizationId', oldTenant: 'org-a', newTenant: 'org-b' }),
    ])
    const missing = await t.call('data_update', {
      model: 'Note',
      id: 'n-1',
      data: { organizationId: 'org-missing' },
      dryRun: true,
    })
    expect(missing.isError).toBe(false)
    expect(missing.json).not.toHaveProperty('warnings')
  })

  it('drops the warning, never the dry run, when the tenant lookup fails', async () => {
    const t = await tools()
    t.client.project.findMany = jest.fn(async () => {
      throw new Error('lookup failed')
    })
    const single = await t.call('data_update', {
      model: 'Task',
      id: 't-1',
      data: { projectId: 'p-b1' },
      dryRun: true,
    })
    expect(single.isError).toBe(false)
    expect(single.json.after.projectId).toBe('p-b1')
    expect(single.json).not.toHaveProperty('warnings')

    const many = await t.call('data_update_many', {
      model: 'Task',
      where: { title: 'move' },
      data: { projectId: 'p-b1' },
      dryRun: true,
    })
    expect(many.isError).toBe(false)
    expect(many.json.count).toBe(2)
    expect(typeof many.json.confirm).toBe('string')
    expect(many.json).not.toHaveProperty('warnings')
    expect(t.warned).toEqual([
      expect.stringMatching(/cross-tenant check failed model=Task: lookup failed/),
      expect.stringMatching(/cross-tenant check failed model=Task: lookup failed/),
    ])
  })

  it('refuses a tenant setting naming a model or field the catalog does not have', () => {
    const create = (tenant: McpAdminDataPolicy['tenant']) =>
      createMcpAdminDataTools({
        models: MODELS,
        client: createFakeClient(),
        isPlatformSuperAdmin: async () => true,
        writeAudit: async () => undefined,
        confirmSecret: SECRET,
        policy: { tenant },
      })
    expect(() => create({ model: 'Workspace', field: 'organizationId' })).toThrow(
      /policy\.tenant\.model "Workspace" is not a model/,
    )
    expect(() => create({ model: 'Organization', field: 'workspaceId' })).toThrow(
      /policy\.tenant\.field "workspaceId" is not a scalar field/,
    )
    expect(() => create({ model: 'Organization', field: 'organization' })).toThrow(
      /policy\.tenant\.field "organization"/,
    )
  })

  it('refuses a malformed tenant setting at startup', () => {
    for (const tenant of [
      { model: 'Organization' },
      { model: '', field: 'organizationId' },
      null,
    ]) {
      expect(() =>
        createMcpAdminDataTools({
          models: MODELS,
          client: createFakeClient(),
          isPlatformSuperAdmin: async () => true,
          writeAudit: async () => undefined,
          confirmSecret: SECRET,
          policy: { tenant: tenant as any },
        }),
      ).toThrow(/policy\.tenant/)
    }
  })
})
