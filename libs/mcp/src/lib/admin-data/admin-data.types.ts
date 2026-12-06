/**
 * The shapes the superadmin data tools take from the app. Structural, so the package imports no
 * app code: the template's generated `DATABASE_MODELS` (from `@nestledjs/generators`) satisfies
 * {@link McpDataModel} as it is, and its Prisma client satisfies {@link McpAdminDataClient}.
 */

/** One field of a model, as the generator's `DatabaseField` describes it. */
export interface McpDataField {
  name: string
  /** `scalar`, `enum`, `object` (a relation) or `unsupported`. */
  kind?: string
  /** The scalar type (`String`, `Int`, `DateTime`, `Json`, ...), enum name, or related model. */
  type: string
  isOptional?: boolean
  isId?: boolean
  isUnique?: boolean
  isList?: boolean
  /** Prisma's flag: set on foreign-key scalars, and by the generator on `@crudReadOnly` fields. */
  isReadOnly?: boolean
  /** The generator's `/// @crudReadOnly`: never written through generic CRUD, nor by these tools. */
  isCrudReadOnly?: boolean
  hasDefaultValue?: boolean
  relationName?: string
  relationFromFields?: string[]
  relationToFields?: string[]
  relationOnDelete?: string
  isGenerated?: boolean
  isUpdatedAt?: boolean
}

/**
 * One model, as the generator's `DatabaseModel` describes it. The catalog must already leave out
 * what generic CRUD may never see: the generator drops `/// @skipCrud` models and
 * `/// @graphqlOmit` fields, and the tools never read or write a column the catalog does not list.
 */
export interface McpDataModel {
  name: string
  fields: McpDataField[]
  /** The Prisma client property for the model (`apiToken` for `ApiToken`). */
  modelPropertyName: string
}

/** What the app may add to the package's non-removable defaults. */
export interface McpAdminDataPolicy {
  /** Models the tools never show, read or write (in addition to the defaults). */
  hiddenModels?: string[]
  /** Models the tools may read but never write (in addition to the defaults). */
  readOnlyModels?: string[]
  /**
   * Fields never returned, filtered or written: `Model.field`, or `*.field` for every model. In
   * addition to the default name pattern.
   */
  redactFields?: string[]
  /**
   * Fields the default name pattern redacts that are not secret in this app, as `Model.field`
   * (exact, no wildcard). Lifts only the name pattern: a field in `redactFields` stays redacted.
   */
  unredactFields?: string[]
  /**
   * 0.5.0: the app's tenant, for the cross-tenant warning in `data_update` and `data_update_many`
   * dry runs. Without it there is no warning. Nothing is refused either way.
   */
  tenant?: McpAdminDataTenant
}

/**
 * Where a row's tenant is: the tenant root model, whose rows are their own tenant, and the scalar
 * that holds the tenant id on the models under it. `{ model: 'Organization', field:
 * 'organizationId' }` in an app whose rows belong to organizations.
 */
export interface McpAdminDataTenant {
  /** The tenant root model (`Organization`). A row of it is its own tenant. */
  model: string
  /** The scalar holding a row's tenant id on the other models (`organizationId`). */
  field: string
}

/**
 * A dry run's warning (0.5.0) that an update re-points rows at a record of another tenant. Only a
 * warning: the confirmed write goes ahead.
 */
export interface McpAdminDataCrossTenantWarning {
  kind: 'cross-tenant'
  /** The foreign key (or tenant field) the update changes. */
  field: string
  /** The rows' tenant now. */
  oldTenant: string
  /** The tenant of the record the field would point at. */
  newTenant: string
  /** How many of the matched rows this applies to. */
  rows: number
  message: string
}

/** Limits on what one call may do. Each may only be lowered, except `bulkRowCeiling`. */
export interface McpAdminDataLimits {
  /** Rows one `data_list` returns at most (default and ceiling 100). */
  maxTake?: number
  /** Rows one bulk call may change (default 1000, at most 10000). */
  bulkRowCeiling?: number
  /** A model with more readable scalar fields than this needs `select` (default and ceiling 30). */
  wideModelFields?: number
  /** How long a bulk dry run's confirm token is good for (default and ceiling 300 seconds). */
  confirmTtlSeconds?: number
  /** Relation hops one `where` may take (default and ceiling 3). */
  maxRelationHops?: number
  /** Keys and values one `where` may hold altogether (default and ceiling 200). */
  maxWhereNodes?: number
}

/** The limits in force, after defaults and clamping. */
export type McpAdminDataResolvedLimits = Required<McpAdminDataLimits>

/** A write the tools made, handed to `writeAudit` inside the write's own transaction. */
export interface McpAdminAuditRecord {
  operation: 'create' | 'update' | 'delete' | 'update_many' | 'delete_many'
  /** The model name (`User`). */
  model: string
  /** The written row's id, as a string. */
  recordId: string
  /** The platform superadmin the token belongs to. */
  userId: string
  /** The API token the call was made with. */
  tokenId: string
  /** The fields written (none for a delete). Names only: never redacted values. */
  fields: string[]
  /**
   * The row's readable values before the write (the changed fields for an update, every readable
   * field for a delete), so it can be reversed. Never holds a redacted field.
   */
  before?: Record<string, unknown>
  /** Shared by every record of one bulk call. */
  batchId?: string
}

/** Minimal logger: one line per read, and warnings. */
export interface McpAdminDataLogger {
  log(message: string): void
  warn?(message: string): void
}

/**
 * The app's database client: Prisma (or anything shaped like it). Model delegates are read by
 * `modelPropertyName`, on the client for reads and on the transaction client for writes.
 */
export interface McpAdminDataClient {
  $transaction<R>(
    fn: (tx: object) => Promise<R>,
    options?: { maxWait?: number; timeout?: number; isolationLevel?: 'Serializable' },
  ): Promise<R>
}

/** The options of {@link createMcpAdminDataTools}. */
export interface McpAdminDataOptions {
  /** The model catalog (the generator's `DATABASE_MODELS`). */
  models: readonly McpDataModel[]
  /** The app's Prisma client. */
  client: McpAdminDataClient
  /**
   * Whether the user is a platform superadmin right now, read fresh from the database on every
   * call (and false for a deactivated account). A false or a throw ends the call before any query.
   */
  isPlatformSuperAdmin(userId: string): Promise<boolean>
  /**
   * Persist audit records, inside the write's transaction (`tx`). A throw rolls the write back.
   */
  writeAudit(tx: object, records: McpAdminAuditRecord[]): Promise<void>
  /** At least 32 bytes; signs bulk confirm tokens. Derive it from an app secret. */
  confirmSecret: string | Buffer
  policy?: McpAdminDataPolicy
  limits?: McpAdminDataLimits
  logger?: McpAdminDataLogger
  /** For tests: the clock. */
  now?: () => Date
}
