import type {
  McpAdminDataLimits,
  McpAdminDataPolicy,
  McpAdminDataResolvedLimits,
  McpDataField,
  McpDataModel,
} from './admin-data.types'

/**
 * Models the data tools never show, read or write, whatever the app's policy says. Credentials,
 * sessions, OAuth state and the platform role grants. A trailing `*` matches a name prefix.
 */
export const MCP_ADMIN_DATA_HIDDEN_MODELS: readonly string[] = Object.freeze([
  'UserSession',
  'Session',
  'PasswordHistory',
  'McpOAuthClient',
  'McpOAuthCode',
  'McpOAuthPendingAuthorization',
  'PlatformRole*',
  'PlatformPermission',
])

/**
 * Models the data tools may read but never write, whatever the app's policy says: credentials and
 * auth history, and the tables a sign-in, reset, invitation or verification flow looks a person up
 * by. Writing `Email` would let a token add an address to any account (a superadmin's) and take it
 * over through a password reset or an OAuth sign-in matched by email; writing `Invite` would
 * redirect a pending invitation (its email, organization, role) so the next resend delivers access
 * to someone else.
 */
export const MCP_ADMIN_DATA_READ_ONLY_MODELS: readonly string[] = Object.freeze([
  'ApiToken',
  'AuditLog',
  'OAuthAccount',
  'SecurityEvent',
  'LoginAttempt',
  'Email',
  'Invite',
])

/**
 * The 0.4 substring pattern. No longer used by the catalog, which matches whole words since 0.5.0
 * (see {@link isMcpAdminDataRedactedFieldName}): as a substring, `otp` matched `doNotPublish` and
 * `hash` matched `hasHeadphones`.
 *
 * @deprecated Use {@link isMcpAdminDataRedactedFieldName}.
 */
export const MCP_ADMIN_DATA_REDACTED_FIELD_PATTERN =
  /(password|passwd|secret|token|hash|salt|recovery|otp|api_?key|private_?key|credential)/i

/**
 * Inside any one word (never across a camelCase, acronym, digit, `_` or `-` boundary), these make a
 * field name secret wherever they stand: `passwordHash`, `stripesecretkey`, `credentialsjson`.
 */
const SECRET_WITHIN_WORD = [
  'password',
  'passwd',
  'secret',
  'credential',
  'recovery',
  'apikey',
  'privatekey',
]

/** These make it secret at the start or end of a word: `otpauthUrl`, `totp`, `saltvalue`. */
const SECRET_WORD_EDGES = ['otp', 'hash', 'salt']

/** Ordinary words that begin or end with one of {@link SECRET_WORD_EDGES}. */
const ORDINARY_WORDS = new Set([
  'basalt',
  'basalts',
  'hashtag',
  'hashtags',
  'footprint',
  'footprints',
  'saltwater',
])

/** Two words that together make a field name secret (`apiKey`, `private_key`). */
const SECRET_PAIRS = new Set(['api key', 'api keys', 'private key', 'private keys'])

/**
 * `token` is the one secret word that also names facts about tokens. As a word of its own and
 * followed by one of these it is metadata (`tokenTtlHours`, `apiTokensCount`, `tokenExpiresAt`),
 * not the token. Not `id` or `version`: a token row's id or a revocation counter stays redacted.
 */
const TOKEN_METADATA = new Set([
  'count',
  'counts',
  'ttl',
  'expires',
  'expiry',
  'expiration',
  'expired',
  'lifetime',
  'type',
  'kind',
  'status',
  'limit',
  'max',
  'min',
  'issued',
  'used',
  'revoked',
  'created',
])

/**
 * A field name split into lowercase words at camelCase boundaries, acronyms, digits, `_` and `-`:
 * `twoFactorSecret` is `two factor secret`, `APIKey` is `api key`, `refresh_token` is
 * `refresh token`.
 */
export function adminDataFieldWords(name: string): string[] {
  return (name.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g) ?? []).map(word => word.toLowerCase())
}

