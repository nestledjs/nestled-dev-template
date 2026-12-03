import {
  isSafeKey,
  type AdminDataCatalog,
  type AdminDataField,
  type AdminDataModel,
} from './admin-data.catalog'

/** A tool argument the data tools refuse; its message is returned to the caller as is. */
export class McpAdminDataInputError extends Error {
  override readonly name = 'McpAdminDataInputError'
}

/** The largest `where` accepted, in UTF-8 bytes of its JSON. */
export const MCP_ADMIN_DATA_MAX_WHERE_BYTES = 16 * 1024
/** The most values one `in`, `notIn`, `hasSome` or `hasEvery` may list. */
export const MCP_ADMIN_DATA_MAX_LIST_VALUES = 500

const LOGICAL = new Set(['AND', 'OR', 'NOT'])
const TO_MANY = new Set(['some', 'every', 'none'])
const TO_ONE = new Set(['is', 'isNot'])
const STRING_OPS = new Set(['contains', 'startsWith', 'endsWith', 'mode'])
const LIST_OPS = new Set(['has', 'hasSome', 'hasEvery', 'isEmpty'])
const COMPARE_OPS = new Set(['lt', 'lte', 'gt', 'gte'])
const SCALAR_OPS = new Set([
  'equals',
  'not',
  'in',
  'notIn',
  ...COMPARE_OPS,
  ...STRING_OPS,
  ...LIST_OPS,
])

type JsonObject = Record<string, unknown>

export function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function refuse(message: string): never {
  throw new McpAdminDataInputError(message)
}

