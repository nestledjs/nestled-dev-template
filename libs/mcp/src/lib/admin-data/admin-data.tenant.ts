import type { AdminDataCatalog, AdminDataModel } from './admin-data.catalog'
import type {
  McpAdminDataCrossTenantWarning,
  McpAdminDataTenant,
  McpDataModel,
} from './admin-data.types'

type Row = Record<string, unknown>

/** Reads rows of a model by a set of key values: the slice of a Prisma delegate this needs. */
export type AdminDataTenantReader = (
  model: AdminDataModel,
  where: Record<string, unknown>,
  select: Record<string, true>,
) => Promise<Row[]>

/**
 * The tenant setting, checked: two non-empty strings naming a model of the catalog and a scalar
 * field on at least one other model, or a TypeError naming the problem.
 */
export function checkAdminDataTenant(
  tenant: unknown,
  models: readonly McpDataModel[],
): McpAdminDataTenant | undefined {
  if (tenant === undefined) return undefined
  const value = tenant as Partial<McpAdminDataTenant> | null
  if (
    !value ||
    typeof value.model !== 'string' ||
    typeof value.field !== 'string' ||
    !value.model ||
    !value.field
  ) {
    throw new TypeError(
      '@nestledjs/mcp admin data: policy.tenant must be { model: string, field: string }',
    )
  }
  const { model, field } = value
  if (!models.some(m => m.name === model)) {
    throw new TypeError(
      `@nestledjs/mcp admin data: policy.tenant.model "${model}" is not a model of the catalog`,
    )
  }
  const holds = models.some(
    m =>
      m.name !== model &&
      m.fields.some(f => f.name === field && (f.kind === undefined || f.kind === 'scalar')),
  )
  if (!holds) {
    throw new TypeError(
      `@nestledjs/mcp admin data: policy.tenant.field "${field}" is not a scalar field on any ` +
        `model other than ${model}`,
    )
  }
  return { model, field }
}

/** The model's own tenant field, when it has a readable one (never on the tenant root). */
function ownTenantField(tenant: McpAdminDataTenant, model: AdminDataModel): string | undefined {
  if (model.name === tenant.model) return undefined
  const field = model.fields.get(tenant.field)
  return field?.readable ? field.name : undefined
}

/** The fields a dry run must also read for {@link crossTenantWarnings}: the row's tenant field. */
export function tenantSelectFields(
  tenant: McpAdminDataTenant | undefined,
  model: AdminDataModel,
): string[] {
  if (!tenant) return []
  if (model.name === tenant.model) return [model.idField.name]
  const own = ownTenantField(tenant, model)
  return own ? [own] : []
}

function key(value: unknown): string | null {
  if (value === null || value === undefined) return null
  return typeof value === 'bigint' ? value.toString() : String(value)
}

/** A changed field that can move a row to another tenant: where it points and how to look it up. */
interface Pointer {
  field: string
  /** The model it points into (the tenant root for a tenant field that is not a declared key). */
  target: AdminDataModel
  /** The target's field the key holds. */
  targetField: string
}

function pointerOf(
  catalog: AdminDataCatalog,
  tenant: McpAdminDataTenant,
  model: AdminDataModel,
  name: string,
): Pointer | null {
  const field = model.fields.get(name)
  if (!field) return null
  const relation = field.foreignKeyOf ? model.fields.get(field.foreignKeyOf)?.relation : undefined
  if (relation && relation.fromFields.length === 1) {
    const target = catalog.models.get(relation.target)
    const targetField = relation.toFields?.[0] ?? target?.idField.name
    if (target && targetField) return { field: name, target, targetField }
  }
  // A tenant field that is not a declared foreign key still holds a tenant root id: look it up
  // there, so an id with no record gives no warning. Without the root in the catalog, no warning.
  if (name === tenant.field && model.name !== tenant.model) {
    const root = catalog.models.get(tenant.model)
    if (root) return { field: name, target: root, targetField: root.idField.name }
  }
  return null
}