/**
 * Whether the default rule redacts a field by its name (0.5.0). The name is split into words
 * ({@link adminDataFieldWords}), and it is secret when
 * - a word contains `password`, `passwd`, `secret`, `credential`, `recovery`, `apikey` or
 *   `privatekey` (`passwordHash`, `stripesecretkey`, `recoverycodes`);
 * - a word starts or ends with `otp`, `hash` or `salt` (`otpauthUrl`, `totpSecret`, `saltvalue`),
 *   except a few ordinary words (`basalt`, `hashtag`, `saltwater`, `footprint`);
 * - two words make `api key` or `private key` (`apiKey`, `private_key`);
 * - a word contains `token`, except the word `token` or `tokens` followed by a metadata word
 *   (`count`, `ttl`, `expires`, `type`, `status`, ...): `refreshToken`, `tokenvalue`, `tokenId`
 *   are secret, `tokenTtlHours` and `apiTokensCount` are not.
 *
 * Matches never span a word boundary, so `doNotPublish` (n-o-t-p) and `hasHeadphones` (h-a-s-h)
 * are not secret.
 */
export function isMcpAdminDataRedactedFieldName(name: string): boolean {
  const words = adminDataFieldWords(name)
  return words.some((word, i) => {
    if (ORDINARY_WORDS.has(word)) return false
    if (i + 1 < words.length && SECRET_PAIRS.has(`${word} ${words[i + 1]}`)) return true
    if (word === 'token' || word === 'tokens') {
      return i + 1 >= words.length || !TOKEN_METADATA.has(words[i + 1])
    }
    if (word.includes('token')) return true
    if (SECRET_WITHIN_WORD.some(part => word.includes(part))) return true
    return SECRET_WORD_EDGES.some(edge => word.startsWith(edge) || word.endsWith(edge))
  })
}

/** Fields never written, on any model. */
const NEVER_WRITTEN_FIELDS = new Set(['updatedAt'])

export const MCP_ADMIN_DATA_DEFAULT_LIMITS: McpAdminDataResolvedLimits = Object.freeze({
  maxTake: 100,
  bulkRowCeiling: 1000,
  wideModelFields: 30,
  confirmTtlSeconds: 300,
  maxRelationHops: 3,
  maxWhereNodes: 200,
})

/** The ceiling `bulkRowCeiling` may be raised to. */
export const MCP_ADMIN_DATA_MAX_BULK_ROW_CEILING = 10_000

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const PROPERTY_NAME = /^[A-Za-z_$][\w$]*$/

/** Whether `key` may name a property on an object the tools build (never a prototype key). */
export function isSafeKey(key: string): boolean {
  return !UNSAFE_KEYS.has(key)
}

/** A relation field's link to another model. */
export interface AdminDataRelation {
  target: string
  toMany: boolean
  /** The scalars on THIS model holding the key (empty on the side without the foreign key). */
  fromFields: string[]
  /** 0.5.0: the target's fields the key holds (its id when the schema does not say). */
  toFields?: string[]
  onDelete?: string
}

/** One field as the tools treat it. */
export interface AdminDataField {
  name: string
  type: string
  kind: 'scalar' | 'enum' | 'object' | 'unsupported'
  isList: boolean
  isOptional: boolean
  isId: boolean
  isUnique: boolean
  /** Set on relation fields. */
  relation?: AdminDataRelation
  /** A scalar holding a foreign key: the relation it belongs to. */
  foreignKeyOf?: string
  /** Returned by reads. Scalars and enums only, never a redacted field. */
  readable: boolean
  redacted: boolean
  /** Usable in `where`: a readable non-Json scalar, or a relation into a visible model. */
  filterable: boolean
  writableOnCreate: boolean
  writableOnUpdate: boolean
}

export interface AdminDataModel {
  name: string
  property: string
  access: 'read-only' | 'writable'
  fields: Map<string, AdminDataField>
  idField: AdminDataField
  /** Readable scalar and enum fields, in schema order. */
  readableFields: string[]
  /** Fields redacted on this model (names only). */
  redactedFields: string[]
  /** More readable fields than `wideModelFields`: `select` is required. */
  wide: boolean
}

export interface AdminDataCatalog {
  /** Every model the tools may see, by name. */
  models: Map<string, AdminDataModel>
  /** Names the catalog had but the tools hide. */
  hidden: Set<string>
  limits: McpAdminDataResolvedLimits
}

function matchesModel(patterns: readonly string[], name: string): boolean {
  return patterns.some(pattern =>
    pattern.endsWith('*') ? name.startsWith(pattern.slice(0, -1)) : pattern === name,
  )
}

function positiveInteger(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new Error(`@nestledjs/mcp admin data: limits.${name} must be a positive integer`)
  }
  return value
}

