import { isSafeKey, type AdminDataField, type AdminDataModel } from './admin-data.catalog'
import { McpAdminDataInputError, isPlainObject } from './admin-data.where'

/** The most fields one `select` may name. */
export const MCP_ADMIN_DATA_MAX_SELECT = 100
/** The most `orderBy` entries one call may give. */
export const MCP_ADMIN_DATA_MAX_ORDER_BY = 3
/** The largest `data` accepted, in UTF-8 bytes of its JSON. */
export const MCP_ADMIN_DATA_MAX_DATA_BYTES = 64 * 1024
/** The longest string id accepted. */
const MAX_ID_LENGTH = 200

function refuse(message: string): never {
  throw new McpAdminDataInputError(message)
}

/**
 * The fields a read returns: `select` checked against the model (readable scalar or enum fields
 * only; redacted, relation and unknown names refused), or every readable field when `select` is
 * omitted, which a wide model refuses. The id is always included.
 */
export function sanitizeSelect(model: AdminDataModel, select: unknown): string[] {
  if (select === undefined) {
    if (model.wide) {
      refuse(
        `${model.name} has ${model.readableFields.length} readable fields; pass select ` +
          `(at most ${MCP_ADMIN_DATA_MAX_SELECT} field names)`,
      )
    }
    return [...model.readableFields]
  }
  if (!Array.isArray(select) || select.length === 0) refuse('select must list field names')
  if (select.length > MCP_ADMIN_DATA_MAX_SELECT) {
    refuse(`select may name at most ${MCP_ADMIN_DATA_MAX_SELECT} fields`)
  }
  const names = new Set<string>([model.idField.name])
  for (const name of select) {
    if (typeof name !== 'string' || !isSafeKey(name)) refuse('select must list field names')
    const field = model.fields.get(name)
    if (!field) refuse(`select: ${model.name} has no field "${name}"`)
    if (field.redacted) refuse(`select: ${model.name}.${name} is redacted`)
    if (field.kind === 'object') refuse(`select: ${name} is a relation; select its foreign key`)
    if (!field.readable) refuse(`select: ${model.name}.${name} cannot be read`)
    names.add(name)
  }
  return [...names]
}

/** A Prisma `select` of exactly these fields. */
export function selectOf(fields: readonly string[]): Record<string, true> {
  const out: Record<string, true> = {}
  for (const field of fields) out[field] = true
  return out
}

/**
 * Prisma `orderBy` entries from `orderBy` (each `{ field: 'asc' | 'desc' }`, a filterable scalar),
 * with the id last as a tie-breaker so cursors page stably.
 */
export function sanitizeOrderBy(
  model: AdminDataModel,
  orderBy: unknown,
): Record<string, 'asc' | 'desc'>[] {
  const out: Record<string, 'asc' | 'desc'>[] = []
  if (orderBy !== undefined) {
    if (!Array.isArray(orderBy)) refuse('orderBy must be an array of { field: "asc" | "desc" }')
    if (orderBy.length > MCP_ADMIN_DATA_MAX_ORDER_BY) {
      refuse(`orderBy may have at most ${MCP_ADMIN_DATA_MAX_ORDER_BY} entries`)
    }
    for (const entry of orderBy) {
      const keys = isPlainObject(entry) ? Object.keys(entry) : []
      if (keys.length !== 1) refuse('each orderBy entry is { field: "asc" | "desc" }')
      const name = keys[0]
      const direction = (entry as Record<string, unknown>)[name]
      const field = isSafeKey(name) ? model.fields.get(name) : undefined
      if (!field || field.kind === 'object' || !field.filterable || field.isList) {
        refuse(`orderBy: ${model.name}.${name} cannot be sorted on`)
      }
      if (direction !== 'asc' && direction !== 'desc') refuse(`orderBy.${name} must be asc or desc`)
      out.push({ [name]: direction })
    }
  }
  const id = model.idField.name
  if (!out.some(entry => id in entry)) out.push({ [id]: 'asc' })
  return out
}

/** The id value Prisma takes for the model's id field. */
export function coerceId(model: AdminDataModel, id: unknown): string | number | bigint {
  const type = model.idField.type
  if (type === 'String') {
    if (typeof id !== 'string' || id.length === 0 || id.length > MAX_ID_LENGTH) {
      refuse(`id must be a non-empty string of at most ${MAX_ID_LENGTH} characters`)
    }
    return id
  }
  if (type === 'Int') {
    const n = typeof id === 'string' && /^-?\d+$/.test(id) ? Number(id) : id
    if (typeof n !== 'number' || !Number.isSafeInteger(n)) refuse('id must be an integer')
    return n
  }
  if (type === 'BigInt') {
    if (
      (typeof id === 'string' && /^-?\d+$/.test(id)) ||
      (typeof id === 'number' && Number.isSafeInteger(id))
    ) {
      return BigInt(id)
    }
    refuse('id must be an integer')
  }
  refuse(`${model.name} has a ${type} id, which the tools do not address`)
}

