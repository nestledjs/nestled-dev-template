import { randomUUID } from 'node:crypto'
import { fromJsonSchema, type McpServer } from '@modelcontextprotocol/server'
import type { McpAuthContext } from '../mcp-auth'
import type { McpToolRegistrar } from '../mcp-options'
import { registerStrictTool } from '../mcp-strict-tool'
import {
  buildAdminDataCatalog,
  deleteEffects,
  type AdminDataCatalog,
  type AdminDataModel,
} from './admin-data.catalog'
import {
  canonicalHash,
  confirmSecretBytes,
  idSetHash,
  signConfirm,
  verifyConfirm,
  type McpAdminConfirmClaims,
} from './admin-data.confirm'
import {
  coerceId,
  sanitizeOrderBy,
  sanitizeSelect,
  sanitizeWriteData,
  selectOf,
  serializeRow,
} from './admin-data.input'
import { compareCodeUnits } from './admin-data.confirm'
import {
  checkAdminDataTenant,
  crossTenantWarnings,
  tenantSelectFields,
  type AdminDataTenantReader,
} from './admin-data.tenant'
import { hasMcpScope, MCP_ADMIN_DATA_SCOPE, MCP_ADMIN_DATA_WRITE_SCOPE } from './admin-data.scopes'
import type {
  McpAdminAuditRecord,
  McpAdminDataClient,
  McpAdminDataOptions,
  McpAdminDataTenant,
} from './admin-data.types'
import { isPlainObject, McpAdminDataInputError, sanitizeWhere } from './admin-data.where'

/** Rows a bulk dry run shows as a sample. */
export const MCP_ADMIN_DATA_SAMPLE_SIZE = 10
/** Rows `data_list` returns when `take` is not given. */
export const MCP_ADMIN_DATA_DEFAULT_TAKE = 20
/** Attempts at a write transaction that hits a serialization conflict (Prisma `P2034`). */
const WRITE_ATTEMPTS = 3
const BULK_TRANSACTION = { maxWait: 10_000, timeout: 60_000 }

/** The data tool names, read tools first. */
/** Prisma's P2002 `target`: the constraint's fields (an array) or its name. */
function uniqueTarget(target: unknown): string {
  if (Array.isArray(target)) return target.length > 0 ? ` on ${target.map(String).join(', ')}` : ''
  return typeof target === 'string' && target ? ` on ${target}` : ''
}

export const MCP_ADMIN_DATA_READ_TOOLS = [
  'data_models',
  'data_list',
  'data_get',
  'data_count',
] as const
export const MCP_ADMIN_DATA_WRITE_TOOLS = [
  'data_create',
  'data_update',
  'data_delete',
  'data_update_many',
  'data_delete_many',
] as const

/** A refusal raised inside a write transaction, rolling it back; its message is the tool error. */
class AdminDataAbort extends Error {}

type Row = Record<string, unknown>

/** The slice of a Prisma model delegate the tools use. */
interface Delegate {
  findMany(args: object): Promise<Row[]>
  findUnique(args: object): Promise<Row | null>
  count(args: object): Promise<number>
  create(args: object): Promise<Row>
  update(args: object): Promise<Row>
  delete(args: object): Promise<Row>
  updateMany(args: object): Promise<{ count: number }>
  deleteMany(args: object): Promise<{ count: number }>
}

/**
 * Which data tools a caller gets: none unless it is a platform superadmin acting user-wide (no
 * organization) through an API token carrying `admin:data`; writes need `admin:data:write` too.
 * Registration is only the first gate: every call checks `isPlatformSuperAdmin` again.
 */
export function mcpAdminDataAccess(auth: McpAuthContext): 'none' | 'read' | 'write' {
  if (
    auth.isSuperAdmin !== true ||
    auth.organizationId !== null ||
    typeof auth.tokenId !== 'string' ||
    auth.tokenId.length === 0 ||
    !hasMcpScope(auth.scopes, MCP_ADMIN_DATA_SCOPE)
  ) {
    return 'none'
  }
  return hasMcpScope(auth.scopes, MCP_ADMIN_DATA_WRITE_SCOPE) ? 'write' : 'read'
}

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] }
}