/** The limits in force: defaults, with each given value clamped to its ceiling. */
export function resolveAdminDataLimits(
  limits: McpAdminDataLimits = {},
): McpAdminDataResolvedLimits {
  const d = MCP_ADMIN_DATA_DEFAULT_LIMITS
  const pick = (name: keyof McpAdminDataLimits, ceiling: number) =>
    Math.min(positiveInteger(limits[name], name) ?? d[name], ceiling)
  return {
    maxTake: pick('maxTake', d.maxTake),
    bulkRowCeiling: pick('bulkRowCeiling', MCP_ADMIN_DATA_MAX_BULK_ROW_CEILING),
    wideModelFields: pick('wideModelFields', d.wideModelFields),
    confirmTtlSeconds: pick('confirmTtlSeconds', d.confirmTtlSeconds),
    maxRelationHops: pick('maxRelationHops', d.maxRelationHops),
    maxWhereNodes: pick('maxWhereNodes', d.maxWhereNodes),
  }
}

function fieldKind(field: McpDataField): AdminDataField['kind'] {
  if (field.kind === 'object' || field.kind === 'enum' || field.kind === 'scalar') return field.kind
  return field.kind === undefined ? 'scalar' : 'unsupported'
}

interface FieldRules {
  model: McpDataModel
  writableModel: boolean
  visible: (model: string) => boolean
  /** Visible and not read-only: a foreign key may point a row only at such a model. */
  writableTarget: (model: string) => boolean
  isRedacted: (field: McpDataField) => boolean
  foreignKeys: Map<string, AdminDataRelation & { field: string }>
}

function buildField(field: McpDataField, rules: FieldRules): AdminDataField {
  const kind = fieldKind(field)
  const isScalar = kind === 'scalar' || kind === 'enum'
  const redacted = (isScalar || kind === 'object') && rules.isRedacted(field)
  const fk = rules.foreignKeys.get(field.name)
  const relation: AdminDataRelation | undefined =
    kind === 'object'
      ? {
          target: field.type,
          toMany: Boolean(field.isList),
          fromFields: field.relationFromFields ?? [],
          toFields: field.relationToFields,
          onDelete: field.relationOnDelete,
        }
      : undefined

  const readable = isScalar && !redacted
  const filterable =
    kind === 'object'
      ? !redacted && rules.visible(field.type)
      : readable && field.type !== 'Json' && field.type !== 'Bytes'

  // Prisma marks foreign-key scalars `isReadOnly`; the generator marks `@crudReadOnly` fields both
  // ways. A foreign key is writable (the tools write scalars, never relation objects) only when it
  // points into a visible, writable model; any other `isReadOnly` field is not. Re-pointing a row at
  // a read-only model's row (an account into another organization, a record onto another user) is
  // a change to that model's data in effect, so it is refused like a write to the model itself.
  const fkWritable = fk ? rules.writableTarget(fk.target) : false
  const writable =
    rules.writableModel &&
    readable &&
    !field.isCrudReadOnly &&
    !field.isUpdatedAt &&
    !field.isGenerated &&
    !NEVER_WRITTEN_FIELDS.has(field.name) &&
    (fk ? fkWritable : !field.isReadOnly)

  return {
    name: field.name,
    type: field.type,
    kind,
    isList: Boolean(field.isList),
    isOptional: Boolean(field.isOptional),
    isId: Boolean(field.isId),
    isUnique: Boolean(field.isUnique),
    relation,
    foreignKeyOf: fk?.field,
    readable,
    redacted,
    filterable,
    writableOnCreate: writable,
    writableOnUpdate: writable && !field.isId,
  }
}

function redactionRule(policy: McpAdminDataPolicy) {
  const explicit = new Set(policy.redactFields ?? [])
  const unredact = new Set((policy.unredactFields ?? []).filter(name => !name.startsWith('*.')))
  return (model: string, field: McpDataField): boolean => {
    if (explicit.has(`${model}.${field.name}`) || explicit.has(`*.${field.name}`)) return true
    if (field.kind === 'object') return false
    return isMcpAdminDataRedactedFieldName(field.name) && !unredact.has(`${model}.${field.name}`)
  }
}

/**
 * The catalog the tools work from: each model visible (read-only or writable) or hidden, and each
 * field readable, redacted, filterable and writable or not. The package's defaults cannot be
 * removed by the app's policy, only added to; `unredactFields` lifts the name pattern for the
 * fields it names exactly.
 *
 * A model is hidden when the defaults or the policy hide it, and also when the tools could not
 * address it safely: no single `@id` field, or a client property that is not a plain identifier.
 */
