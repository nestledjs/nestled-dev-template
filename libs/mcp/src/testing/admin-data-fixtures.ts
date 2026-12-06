/**
 * Spec support, not package source: a small model catalog shaped like the generator's
 * DATABASE_MODELS, an in-memory Prisma-shaped client with transactions that commit only when the
 * callback resolves, and a helper that calls tools over the JSON transport.
 */
import { McpServer } from '@modelcontextprotocol/server'
import type { McpAuthContext } from '../lib/mcp-auth'
import type { McpToolRegistrar } from '../lib/mcp-options'
import { JsonRequestTransport } from '../lib/mcp-transport'
import type { McpDataField, McpDataModel } from '../lib/admin-data/admin-data.types'

/* eslint-disable @typescript-eslint/no-explicit-any -- a fake Prisma client */

const scalar = (name: string, type: string, extra: Partial<McpDataField> = {}): McpDataField => ({
  name,
  kind: 'scalar',
  type,
  isOptional: false,
  isList: false,
  ...extra,
})
const id = scalar('id', 'String', { isId: true, hasDefaultValue: true })
const relation = (name: string, type: string, extra: Partial<McpDataField> = {}): McpDataField => ({
  name,
  kind: 'object',
  type,
  isList: false,
  ...extra,
})

export const SPEC_MODELS: McpDataModel[] = [
  {
    name: 'User',
    modelPropertyName: 'user',
    fields: [
      id,
      scalar('createdAt', 'DateTime', { hasDefaultValue: true }),
      scalar('updatedAt', 'DateTime', { isUpdatedAt: true }),
      scalar('email', 'String', { isUnique: true }),
      scalar('firstName', 'String', { isOptional: true }),
      scalar('password', 'String', { isOptional: true }),
      scalar('twoFactorSecret', 'String', { isOptional: true }),
      scalar('isSuperAdmin', 'Boolean', { isReadOnly: true, isCrudReadOnly: true }),
      scalar('isActive', 'Boolean'),
      scalar('age', 'Int', { isOptional: true }),
      scalar('balance', 'BigInt', { isOptional: true }),
      scalar('score', 'Decimal', { isOptional: true }),
      scalar('meta', 'Json', { isOptional: true }),
      scalar('avatar', 'Bytes', { isOptional: true }),
      scalar('tags', 'String', { isList: true }),
      { name: 'role', kind: 'enum', type: 'Role' },
      relation('posts', 'Post', { isList: true, relationName: 'Post_author' }),
      relation('apiTokens', 'ApiToken', { isList: true }),
      relation('sessions', 'UserSession', { isList: true }),
    ],
  },
  {
    name: 'Post',
    modelPropertyName: 'post',
    fields: [
      id,
      scalar('title', 'String'),
      scalar('views', 'Int'),
      scalar('authorId', 'String', { isReadOnly: true }),
      relation('author', 'User', {
        relationFromFields: ['authorId'],
        relationToFields: ['id'],
        relationOnDelete: 'Cascade',
      }),
      relation('comments', 'Comment', { isList: true }),
    ],
  },
  {
    name: 'Comment',
    modelPropertyName: 'comment',
    fields: [
      id,
      scalar('body', 'String'),
      scalar('postId', 'String', { isReadOnly: true, isOptional: true }),
      relation('post', 'Post', {
        isOptional: true,
        relationFromFields: ['postId'],
        relationToFields: ['id'],
        relationOnDelete: 'SetNull',
      }),
    ],
  },
  {
    name: 'ApiToken',
    modelPropertyName: 'apiToken',
    fields: [
      id,
      scalar('name', 'String'),
      scalar('userId', 'String', { isReadOnly: true }),
      relation('user', 'User', { relationFromFields: ['userId'], relationToFields: ['id'] }),
    ],
  },
  {
    name: 'UserSession',
    modelPropertyName: 'userSession',
    fields: [id, scalar('userId', 'String')],
  },
  {
    name: 'Wide',
    modelPropertyName: 'wide',
    fields: [id, ...Array.from({ length: 30 }, (_, i) => scalar(`f${i}`, 'String'))],
  },
  { name: 'NoId', modelPropertyName: 'noId', fields: [scalar('name', 'String')] },
  { name: 'Weird', modelPropertyName: '__proto__', fields: [id] },
]

/** A superadmin's admin token, user-wide. */
export function adminAuth(scopes: string[], extra: Partial<McpAuthContext> = {}): McpAuthContext {
  return {
    userId: 'admin-1',
    organizationId: null,
    isSuperAdmin: true,
    tokenId: 'token-1',
    scopes,
    ...extra,
  }
}

type Table = Map<string, Record<string, any>>

function matches(row: Record<string, any>, where: Record<string, any> | undefined): boolean {
  if (!where) return true
  return Object.entries(where).every(([key, value]) => {
    if (key === 'AND') return (value as Record<string, any>[]).every(w => matches(row, w))
    if (value && typeof value === 'object' && 'in' in value) return value.in.includes(row[key])
    if (value && typeof value === 'object') return true
    return row[key] === value
  })
}

function pick(row: Record<string, any>, select?: Record<string, boolean>) {
  if (!select) return { ...row }
  const out: Record<string, any> = {}
  for (const key of Object.keys(select)) if (key in row) out[key] = row[key]
  return out
}