/**
 * The tenants of the records of `target` whose `targetField` is one of `values`, by that value.
 * One hop: a record whose model is neither the tenant root nor has the tenant field has none.
 */
async function tenantsOf(
  tenant: McpAdminDataTenant,
  target: AdminDataModel,
  targetField: string,
  values: unknown[],
  read: AdminDataTenantReader,
): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  const wanted = values.filter(value => key(value) !== null)
  if (wanted.length === 0) return out
  // Read even a root id, so a record that does not exist gives no tenant (and no warning).
  const isRoot = target.name === tenant.model
  const tenantField = isRoot ? target.idField.name : ownTenantField(tenant, target)
  const keyField = target.fields.get(targetField)
  if (!tenantField || !keyField?.readable) return out
  const rows = await read(
    target,
    { [targetField]: { in: [...new Set(wanted)] } },
    { [targetField]: true, [tenantField]: true },
  )
  for (const row of rows) {
    const from = key(row[targetField])
    const to = key(row[tenantField])
    if (from !== null && to !== null) out.set(from, to)
  }
  return out
}

/**
 * Warnings for an update dry run (0.5.0): for each changed foreign key, the rows whose tenant now
 * differs from the tenant of the record the new value points at. A row's tenant is its tenant
 * field, its own id on the tenant root, or else the tenant of the record the same foreign key
 * points at now. A null on either side (a global row, a cleared key, a record not found) is no
 * warning. `rows` must hold the changed fields and {@link tenantSelectFields}.
 */
export async function crossTenantWarnings(
  catalog: AdminDataCatalog,
  tenant: McpAdminDataTenant | undefined,
  model: AdminDataModel,
  rows: Row[],
  data: Row,
  read: AdminDataTenantReader,
): Promise<McpAdminDataCrossTenantWarning[]> {
  if (!tenant || rows.length === 0) return []
  const warnings: McpAdminDataCrossTenantWarning[] = []
  const own = ownTenantField(tenant, model)
  const isRoot = model.name === tenant.model

  for (const name of Object.keys(data)) {
    const pointer = pointerOf(catalog, tenant, model, name)
    const next = key(data[name])
    if (!pointer || next === null) continue

    const found = await tenantsOf(tenant, pointer.target, pointer.targetField, [data[name]], read)
    const newTenant = found.get(next)
    if (newTenant === undefined) continue

    // Rows with no tenant of their own take it from the record this key points at now.
    let viaOld = new Map<string, string>()
    if (!own && !isRoot) {
      viaOld = await tenantsOf(
        tenant,
        pointer.target,
        pointer.targetField,
        rows.map(row => row[name]),
        read,
      )
    }
    // When the same update also sets the row's tenant field, another key is checked against the
    // tenant the row moves to: moving a row and its links together warns once, on the tenant field.
    const movesTo = own && name !== own && own in data ? key(data[own]) : undefined
    const counts = new Map<string, number>()
    for (const row of rows) {
      let oldTenant: string | null
      if (isRoot) oldTenant = key(row[model.idField.name])
      else if (movesTo !== undefined) oldTenant = movesTo
      else if (own) oldTenant = key(row[own])
      else oldTenant = viaOld.get(key(row[name]) ?? '') ?? null
      if (oldTenant === null || oldTenant === newTenant) continue
      counts.set(oldTenant, (counts.get(oldTenant) ?? 0) + 1)
    }
    for (const [oldTenant, count] of counts) {
      warnings.push({
        kind: 'cross-tenant',
        field: name,
        oldTenant,
        newTenant,
        rows: count,
        message:
          `${model.name}.${name} would point ${count === 1 ? 'a row' : `${count} rows`} of ` +
          `${tenant.model} ${oldTenant} at a record of ${tenant.model} ${newTenant}. ` +
          'Allowed, but check that this cross-tenant link is intended.',
      })
    }
  }
  return warnings
}