export function buildAdminDataCatalog(
  models: readonly McpDataModel[],
  policy: McpAdminDataPolicy = {},
  limits: McpAdminDataLimits = {},
): AdminDataCatalog {
  const resolved = resolveAdminDataLimits(limits)
  const hiddenPatterns = [...MCP_ADMIN_DATA_HIDDEN_MODELS, ...(policy.hiddenModels ?? [])]
  const readOnlyPatterns = [...MCP_ADMIN_DATA_READ_ONLY_MODELS, ...(policy.readOnlyModels ?? [])]
  const isRedacted = redactionRule(policy)

  const hidden = new Set<string>()
  const candidates = new Map<string, McpDataModel>()
  for (const model of models) {
    const ids = model.fields.filter(field => field.isId)
    const addressable =
      ids.length === 1 &&
      PROPERTY_NAME.test(model.modelPropertyName) &&
      isSafeKey(model.modelPropertyName) &&
      isSafeKey(model.name)
    if (!addressable || matchesModel(hiddenPatterns, model.name) || candidates.has(model.name)) {
      hidden.add(model.name)
      candidates.delete(model.name)
    } else {
      candidates.set(model.name, model)
    }
  }
  const visible = (name: string) => candidates.has(name)

  const catalog = new Map<string, AdminDataModel>()
  for (const model of candidates.values()) {
    const foreignKeys = new Map<string, AdminDataRelation & { field: string }>()
    for (const field of model.fields) {
      if (field.kind !== 'object') continue
      for (const from of field.relationFromFields ?? []) {
        foreignKeys.set(from, {
          field: field.name,
          target: field.type,
          toMany: Boolean(field.isList),
          fromFields: field.relationFromFields ?? [],
          toFields: field.relationToFields,
        })
      }
    }
    const rules: FieldRules = {
      model,
      writableModel: !matchesModel(readOnlyPatterns, model.name),
      visible,
      writableTarget: name => visible(name) && !matchesModel(readOnlyPatterns, name),
      isRedacted: field => isRedacted(model.name, field),
      foreignKeys,
    }
    const fields = new Map<string, AdminDataField>()
    for (const field of model.fields) {
      if (!isSafeKey(field.name) || fields.has(field.name)) continue
      fields.set(field.name, buildField(field, rules))
    }
    const idField = [...fields.values()].find(field => field.isId)
    if (!idField || idField.redacted) {
      hidden.add(model.name)
      continue
    }
    const readableFields = [...fields.values()].filter(f => f.readable).map(f => f.name)
    catalog.set(model.name, {
      name: model.name,
      property: model.modelPropertyName,
      access: rules.writableModel ? 'writable' : 'read-only',
      fields,
      idField,
      readableFields,
      redactedFields: [...fields.values()].filter(f => f.redacted).map(f => f.name),
      wide: readableFields.length > resolved.wideModelFields,
    })
  }
  return { models: catalog, hidden, limits: resolved }
}

/**
 * The relations elsewhere in the catalog whose rows a delete of one `model` row takes with it
 * (`Cascade`) or clears (`SetNull`, also Prisma's default for an optional relation). Only models the catalog lists; a hidden or `@skipCrud` model
 * can cascade too, unseen.
 */
export function deleteEffects(
  catalog: AdminDataCatalog,
  model: string,
): { model: string; field: string; foreignKey: string; effect: 'cascade' | 'set-null' }[] {
  const effects: {
    model: string
    field: string
    foreignKey: string
    effect: 'cascade' | 'set-null'
  }[] = []
  for (const other of catalog.models.values()) {
    for (const field of other.fields.values()) {
      const relation = field.relation
      if (!relation || relation.target !== model || relation.fromFields.length !== 1) continue
      // No explicit onDelete: Prisma's default is SetNull for an optional relation and Restrict
      // (no effect: the delete fails) for a required one.
      const onDelete = (
        relation.onDelete ?? (field.isOptional ? 'SetNull' : 'Restrict')
      ).toLowerCase()
      let effect: 'cascade' | 'set-null' | null = null
      if (onDelete === 'cascade') effect = 'cascade'
      else if (onDelete === 'setnull') effect = 'set-null'
      if (effect) {
        effects.push({
          model: other.name,
          field: field.name,
          foreignKey: relation.fromFields[0],
          effect,
        })
      }
    }
  }
  return effects
}