const INTEGER = /^-?\d+$/
const DECIMAL = /^-?\d+(\.\d+)?([eE][-+]?\d+)?$/

function scalarValue(field: AdminDataField, value: unknown, at: string): unknown {
  if (field.kind === 'enum') {
    if (typeof value !== 'string') refuse(`${at} must be one of the ${field.type} values`)
    return value
  }
  switch (field.type) {
    case 'String':
      if (typeof value !== 'string') refuse(`${at} must be a string`)
      return value
    case 'Boolean':
      if (typeof value !== 'boolean') refuse(`${at} must be true or false`)
      return value
    case 'Int':
      if (typeof value !== 'number' || !Number.isSafeInteger(value))
        refuse(`${at} must be an integer`)
      return value
    case 'Float':
      if (typeof value !== 'number' || !Number.isFinite(value)) refuse(`${at} must be a number`)
      return value
    case 'BigInt':
      if (
        (typeof value === 'string' && INTEGER.test(value)) ||
        (typeof value === 'number' && Number.isSafeInteger(value))
      ) {
        return BigInt(value)
      }
      return refuse(`${at} must be an integer (a string for large values)`)
    case 'Decimal':
      if (
        (typeof value === 'string' && DECIMAL.test(value)) ||
        (typeof value === 'number' && Number.isFinite(value))
      ) {
        return String(value)
      }
      return refuse(`${at} must be a decimal number (a string keeps precision)`)
    case 'DateTime': {
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        refuse(`${at} must be an ISO 8601 date-time string`)
      }
      return new Date(value)
    }
    case 'Bytes':
      if (typeof value !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
        refuse(`${at} must be base64`)
      }
      return Buffer.from(value, 'base64')
    case 'Json':
      if (value === null) refuse(`${at}: a JSON null cannot be written; use a JSON value`)
      return JSON.parse(JSON.stringify(value)) as unknown
    default:
      return refuse(`${at}: ${field.type} fields cannot be written by the tools`)
  }
}

function writeRefusal(
  model: AdminDataModel,
  field: AdminDataField | undefined,
  name: string,
): string {
  if (!field) return `data: ${model.name} has no field "${name}" the tools can write`
  if (field.redacted) return `data: ${model.name}.${name} is redacted and cannot be written`
  if (field.kind === 'object') {
    return `data: ${name} is a relation; set its foreign key field instead`
  }
  if (model.access === 'read-only') return `data: ${model.name} is read-only`
  if (field.isId) return `data: the id cannot be changed`
  return `data: ${model.name}.${name} cannot be written`
}

/**
 * Prisma `data` for a create or update, built afresh from `data`: writable scalar and enum fields
 * only (foreign keys included, relation objects never), each value checked against its type.
 * Never the id on update, never a redacted, `@crudReadOnly`, `updatedAt` or generated field.
 */
export function sanitizeWriteData(
  model: AdminDataModel,
  data: unknown,
  mode: 'create' | 'update',
): Record<string, unknown> {
  if (!isPlainObject(data)) refuse('data must be an object')
  const keys = Object.keys(data)
  if (keys.length === 0) refuse('data must name at least one field')
  if (Buffer.byteLength(JSON.stringify(data), 'utf8') > MCP_ADMIN_DATA_MAX_DATA_BYTES) {
    refuse(`data may be at most ${MCP_ADMIN_DATA_MAX_DATA_BYTES} bytes`)
  }
  const out: Record<string, unknown> = {}
  for (const name of keys) {
    const field = isSafeKey(name) ? model.fields.get(name) : undefined
    const writable = mode === 'create' ? field?.writableOnCreate : field?.writableOnUpdate
    if (!field || !writable) refuse(writeRefusal(model, field, name))
    const value = data[name]
    const at = `data.${name}`
    if (value === null && field.type !== 'Json') {
      if (!field.isOptional || field.isList) refuse(`${at} is required and cannot be null`)
      out[name] = null
    } else if (field.isList) {
      if (!Array.isArray(value)) refuse(`${at} must be an array`)
      out[name] = value.map((item, i) => scalarValue(field, item, `${at}[${i}]`))
    } else {
      out[name] = scalarValue(field, value, at)
    }
  }
  return out
}

function serializeValue(field: AdminDataField | undefined, value: unknown): unknown {
  if (value === null || value === undefined) return value ?? null
  if (Array.isArray(value)) return value.map(item => serializeValue(field, item))
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (value instanceof Uint8Array) return Buffer.from(value).toString('base64')
  if (field?.type === 'Decimal') return String(value)
  return value
}

/**
 * A row as JSON can carry it, with only the given fields: BigInt and Decimal as strings, Bytes as
 * base64, dates as ISO strings.
 */
export function serializeRow(
  model: AdminDataModel,
  row: unknown,
  fields: readonly string[],
): Record<string, unknown> {
  const source = (row ?? {}) as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const name of fields) {
    if (name in source) out[name] = serializeValue(model.fields.get(name), source[name])
  }
  return out
}
