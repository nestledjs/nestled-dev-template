// What a log line may show of a request URL. The provider sign-in callback arrives as
// `/api/auth/<provider>/callback?code=...&state=...`, the MCP authorization endpoints carry
// `code_challenge`, `state` and `request`, and the links the API emails carry `token`. The path
// and the harmless parameters are kept; the value of a secret-bearing parameter is replaced.
// apps/web/access-log.js does the same for the web server's access log; keep the two in step.

const REDACTED = '[redacted]'

// Parameters whose value is a credential on some route or in an OAuth flow.
const SECRET_PARAMETERS = new Set([
  'code',
  'key',
  'nonce',
  'oauth_2fa',
  'request',
  'session_id',
  'sig',
  'state',
  'ticket',
])

// ...and any name that says so itself: token, access_token, client_secret, password, signature,
// code_verifier, code_challenge, otp.
const SECRET_NAME = /token|secret|passw|signature|code_|otp/i

// A URL inside a parameter (`return_url=/accept-invitation?token=...`) is read this deep; past
// that the whole value is replaced.
const MAX_DEPTH = 3

function decode(text: string): string {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '))
  } catch {
    return text
  }
}

function isSecretParameter(name: string): boolean {
  const lowered = name.toLowerCase()
  return SECRET_PARAMETERS.has(lowered) || SECRET_NAME.test(lowered)
}

function redactPair(pair: string, depth: number): string {
  const [rawName, ...rest] = pair.split('=')
  const rawValue = rest.join('=')
  if (rawValue.length === 0) return pair
  if (isSecretParameter(decode(rawName))) return `${rawName}=${REDACTED}`

  const value = decode(rawValue)
  if (!value.includes('?')) return pair
  if (depth >= MAX_DEPTH) return `${rawName}=${REDACTED}`
  const inner = redact(value, depth + 1)
  return inner === value ? pair : `${rawName}=${encodeURIComponent(inner)}`
}

function redact(url: string, depth: number): string {
  const [beforeHash] = url.split('#')
  const queryStart = beforeHash.indexOf('?')
  if (queryStart === -1) return url
  const pairs = beforeHash.slice(queryStart + 1).split('&')
  return `${beforeHash.slice(0, queryStart)}?${pairs.map(pair => redactPair(pair, depth)).join('&')}`
}

/**
 * A request URL safe to log: the path and query as received, with the value of every
 * secret-bearing parameter replaced by `[redacted]`, also inside a URL carried as a parameter.
 * Use it wherever a request URL reaches a log line, never `req.url` or `req.originalUrl` itself.
 */
export function redactUrl(url: string | undefined): string {
  return redact(url ?? '', 0)
}