function isLiteral(value: unknown): boolean {
  return (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

interface WalkState {
  nodes: number
  maxNodes: number
  maxHops: number
}

function count(state: WalkState, n = 1): void {
  state.nodes += n
  if (state.nodes > state.maxNodes) {
    refuse(`where is too large: at most ${state.maxNodes} keys and values`)
  }
}

function checkKey(key: string, at: string): void {
  if (!isSafeKey(key)) refuse(`${at}: "${key}" is not allowed`)
}

function literalList(value: unknown, at: string, state: WalkState): unknown[] {
  if (!Array.isArray(value)) refuse(`${at} must be an array`)
  if (value.length > MCP_ADMIN_DATA_MAX_LIST_VALUES) {
    refuse(`${at} may list at most ${MCP_ADMIN_DATA_MAX_LIST_VALUES} values`)
  }
  count(state, value.length)
  if (!value.every(item => isLiteral(item) && item !== null)) {
    refuse(`${at} must list strings, numbers or booleans`)
  }
  return [...value]
}

function literal(value: unknown, at: string): unknown {
  if (!isLiteral(value)) refuse(`${at} must be a string, number, boolean or null`)
  return value
}

function scalarOperators(
  field: AdminDataField,
  input: JsonObject,
  at: string,
  state: WalkState,
  inNot = false,
): JsonObject {
  const keys = Object.keys(input)
  if (keys.length === 0) refuse(`${at} must not be empty`)
  const out: JsonObject = {}
  for (const op of keys) {
    checkKey(op, at)
    count(state)
    const value = input[op]
    const here = `${at}.${op}`
    if (!SCALAR_OPS.has(op)) refuse(`${here}: unknown filter operator`)
    if (STRING_OPS.has(op) && (field.type !== 'String' || field.isList)) {
      refuse(`${here} applies to text fields only`)
    }
    if (LIST_OPS.has(op) && !field.isList) refuse(`${here} applies to list fields only`)
    if ((op === 'in' || op === 'notIn') && field.isList) {
      refuse(`${here} does not apply to a list field`)
    }
    if (COMPARE_OPS.has(op) && (field.type === 'Boolean' || field.isList)) {
      refuse(`${here} does not apply to this field`)
    }
    switch (op) {
      case 'mode':
        if (value !== 'insensitive' && value !== 'default') {
          refuse(`${here} must be "insensitive" or "default"`)
        }
        out[op] = value
        break
      case 'in':
      case 'notIn':
      case 'hasSome':
      case 'hasEvery':
        out[op] = literalList(value, here, state)
        break
      case 'isEmpty':
        if (typeof value !== 'boolean') refuse(`${here} must be true or false`)
        out[op] = value
        break
      case 'equals':
        out[op] =
          field.isList && Array.isArray(value)
            ? literalList(value, here, state)
            : literal(value, here)
        break
      case 'not':
        if (isPlainObject(value)) {
          if (inNot) refuse(`${here}: "not" may not nest`)
          out[op] = scalarOperators(field, value, here, state, true)
        } else {
          out[op] = literal(value, here)
        }
        break
      default:
        out[op] = literal(value, here)
    }
  }
  return out
}

function nestedWhere(
  catalog: AdminDataCatalog,
  field: AdminDataField,
  value: unknown,
  at: string,
  hops: number,
  state: WalkState,
): unknown {
  const relation = field.relation
  const target = relation ? catalog.models.get(relation.target) : undefined
  if (!relation || !target || !field.filterable) {
    refuse(`${at}: filtering through this relation is not allowed`)
  }
  if (hops + 1 > state.maxHops) {
    refuse(`${at}: where may follow at most ${state.maxHops} relations`)
  }
  if (relation.toMany) {
    if (!isPlainObject(value)) refuse(`${at} takes { some | every | none: {...} }`)
    const keys = Object.keys(value)
    if (keys.length === 0) refuse(`${at} must not be empty`)
    const out: JsonObject = {}
    for (const key of keys) {
      checkKey(key, at)
      count(state)
      if (!TO_MANY.has(key)) refuse(`${at}.${key}: a list relation takes some, every or none`)
      out[key] = walk(catalog, target, value[key], `${at}.${key}`, hops + 1, state, true)
    }
    return out
  }
  if (value === null) return null
  if (!isPlainObject(value)) refuse(`${at} takes null, { is | isNot: ... } or a filter`)
  const keys = Object.keys(value)
  if (keys.length > 0 && keys.every(key => TO_ONE.has(key))) {
    const out: JsonObject = {}
    for (const key of keys) {
      count(state)
      const inner = value[key]
      out[key] =
        inner === null ? null : walk(catalog, target, inner, `${at}.${key}`, hops + 1, state, true)
    }
    return out
  }
  return walk(catalog, target, value, at, hops + 1, state, false)
}

function walk(
  catalog: AdminDataCatalog,
  model: AdminDataModel,
  input: unknown,
  at: string,
  hops: number,
  state: WalkState,
  allowEmpty: boolean,
): JsonObject {
  if (!isPlainObject(input)) refuse(`${at} must be an object`)
  const keys = Object.keys(input)
  if (keys.length === 0 && !allowEmpty) refuse(`${at} must not be empty`)
  const out: JsonObject = {}
  for (const key of keys) {
    checkKey(key, at)
    count(state)
    const value = input[key]
    const here = `${at}.${key}`
    if (LOGICAL.has(key)) {
      if (Array.isArray(value)) {
        if (value.length === 0) refuse(`${here} must not be empty`)
        count(state, value.length)
        out[key] = value.map((item, i) =>
          walk(catalog, model, item, `${here}[${i}]`, hops, state, false),
        )
      } else {
        out[key] = walk(catalog, model, value, here, hops, state, false)
      }
      continue
    }
    const field = model.fields.get(key)
    if (!field) refuse(`${here}: ${model.name} has no field "${key}" the tools can filter on`)
    if (field.redacted) refuse(`${here}: ${model.name}.${key} is redacted`)
    if (field.kind === 'object') {
      out[key] = nestedWhere(catalog, field, value, here, hops, state)
      continue
    }
    if (!field.filterable) refuse(`${here}: ${model.name}.${key} cannot be filtered on`)
    out[key] = isPlainObject(value)
      ? scalarOperators(field, value, here, state)
      : field.isList
        ? refuse(
            `${here}: a list field takes an operator (has, hasSome, hasEvery, isEmpty, equals)`,
          )
        : literal(value, here)
  }
  return out
}

/**
 * A Prisma `where` built afresh from the accepted parts of `where`, or a refusal
 * ({@link McpAdminDataInputError}) naming the first part that is not accepted.
 *
 * Accepted: `AND`/`OR`/`NOT` (an object or a non-empty array, same model); a readable,
 * non-redacted, non-Json scalar with a literal, `null` or an operator object (`equals not in notIn
 * lt lte gt gte contains startsWith endsWith mode has hasSome hasEvery isEmpty`, `in`-style lists
 * up to 500 values); a to-one relation with `null`, `{ is }`, `{ isNot }` or a filter of its model;
 * a list relation with `some`, `every` or `none`. Relations only into visible models, at most
 * `maxRelationHops` deep, and at most `maxWhereNodes` keys and values and 16 KB altogether.
 * Unknown keys, prototype keys, redacted fields, Json and Bytes fields, `_count`, `_relevance`
 * and `search` are refused. Nothing from the input is passed through by reference.
 */
export function sanitizeWhere(
  catalog: AdminDataCatalog,
  model: AdminDataModel,
  where: unknown,
): JsonObject | undefined {
  if (where === undefined) return undefined
  if (!isPlainObject(where)) refuse('where must be an object')
  if (Buffer.byteLength(JSON.stringify(where), 'utf8') > MCP_ADMIN_DATA_MAX_WHERE_BYTES) {
    refuse(`where may be at most ${MCP_ADMIN_DATA_MAX_WHERE_BYTES} bytes`)
  }
  const state: WalkState = {
    nodes: 0,
    maxNodes: catalog.limits.maxWhereNodes,
    maxHops: catalog.limits.maxRelationHops,
  }
  return walk(catalog, model, where, 'where', 0, state, true)
}
