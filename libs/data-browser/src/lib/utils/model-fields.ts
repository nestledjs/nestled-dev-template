import { getSmartSearchFields } from './string-utils'

/** The parts of a generated `DATABASE_MODELS` field these helpers read. */
interface ModelFieldLike {
  name: string
  type: string
  kind?: string
  isId?: boolean
  isList?: boolean
  isOptional?: boolean
  isReadOnly?: boolean
  isCrudReadOnly?: boolean
  relationFromFields?: readonly string[] | null
  isGenerated?: boolean
  isUpdatedAt?: boolean
  hasDefaultValue?: boolean
  relationName?: string | null
}

interface ModelLike {
  name: string
  fields: ModelFieldLike[]
}

function isStringScalar(field: ModelFieldLike): boolean {
  return (
    !field.relationName &&
    field.kind !== 'object' &&
    !field.isList &&
    typeof field.type === 'string' &&
    field.type.toLowerCase() === 'string'
  )
}

/**
 * The fields a relation picker may search on `model`: only fields that exist on that model and
 * are single String scalars, since the API searches each with a case-insensitive `contains`.
 *
 * `preferred` (the configured `search` fields, or the display fields) is kept where it qualifies.
 * When none of it does, the model's own string fields are used (name, title, email and similar
 * first, foreign keys only when there is nothing else). A model with no string field is searched by a String id; with neither, it returns an
 * empty list, and the API then ignores the search term rather than failing on an unknown field.
 */
export function getRelationSearchFields(model: ModelLike, preferred: readonly string[] = []) {
  const stringFields = model.fields.filter(isStringScalar)
  const byName = new Set(stringFields.map(field => field.name))

  const kept = preferred.filter(name => byName.has(name))
  if (kept.length > 0) return kept

  const foreignKeys = new Set(model.fields.flatMap(field => field.relationFromFields ?? []))
  const nonId = stringFields.filter(field => !field.isId).map(field => field.name)
  const own = nonId.filter(name => !foreignKeys.has(name))
  if (own.length > 0) return getSmartSearchFields(own)
  if (nonId.length > 0) return getSmartSearchFields(nonId)

  const id = stringFields.find(field => field.isId)
  return id ? [id.name] : []
}

/**
 * A required scalar with no default must be in the create input. A field marked
 * `/// @crudReadOnly` (metadata `isCrudReadOnly`) is left out of the generated create input, so
 * the data browser cannot set it and a generic create always fails on it ("Argument `token` is
 * missing"). Such a model is created through the application's own workflow instead.
 *
 * `isReadOnly` alone is not enough: Prisma sets it on every foreign key, which the form fills
 * through its relation picker. It counts only on a field that is not a foreign key, where nothing
 * but the annotation sets it.
 *
 * Only `hasDefaultValue === false` counts: metadata without the flag is not judged.
 */
export function getCreateBlockingFields(model: ModelLike): string[] {
  const foreignKeys = new Set(model.fields.flatMap(field => field.relationFromFields ?? []))
  return model.fields
    .filter(
      field =>
        field.isOptional === false &&
        field.hasDefaultValue === false &&
        !field.isList &&
        !field.isUpdatedAt &&
        !field.relationName &&
        field.kind !== 'object' &&
        (field.isCrudReadOnly === true ||
          field.isGenerated === true ||
          (field.isReadOnly === true && !foreignKeys.has(field.name))),
    )
    .map(field => field.name)
}

/** A required argument Prisma names in a create error, e.g. "Argument `token` is missing." */
export function getMissingArgumentName(message: string): string | null {
  const match = /Argument `([^`]+)` is missing/.exec(message)
  return match ? match[1] : null
}