/**
 * A Prisma-shaped client over in-memory tables. Writes made in a transaction land only when the
 * callback resolves; every call is recorded on `calls` with the source (`client` or `tx`).
 */
export function createFakeClient(seed: Record<string, Record<string, any>[]> = {}) {
  const tables: Record<string, Table> = {}
  for (const [name, rows] of Object.entries(seed)) {
    tables[name] = new Map(rows.map(row => [String(row['id']), { ...row }]))
  }
  const calls: { source: 'client' | 'tx'; model: string; method: string; args: any }[] = []
  let nextId = 1

  const delegateFor = (
    source: 'client' | 'tx',
    name: string,
    target: () => Record<string, Table>,
  ) => {
    const table = () => (target()[name] ??= new Map())
    const record = (method: string, args: any) => calls.push({ source, model: name, method, args })
    return {
      findMany: jest.fn(async (args: any) => {
        record('findMany', args)
        let rows = [...table().values()].filter(row => matches(row, args.where))
        rows.sort((a, b) => String(a['id']).localeCompare(String(b['id'])))
        if (args.cursor) {
          const at = rows.findIndex(row => row['id'] === args.cursor.id)
          rows = rows.slice(at + (args.skip ?? 0))
        }
        return rows.slice(0, args.take ?? rows.length).map(row => pick(row, args.select))
      }),
      findUnique: jest.fn(async (args: any) => {
        record('findUnique', args)
        const row = table().get(String(args.where.id))
        return row ? pick(row, args.select) : null
      }),
      count: jest.fn(async (args: any) => {
        record('count', args)
        return [...table().values()].filter(row => matches(row, args.where)).length
      }),
      create: jest.fn(async (args: any) => {
        record('create', args)
        const row = { id: args.data.id ?? `new-${nextId++}`, ...args.data }
        table().set(String(row.id), row)
        return pick(row, args.select)
      }),
      update: jest.fn(async (args: any) => {
        record('update', args)
        const row = table().get(String(args.where.id))
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' })
        Object.assign(row, args.data)
        return pick(row, args.select)
      }),
      delete: jest.fn(async (args: any) => {
        record('delete', args)
        const row = table().get(String(args.where.id))
        if (!row) throw Object.assign(new Error('not found'), { code: 'P2025' })
        table().delete(String(args.where.id))
        return pick(row, args.select)
      }),
      updateMany: jest.fn(async (args: any) => {
        record('updateMany', args)
        const rows = [...table().values()].filter(row => matches(row, args.where))
        for (const row of rows) Object.assign(row, args.data)
        return { count: rows.length }
      }),
      deleteMany: jest.fn(async (args: any) => {
        record('deleteMany', args)
        const rows = [...table().values()].filter(row => matches(row, args.where))
        for (const row of rows) table().delete(String(row['id']))
        return { count: rows.length }
      }),
    }
  }

  const models = [
    ...new Set([
      'user',
      'post',
      'comment',
      'apiToken',
      'userSession',
      'wide',
      ...Object.keys(seed),
    ]),
  ]
  const client: any = { calls, tables }
  for (const name of models) client[name] = delegateFor('client', name, () => tables)

  client.$transaction = jest.fn(async (fn: (tx: any) => Promise<unknown>) => {
    const working: Record<string, Table> = {}
    for (const [name, table] of Object.entries(tables)) {
      working[name] = new Map([...table].map(([key, row]) => [key, { ...row }]))
    }
    const tx: any = { isTransaction: true }
    for (const name of models) tx[name] = delegateFor('tx', name, () => working)
    const result = await fn(tx)
    for (const key of Object.keys(tables)) delete tables[key]
    Object.assign(tables, working)
    return result
  })
  return client
}

/** Lists and calls tools on a fresh server built for one caller. */
export async function connectTools(registrar: McpToolRegistrar, auth: McpAuthContext) {
  const server = new McpServer({ name: 'spec', version: '1.0.0' })
  registrar.register(server, auth)
  const transport = new JsonRequestTransport()
  await server.connect(transport)
  await transport.handleBody({
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'spec-client', version: '1.0.0' },
    },
  })
  let requestId = 1
  const request = async (method: string, params: unknown): Promise<any> =>
    transport.handleBody({ jsonrpc: '2.0', id: requestId++, method, params })
  return {
    async list(): Promise<string[]> {
      const response = await request('tools/list', {})
      // A server with no tools registered has no tools capability: nothing to list.
      return (response.result?.tools ?? []).map((tool: { name: string }) => tool.name)
    },
    async tools(): Promise<any[]> {
      return (await request('tools/list', {})).result.tools
    },
    /** The tool result: `{ isError, text, json }`. */
    async call(name: string, args: Record<string, unknown>) {
      const response = await request('tools/call', { name, arguments: args })
      const result = response.result ?? {
        isError: true,
        content: [{ text: response.error?.message }],
      }
      const text: string = result.content?.[0]?.text ?? ''
      let json: any
      try {
        json = JSON.parse(text)
      } catch {
        json = undefined
      }
      return { isError: result.isError === true, text, json }
    },
    close: () => server.close(),
  }
}
