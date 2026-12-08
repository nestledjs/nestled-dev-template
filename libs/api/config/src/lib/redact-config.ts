// Values that must never reach a log line: signing secrets, API keys, passwords and tokens. A key
// whose name matches is replaced by '[set]' or '[unset]', so a debug dump still shows whether it
// is configured without showing what it is.
const SECRET_KEY = /secret|password|passwd|token|api[-_]?key|private[-_]?key|credential/i

/**
 * A copy of a config object safe to log: every value under a secret-looking key (at any depth)
 * becomes '[set]' or '[unset]'. Use it for any debug dump of configuration, e.g.
 * `JSON.stringify(redactConfig(configService.cookie))`, never the config object itself.
 */
export function redactConfig<T>(value: T): T {
  return redact(value) as T
}

function redact(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redact)
  if (value === null || typeof value !== 'object' || value instanceof Date) return value
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [
      key,
      SECRET_KEY.test(key) ? redactedMarker(entry) : redact(entry),
    ]),
  )
}

function redactedMarker(entry: unknown): '[set]' | '[unset]' {
  return entry === undefined || entry === null || entry === '' ? '[unset]' : '[set]'
}
