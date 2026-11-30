import type {
  Icon,
  McpServer,
  RegisteredTool,
  StandardSchemaV1,
  StandardSchemaWithJSON,
  ToolAnnotations,
  ToolCallback,
} from '@modelcontextprotocol/server'

/** The JSON Schema draft the SDK converts tool schemas to (and so the one `tools/list` shows). */
const JSON_SCHEMA_TARGET = 'draft-2020-12'

type JsonObject = Record<string, unknown>

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The argument names an input schema declares, from the JSON Schema it publishes, or null when it
 * cannot say: the root is not a plain object of `properties` (a union, say), or it already accepts
 * other keys (`additionalProperties` true or a schema, as a passthrough or catchall object does).
 */
function declaredArguments(jsonSchema: JsonObject): Set<string> | null {
  if (jsonSchema['type'] !== undefined && jsonSchema['type'] !== 'object') return null
  if (['oneOf', 'anyOf', 'allOf', '$ref'].some(key => key in jsonSchema)) return null
  const additional = jsonSchema['additionalProperties']
  if (additional !== undefined && additional !== false) return null
  const properties = jsonSchema['properties'] ?? {}
  if (!isPlainObject(properties)) return null
  return new Set(Object.keys(properties))
}

function unknownArgumentIssue(name: string, declared: Set<string>): StandardSchemaV1.Issue {
  const accepted = declared.size > 0 ? `it takes: ${[...declared].join(', ')}` : 'it takes none'
  return { message: `Unknown argument "${name}"; ${accepted}` }
}

/**
 * `schema`, refusing arguments it does not declare by name instead of letting them be dropped.
 *
 * Most schema libraries strip unknown object keys by default, so a misspelled or not-yet-supported
 * argument is silently ignored and the tool reports success for something it never did. The
 * wrapped schema checks the argument names against the `properties` of the JSON Schema the tool
 * publishes, and advertises `additionalProperties: false` so `tools/list` says the same. The SDK
 * turns the refusal into a tool error whose text names the argument, so an agent can correct it.
 *
 * Keys starting with `_` are left alone: MCP reserves that prefix for protocol metadata. A schema
 * whose JSON Schema root is not a plain object (a union) or that already accepts other keys
 * (passthrough, catchall) is returned unchanged in behaviour.
 */
export function strictInput<Schema extends StandardSchemaWithJSON>(schema: Schema): Schema {
  const standard = schema['~standard']
  let declared: Set<string> | null | undefined
  const declaredOnce = () => {
    declared ??= declaredArguments(standard.jsonSchema.input({ target: JSON_SCHEMA_TARGET }))
    return declared
  }

  const strict: StandardSchemaWithJSON['~standard'] = {
    version: standard.version,
    vendor: standard.vendor,
    types: standard.types,
    validate: (value, options) => {
      const names = declaredOnce()
      if (names && isPlainObject(value)) {
        const unknown = Object.keys(value).filter(key => !key.startsWith('_') && !names.has(key))
        if (unknown.length > 0) {
          return { issues: unknown.map(name => unknownArgumentIssue(name, names)) }
        }
      }
      return standard.validate(value, options)
    },
    jsonSchema: {
      input: options => {
        const published = standard.jsonSchema.input(options)
        return declaredOnce() ? { ...published, additionalProperties: false } : published
      },
      output: options => standard.jsonSchema.output(options),
    },
  }
  return { '~standard': strict } as Schema
}

/** A tool's registration, as `McpServer.registerTool` takes it with a Standard Schema input. */
export interface StrictToolConfig<
  InputArgs extends StandardSchemaWithJSON | undefined,
  OutputArgs extends StandardSchemaWithJSON | undefined,
> {
  title?: string
  description?: string
  inputSchema?: InputArgs
  outputSchema?: OutputArgs
  annotations?: ToolAnnotations
  icons?: Icon[]
  _meta?: Record<string, unknown>
}

/**
 * `server.registerTool`, with the input schema wrapped in {@link strictInput}: an argument the
 * tool does not declare is refused by name. Registrars that call `server.registerTool` directly
 * keep the schema library's own behaviour.
 */
export function registerStrictTool<
  InputArgs extends StandardSchemaWithJSON | undefined = undefined,
  OutputArgs extends StandardSchemaWithJSON | undefined = undefined,
>(
  server: McpServer,
  name: string,
  config: StrictToolConfig<InputArgs, OutputArgs>,
  callback: ToolCallback<InputArgs>,
): RegisteredTool {
  const inputSchema = (config.inputSchema && strictInput(config.inputSchema)) as InputArgs
  return server.registerTool<StandardSchemaWithJSON, InputArgs>(
    name,
    { ...config, inputSchema } as StrictToolConfig<InputArgs, StandardSchemaWithJSON>,
    callback,
  )
}