function toolError(message: string) {
  return { content: [{ type: 'text' as const, text: message }], isError: true }
}

function prismaCode(err: unknown): string | undefined {
  const code = (err as { code?: unknown } | null)?.code
  return typeof code === 'string' ? code : undefined
}

function lastLines(message: string): string {
  const lines = message
    .split('\n')
    .map(line => line.trim())
    .filter(Boolean)
  return lines.slice(-2).join(' ').slice(0, 500)
}

/** A tool-error message for a failure, without internals for anything unexpected. */
function describeError(err: unknown): string | null {
  if (err instanceof McpAdminDataInputError || err instanceof AdminDataAbort) return err.message
  const meta = (err as { meta?: Record<string, unknown> } | null)?.meta
  switch (prismaCode(err)) {
    case 'P2025':
      return 'No matching row (it may have been deleted)'
    case 'P2002':
      return `A unique constraint failed${uniqueTarget(meta?.['target'])}`
    case 'P2003':
      return 'A foreign key constraint failed: a referenced row does not exist, or other rows still reference this one'
    case 'P2034':
      return 'The write conflicted with another transaction; try again'
  }
  const name = (err as { name?: unknown } | null)?.name
  if (name === 'PrismaClientValidationError' && err instanceof Error) {
    return `The database client refused the arguments: ${lastLines(err.message)}`
  }
  return null
}

function delegate(source: object, model: AdminDataModel): Delegate {
  const value = (source as Record<string, unknown>)[model.property]
  if (!value || typeof value !== 'object') {
    throw new Error(`The database client has no "${model.property}" model`)
  }
  return value as Delegate
}

async function inTransaction<R>(
  client: McpAdminDataClient,
  fn: (tx: object) => Promise<R>,
  options?: { maxWait?: number; timeout?: number },
): Promise<R> {
  // Serializable: under READ COMMITTED another writer could commit between the read of `before`
  // (and the matched ids) and the write, so the audit would record values that were not the ones
  // overwritten. A conflict is P2034, retried here.
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await client.$transaction(fn, { ...options, isolationLevel: 'Serializable' })
    } catch (err) {
      if (prismaCode(err) !== 'P2034' || attempt >= WRITE_ATTEMPTS) throw err
    }
  }
}

interface ToolContext {
  options: McpAdminDataOptions
  catalog: AdminDataCatalog
  secret: Buffer
  now: () => Date
  auth: McpAuthContext & { tokenId: string }
  tenant?: McpAdminDataTenant
}

/** Reads for the cross-tenant check, on the client (dry runs only). */
function tenantReader(ctx: ToolContext): AdminDataTenantReader {
  return (model, where, select) => delegate(ctx.options.client, model).findMany({ where, select })
}

/**
 * The dry-run result's `warnings`, present only when there is one. The tenant check is advisory:
 * if its lookup fails, the dry run goes on without warnings and the failure is logged.
 */
async function dryRunWarnings(
  ctx: ToolContext,
  model: AdminDataModel,
  rows: Record<string, unknown>[],
  data: Record<string, unknown>,
): Promise<{ warnings?: unknown[] }> {
  try {
    const warnings = await crossTenantWarnings(
      ctx.catalog,
      ctx.tenant,
      model,
      rows,
      data,
      tenantReader(ctx),
    )
    return warnings.length > 0 ? { warnings } : {}
  } catch (err) {
    ctx.options.logger?.warn?.(
      `mcp-admin cross-tenant check failed model=${model.name}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
    return {}
  }
}

function readableModel(ctx: ToolContext, name: unknown): AdminDataModel {
  const model = typeof name === 'string' ? ctx.catalog.models.get(name) : undefined
  if (!model) throw new McpAdminDataInputError(`Unknown model "${String(name)}"; see data_models`)
  return model
}

function writableModel(ctx: ToolContext, name: unknown): AdminDataModel {
  const model = readableModel(ctx, name)
  if (model.access !== 'writable') throw new McpAdminDataInputError(`${model.name} is read-only`)
  return model
}

function log(ctx: ToolContext, tool: string, model: string, detail: string): void {
  ctx.options.logger?.log(
    `mcp-admin ${tool} model=${model} user=${ctx.auth.userId} token=${ctx.auth.tokenId} ${detail}`,
  )
}

/**
 * Runs one call: the per-call superadmin check (a fresh read; a false or a throw ends the call
 * before any query), then the handler, with its failure turned into a tool error.
 */
async function run(ctx: ToolContext, tool: string, fn: () => Promise<unknown>) {
  let allowed = false
  try {
    allowed = (await ctx.options.isPlatformSuperAdmin(ctx.auth.userId)) === true
  } catch (err) {
    ctx.options.logger?.warn?.(
      `mcp-admin ${tool}: the superadmin check failed for user ${ctx.auth.userId}: ${String(err)}`,
    )
  }
  if (!allowed) {
    ctx.options.logger?.warn?.(
      `mcp-admin ${tool} refused: user ${ctx.auth.userId} is not a platform superadmin now`,
    )
    return toolError('The data tools need a platform superadmin; this account is not one now.')
  }
  try {
    return text(await fn())
  } catch (err) {
    const message = describeError(err)
    if (message) return toolError(message)
    ctx.options.logger?.warn?.(
      `mcp-admin ${tool} failed: ${err instanceof Error ? err.message : String(err)}`,
    )
    return toolError(`${tool} failed; the error was logged on the server`)
  }
}

const schema = <T>(properties: Record<string, unknown>, required: string[]) =>
  fromJsonSchema<T>({ type: 'object', properties, required, additionalProperties: false } as never)

const modelArg = (names: string[]) => ({
  type: 'string',
  enum: names,
  description: 'The model name, as data_models lists it',
})
const idArg = {
  type: ['string', 'integer'],
  description: "The row's id",
}
const whereArg = {
  type: 'object',
  description:
    'A Prisma-style filter: field values or operators (equals not in notIn lt lte gt gte contains ' +
    'startsWith endsWith mode has hasSome hasEvery isEmpty), AND/OR/NOT, to-one relations ' +
    '(null, is, isNot, or a nested filter) and list relations (some, every, none), at most 3 ' +
    'relation hops. Redacted and Json fields cannot be filtered on.',
}
const selectArg = {
  type: 'array',
  items: { type: 'string' },
  minItems: 1,
  maxItems: 100,
  uniqueItems: true,
  description: 'Scalar field names to return (the id is always included). Required on wide models.',
}
const dataArg = (description: string) => ({ type: 'object', minProperties: 1, description })
const dryRunArg = { type: 'boolean', description: 'Check and preview without writing' }

function registerReadTools(server: McpServer, ctx: ToolContext): void {
  const names = [...ctx.catalog.models.keys()].sort(compareCodeUnits)
  if (names.length === 0) return
  const { maxTake } = ctx.catalog.limits

  registerStrictTool(
    server,
    'data_models',
    {
      description:
        'Superadmin data tools: list the models these tools can reach (with access: writable or ' +
        "read-only), or one model's fields: type, relation target, whether it is readable, " +
        'redacted, filterable and writable, and what a delete cascades to.',
      inputSchema: schema<{ model?: string }>({ model: modelArg(names) }, []),
      annotations: { readOnlyHint: true },
    },
    args =>
      run(ctx, 'data_models', async () => {
        if (args.model === undefined) {
          return {
            models: names.map(name => {
              const model = ctx.catalog.models.get(name) as AdminDataModel
              return {
                name,
                access: model.access,
                readableFields: model.readableFields.length,
                requiresSelect: model.wide,
                redactedFields: model.redactedFields,
              }
            }),
            hiddenModels: [...ctx.catalog.hidden].sort(compareCodeUnits),
            limits: ctx.catalog.limits,
          }
        }
        const model = readableModel(ctx, args.model)
        return {
          name: model.name,
          access: model.access,
          id: model.idField.name,
          requiresSelect: model.wide,
          fields: [...model.fields.values()].map(field => ({
            name: field.name,
            type: field.type,
            kind: field.kind,
            list: field.isList,
            optional: field.isOptional,
            id: field.isId,
            unique: field.isUnique,
            relationTarget: field.relation?.target,
            foreignKeyOf: field.foreignKeyOf,
            readable: field.readable,
            redacted: field.redacted,
            filterable: field.filterable,
            writable: { create: field.writableOnCreate, update: field.writableOnUpdate },
          })),
          deleteEffects: deleteEffects(ctx.catalog, model.name),
        }
      }),
  )

  registerStrictTool(
    server,
    'data_list',
    {
      description:
        `Superadmin data tools: list rows of a model. take 1-${maxTake} (default ` +
        `${Math.min(MCP_ADMIN_DATA_DEFAULT_TAKE, maxTake)}); pass the returned nextCursor as cursor ` +
        'for the next page. Redacted fields are never returned; their names are in redactedFields.',
      inputSchema: schema<{
        model: string
        where?: unknown
        select?: string[]
        orderBy?: unknown[]
        take?: number
        cursor?: string | number
      }>(
        {
          model: modelArg(names),
          where: whereArg,
          select: selectArg,
          orderBy: {
            type: 'array',
            maxItems: 3,
            items: { type: 'object' },
            description: 'Up to 3 entries of { field: "asc" | "desc" }',
          },
          take: { type: 'integer', minimum: 1, maximum: maxTake },
          cursor: { type: ['string', 'integer'], description: 'nextCursor from the previous page' },
        },
        ['model'],
      ),
      annotations: { readOnlyHint: true },
    },
    args =>
      run(ctx, 'data_list', async () => {
        const model = readableModel(ctx, args.model)
        const fields = sanitizeSelect(model, args.select)
        const where = sanitizeWhere(ctx.catalog, model, args.where)
        const orderBy = sanitizeOrderBy(model, args.orderBy)
        const take = args.take ?? Math.min(MCP_ADMIN_DATA_DEFAULT_TAKE, maxTake)
        if (!Number.isInteger(take) || take < 1 || take > maxTake) {
          throw new McpAdminDataInputError(`take must be 1-${maxTake}`)
        }
        const id = model.idField.name
        const cursor =
          args.cursor === undefined
            ? undefined
            : { cursor: { [id]: coerceId(model, args.cursor) }, skip: 1 }
        const rows = await delegate(ctx.options.client, model).findMany({
          where,
          select: selectOf(fields),
          orderBy,
          take,
          ...cursor,
        })
        log(ctx, 'data_list', model.name, `rows=${rows.length}`)
        const last = rows.length === take ? rows[rows.length - 1] : undefined
        return {
          model: model.name,
          rows: rows.map(row => serializeRow(model, row, fields)),
          nextCursor: last ? serializeRow(model, last, [id])[id] : null,
          redactedFields: model.redactedFields,
        }
      }),
  )

  registerStrictTool(
    server,
    'data_get',
    {
      description:
        'Superadmin data tools: one row of a model by id. Redacted fields are never returned.',
      inputSchema: schema<{ model: string; id: string | number; select?: string[] }>(
        { model: modelArg(names), id: idArg, select: selectArg },
        ['model', 'id'],
      ),
      annotations: { readOnlyHint: true },
    },
    args =>
      run(ctx, 'data_get', async () => {
        const model = readableModel(ctx, args.model)
        const fields = sanitizeSelect(model, args.select)
        const id = coerceId(model, args.id)
        const row = await delegate(ctx.options.client, model).findUnique({
          where: { [model.idField.name]: id },
          select: selectOf(fields),
        })
        log(ctx, 'data_get', model.name, `rows=${row ? 1 : 0}`)
        if (!row) throw new McpAdminDataInputError(`No ${model.name} with id ${String(args.id)}`)
        return {
          model: model.name,
          row: serializeRow(model, row, fields),
          redactedFields: model.redactedFields,
        }
      }),
  )

  registerStrictTool(
    server,
    'data_count',
    {
      description: 'Superadmin data tools: count the rows of a model matching where.',
      inputSchema: schema<{ model: string; where?: unknown }>(
        { model: modelArg(names), where: whereArg },
        ['model'],
      ),
      annotations: { readOnlyHint: true },
    },
    args =>
      run(ctx, 'data_count', async () => {
        const model = readableModel(ctx, args.model)
        const where = sanitizeWhere(ctx.catalog, model, args.where)
        const count = await delegate(ctx.options.client, model).count({ where })
        log(ctx, 'data_count', model.name, `count=${count}`)
        return { model: model.name, count }
      }),
  )
}

function audit(
  ctx: ToolContext,
  model: AdminDataModel,
  operation: McpAdminAuditRecord['operation'],
  recordId: unknown,
  fields: string[],
  extra: Pick<McpAdminAuditRecord, 'before' | 'batchId'> = {},
): McpAdminAuditRecord {
  return {
    operation,
    model: model.name,
    recordId: String(recordId),
    userId: ctx.auth.userId,
    tokenId: ctx.auth.tokenId,
    fields,
    ...extra,
  }
}

/** Rows elsewhere a delete of these ids cascades to or clears (visible models only). */
async function deleteImpact(
  ctx: ToolContext,
  source: object,
  model: AdminDataModel,
  ids: unknown[],
): Promise<{ model: string; field: string; effect: string; rows: number }[]> {
  const impact = []
  for (const effect of deleteEffects(ctx.catalog, model.name)) {
    const other = ctx.catalog.models.get(effect.model) as AdminDataModel
    const rows = await delegate(source, other).count({
      where: { [effect.foreignKey]: { in: ids } },
    })
    if (rows > 0)
      impact.push({ model: effect.model, field: effect.foreignKey, effect: effect.effect, rows })
  }
  return impact
}

function registerSingleWriteTools(server: McpServer, ctx: ToolContext, names: string[]): void {
  const { options } = ctx

  registerStrictTool(
    server,
    'data_create',
    {
      description:
        'Superadmin data tools: create one row. data takes scalar fields and foreign keys (never ' +
        'nested relations); see data_models for what is writable. Audited.',
      inputSchema: schema<{ model: string; data: unknown; dryRun?: boolean }>(
        {
          model: modelArg(names),
          data: dataArg('Field values'),
          dryRun: dryRunArg,
        },
        ['model', 'data'],
      ),
      annotations: { destructiveHint: false },
    },
    args =>
      run(ctx, 'data_create', async () => {
        const model = writableModel(ctx, args.model)
        const data = sanitizeWriteData(model, args.data, 'create')
        const written = Object.keys(data)
        if (args.dryRun) {
          return { dryRun: true, model: model.name, data: serializeRow(model, data, written) }
        }
        const created = await inTransaction(options.client, async tx => {
          const row = await delegate(tx, model).create({
            data,
            select: selectOf(model.readableFields),
          })
          await options.writeAudit(tx, [
            audit(ctx, model, 'create', row[model.idField.name], written),
          ])
          return row
        })
        log(ctx, 'data_create', model.name, `id=${String(created[model.idField.name])}`)
        return { model: model.name, created: serializeRow(model, created, model.readableFields) }
      }),
  )

  registerStrictTool(
    server,
    'data_update',
    {
      description:
        'Superadmin data tools: update one row by id. dryRun returns the before and after values ' +
        "without saving, and warnings when the change points the row at another tenant's " +
        'record (allowed; check it is intended). Audited with the previous values.',
      inputSchema: schema<{ model: string; id: string | number; data: unknown; dryRun?: boolean }>(
        {
          model: modelArg(names),
          id: idArg,
          data: dataArg('Field values to change'),
          dryRun: dryRunArg,
        },
        ['model', 'id', 'data'],
      ),
      annotations: { destructiveHint: true, idempotentHint: true },
    },
    args =>
      run(ctx, 'data_update', async () => {
        const model = writableModel(ctx, args.model)
        const id = coerceId(model, args.id)
        const data = sanitizeWriteData(model, args.data, 'update')
        const changed = Object.keys(data)
        const fields = [model.idField.name, ...changed.filter(name => name !== model.idField.name)]
        const where = { [model.idField.name]: id }
        const notFound = () => new AdminDataAbort(`No ${model.name} with id ${String(args.id)}`)

        if (args.dryRun) {
          const before = await delegate(options.client, model).findUnique({
            where,
            select: selectOf([...new Set([...fields, ...tenantSelectFields(ctx.tenant, model)])]),
          })
          if (!before) throw notFound()
          const shown = serializeRow(model, before, fields)
          return {
            dryRun: true,
            model: model.name,
            before: shown,
            after: { ...shown, ...serializeRow(model, data, changed) },
            ...(await dryRunWarnings(ctx, model, [before], data)),
          }
        }
        const result = await inTransaction(options.client, async tx => {
          const rows = delegate(tx, model)
          const before = await rows.findUnique({ where, select: selectOf(fields) })
          if (!before) throw notFound()
          const after = await rows.update({ where, data, select: selectOf(fields) })
          await options.writeAudit(tx, [
            audit(ctx, model, 'update', id, changed, {
              before: serializeRow(model, before, changed),
            }),
          ])
          return { before, after }
        })
        log(ctx, 'data_update', model.name, `id=${String(id)} fields=${changed.join(',')}`)
        return {
          model: model.name,
          before: serializeRow(model, result.before, fields),
          after: serializeRow(model, result.after, fields),
        }
      }),
  )

  registerStrictTool(
    server,
    'data_delete',
    {
      description:
        'Superadmin data tools: delete one row by id. The result lists the rows the delete ' +
        'cascaded to or cleared in other models this catalog lists; models it hides can be ' +
        'affected too and are not shown. dryRun shows them without deleting. Audited.',
      inputSchema: schema<{ model: string; id: string | number; dryRun?: boolean }>(
        { model: modelArg(names), id: idArg, dryRun: dryRunArg },
        ['model', 'id'],
      ),
      annotations: { destructiveHint: true },
    },
    args =>
      run(ctx, 'data_delete', async () => {
        const model = writableModel(ctx, args.model)
        const id = coerceId(model, args.id)
        const where = { [model.idField.name]: id }
        const select = selectOf(model.readableFields)
        const notFound = () => new AdminDataAbort(`No ${model.name} with id ${String(args.id)}`)

        if (args.dryRun) {
          const before = await delegate(options.client, model).findUnique({ where, select })
          if (!before) throw notFound()
          return {
            dryRun: true,
            model: model.name,
            row: serializeRow(model, before, model.readableFields),
            cascades: await deleteImpact(ctx, options.client, model, [id]),
          }
        }
        const result = await inTransaction(options.client, async tx => {
          const rows = delegate(tx, model)
          const before = await rows.findUnique({ where, select })
          if (!before) throw notFound()
          const cascades = await deleteImpact(ctx, tx, model, [id])
          await rows.delete({ where, select: { [model.idField.name]: true } })
          const shown = serializeRow(model, before, model.readableFields)
          await options.writeAudit(tx, [audit(ctx, model, 'delete', id, [], { before: shown })])
          return { deleted: shown, cascades }
        })
        log(ctx, 'data_delete', model.name, `id=${String(id)}`)
        return { model: model.name, ...result }
      }),
  )
}

interface BulkArgs {
  model: string
  where: unknown
  data?: unknown
  dryRun?: boolean
  confirm?: string
}

const CONFIRM_FAILURES = {
  malformed: 'The confirm token is not valid; run the call with dryRun: true again',
  signature: 'The confirm token is not valid; run the call with dryRun: true again',
  expired: 'The confirm token has expired; run the call with dryRun: true again',
  mismatch:
    'The confirm token was issued for different arguments; send exactly the arguments of the dry run',
} as const

async function bulk(ctx: ToolContext, op: 'update_many' | 'delete_many', args: BulkArgs) {
  const { options, catalog } = ctx
  const model = writableModel(ctx, args.model)
  const dryRun = args.dryRun === true
  const hasConfirm = args.confirm !== undefined
  if (dryRun === hasConfirm) {
    throw new McpAdminDataInputError(
      'Call with dryRun: true first, then again with the same arguments and confirm set to the ' +
        'token it returned (not both, not neither)',
    )
  }
  if (!isPlainObject(args.where) || Object.keys(args.where).length === 0) {
    throw new McpAdminDataInputError('where is required and must not be empty')
  }
  const where = sanitizeWhere(catalog, model, args.where) as Record<string, unknown>
  const data = op === 'update_many' ? sanitizeWriteData(model, args.data, 'update') : undefined
  const changed = data ? Object.keys(data) : []
  const id = model.idField.name
  const fields = data ? [id, ...changed.filter(name => name !== id)] : model.readableFields
  const find = (source: object, extra: string[] = []) =>
    delegate(source, model).findMany({
      where,
      select: selectOf([...new Set([...fields, ...extra])]),
      orderBy: { [id]: 'asc' },
      take: catalog.limits.bulkRowCeiling + 1,
    })
  const ceilingRefusal = () =>
    new AdminDataAbort(
      `where matches more than ${catalog.limits.bulkRowCeiling} rows, the most one call may ` +
        'change; narrow it',
    )
  const expected = {
    op,
    model: model.name,
    where: canonicalHash(args.where),
    data: canonicalHash(op === 'update_many' ? args.data : null),
    userId: ctx.auth.userId,
    tokenId: ctx.auth.tokenId,
  }
  const tool = `data_${op}`

  if (dryRun) {
    const rows = await find(options.client, data ? tenantSelectFields(ctx.tenant, model) : [])
    if (rows.length > catalog.limits.bulkRowCeiling) throw ceilingRefusal()
    const ids = rows.map(row => row[id])
    log(ctx, tool, model.name, `dryRun rows=${rows.length}`)
    const sample = rows
      .slice(0, MCP_ADMIN_DATA_SAMPLE_SIZE)
      .map(row => serializeRow(model, row, fields))
    if (rows.length === 0)
      return { dryRun: true, model: model.name, count: 0, sample, confirm: null }
    const exp = Math.floor(ctx.now().getTime() / 1000) + catalog.limits.confirmTtlSeconds
    const claims: McpAdminConfirmClaims = {
      v: 1,
      ...expected,
      ids: idSetHash(ids),
      count: ids.length,
      exp,
    }
    return {
      dryRun: true,
      model: model.name,
      count: rows.length,
      sample,
      ...(data ? { changes: serializeRow(model, data, changed) } : {}),
      ...(data ? await dryRunWarnings(ctx, model, rows, data) : {}),
      ...(op === 'delete_many'
        ? { cascades: await deleteImpact(ctx, options.client, model, ids) }
        : {}),
      confirm: signConfirm(ctx.secret, claims),
      expiresAt: new Date(exp * 1000).toISOString(),
    }
  }

  const verified = verifyConfirm(
    ctx.secret,
    args.confirm,
    expected,
    Math.floor(ctx.now().getTime() / 1000),
  )
  if ('failure' in verified) throw new McpAdminDataInputError(CONFIRM_FAILURES[verified.failure])
  const { claims } = verified
  const batchId = randomUUID()

  const result = await inTransaction(
    options.client,
    async tx => {
      const rows = await find(tx)
      if (rows.length > catalog.limits.bulkRowCeiling) throw ceilingRefusal()
      const ids = rows.map(row => row[id])
      if (ids.length !== claims.count || idSetHash(ids) !== claims.ids) {
        throw new AdminDataAbort(
          `The matching rows changed since the dry run (${claims.count} then, ${ids.length} now); ` +
            'nothing was changed. Run dryRun again',
        )
      }
      const scoped = { AND: [where, { [id]: { in: ids } }] }
      const cascades = op === 'delete_many' ? await deleteImpact(ctx, tx, model, ids) : undefined
      const changedRows =
        op === 'update_many'
          ? await delegate(tx, model).updateMany({ where: scoped, data })
          : await delegate(tx, model).deleteMany({ where: scoped })
      if (changedRows.count !== ids.length) {
        throw new AdminDataAbort(
          `${changedRows.count} rows matched at write time, not ${ids.length}; rolled back`,
        )
      }
      await options.writeAudit(
        tx,
        rows.map(row =>
          audit(ctx, model, op, row[id], changed, {
            before: serializeRow(model, row, data ? changed : fields),
            batchId,
          }),
        ),
      )
      return { count: ids.length, cascades }
    },
    BULK_TRANSACTION,
  )
  log(ctx, tool, model.name, `rows=${result.count} batch=${batchId}`)
  return {
    model: model.name,
    count: result.count,
    batchId,
    ...(result.cascades ? { cascades: result.cascades } : {}),
  }
}

function registerBulkWriteTools(server: McpServer, ctx: ToolContext, names: string[]): void {
  const ceiling = ctx.catalog.limits.bulkRowCeiling
  const flow =
    `First call with dryRun: true: it returns the match count (at most ${ceiling}), a sample and a ` +
    `confirm token valid for ${ctx.catalog.limits.confirmTtlSeconds} seconds. Then call again with ` +
    'exactly the same arguments, without dryRun, and confirm set to that token. It fails if the ' +
    'matching rows changed in between. One transaction; one audit record per row, sharing a batchId.'
  const confirmArg = { type: 'string', description: 'The token from the dry run' }

  registerStrictTool(
    server,
    'data_update_many',
    {
      description:
        `Superadmin data tools: update every row matching where. ${flow} The dry run also ` +
        "warns when the change points rows at another tenant's record (allowed; check it is intended).",
      inputSchema: schema<BulkArgs>(
        {
          model: modelArg(names),
          where: { ...whereArg, minProperties: 1 },
          data: dataArg('Field values to set on every matching row'),
          dryRun: dryRunArg,
          confirm: confirmArg,
        },
        ['model', 'where', 'data'],
      ),
      annotations: { destructiveHint: true },
    },
    args => run(ctx, 'data_update_many', () => bulk(ctx, 'update_many', args)),
  )

  registerStrictTool(
    server,
    'data_delete_many',
    {
      description: `Superadmin data tools: delete every row matching where. ${flow}`,
      inputSchema: schema<BulkArgs>(
        {
          model: modelArg(names),
          where: { ...whereArg, minProperties: 1 },
          dryRun: dryRunArg,
          confirm: confirmArg,
        },
        ['model', 'where'],
      ),
      annotations: { destructiveHint: true },
    },
    args => run(ctx, 'data_delete_many', () => bulk(ctx, 'delete_many', args)),
  )
}

/**
 * The superadmin data tools, as a tool registrar: `data_models`, `data_list`, `data_get` and
 * `data_count` for a token with `admin:data`, and `data_create`, `data_update`, `data_delete`,
 * `data_update_many` and `data_delete_many` with `admin:data:write` as well. Registered only for a
 * platform superadmin acting user-wide through an API token (see {@link mcpAdminDataAccess}), and
 * each call checks `isPlatformSuperAdmin` again before touching the database.
 *
 * The tools read and write through the app's client directly, limited by the catalog built from
 * `models` (see {@link buildAdminDataCatalog}): hidden models are unreachable, redacted fields are
 * never returned, filtered or written, every read has an explicit `select`, and every write is
 * audited through `writeAudit` inside its own transaction.
 */
export function createMcpAdminDataTools(options: McpAdminDataOptions): McpToolRegistrar {
  const secret = confirmSecretBytes(options.confirmSecret)
  for (const name of ['isPlatformSuperAdmin', 'writeAudit'] as const) {
    if (typeof options[name] !== 'function') {
      throw new TypeError(`@nestledjs/mcp admin data: ${name} is required`)
    }
  }
  if (typeof options.client?.$transaction !== 'function') {
    throw new TypeError('@nestledjs/mcp admin data: client must be a Prisma client')
  }
  const catalog = buildAdminDataCatalog(options.models, options.policy, options.limits)
  const tenant = checkAdminDataTenant(options.policy?.tenant, options.models)
  const now = options.now ?? (() => new Date())
  const writable = [...catalog.models.values()]
    .filter(model => model.access === 'writable')
    .map(model => model.name)
    .sort(compareCodeUnits)

  return {
    register(server, auth) {
      const access = mcpAdminDataAccess(auth)
      if (access === 'none') return
      const ctx: ToolContext = {
        options,
        catalog,
        secret,
        now,
        auth: auth as McpAuthContext & { tokenId: string },
        tenant,
      }
      registerReadTools(server, ctx)
      if (access === 'write' && writable.length > 0) {
        registerSingleWriteTools(server, ctx, writable)
        registerBulkWriteTools(server, ctx, writable)
      }
    },
  }
}
