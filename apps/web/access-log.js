// What the web server's access log prints for a request URL.
//
// The links the API emails carry a single-use secret in the query string (`/reset-password?token=`,
// `/verify-email?token=`, `/accept-invitation?token=`), the provider sign-in hand-off arrives as
// `/login?oauth_2fa=`, the MCP consent page as `/mcp-connect?request=`, and the checkout return as
// `/checkout/success?session_id=`. Morgan's formats print the whole URL, so each of those was
// readable, still unused, by anyone who reads the service's logs. The path and the harmless
// parameters are kept; the value of a secret-bearing parameter is replaced.
export const REDACTED = '[redacted]'

// Parameters whose value is a credential on some route of the web app or of an OAuth flow.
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

// ...and any name that says so itself: token, access_token, id_token, client_secret, password,
// signature, code_verifier, code_challenge, otp.
const SECRET_NAME = /token|secret|passw|signature|code_|otp/i

// A URL inside a parameter (`return_url=/accept-invitation?token=...`) is read this deep; past
// that the whole value is replaced.
const MAX_DEPTH = 3

/** @param {string} text */
function decode(text) {
  try {
    return decodeURIComponent(text.replaceAll('+', ' '))
  } catch {
    return text
  }
}

/** @param {string} name */
function isSecretParameter(name) {
  const lowered = name.toLowerCase()
  return SECRET_PARAMETERS.has(lowered) || SECRET_NAME.test(lowered)
}

/**
 * @param {string} pair one `name=value` of a query string, still encoded
 * @param {number} depth
 */
function redactPair(pair, depth) {
  const equals = pair.indexOf('=')
  if (equals === -1) return pair
  const rawName = pair.slice(0, equals)
  const rawValue = pair.slice(equals + 1)
  if (rawValue.length === 0) return pair
  if (isSecretParameter(decode(rawName))) return `${rawName}=${REDACTED}`

  // A URL carried as a value: redact its own query, and keep the rest readable.
  const value = decode(rawValue)
  if (!value.includes('?')) return pair
  if (depth >= MAX_DEPTH) return `${rawName}=${REDACTED}`
  const inner = redact(value, depth + 1)
  return inner === value ? pair : `${rawName}=${encodeURIComponent(inner)}`
}

/**
 * @param {string} url
 * @param {number} depth
 */
function redact(url, depth) {
  const queryStart = url.indexOf('?')
  if (queryStart === -1) return url
  const hashStart = url.indexOf('#', queryStart)
  const query = url.slice(queryStart + 1, hashStart === -1 ? undefined : hashStart)
  // A fragment is never sent to a server; one that shows up here is dropped, not printed.
  return `${url.slice(0, queryStart)}?${query
    .split('&')
    .map(pair => redactPair(pair, depth))
    .join('&')}`
}

/**
 * A request URL safe to log: the path and query as received, with the value of every
 * secret-bearing parameter replaced by `[redacted]`, also inside a URL carried as a parameter.
 *
 * @param {string | undefined} url
 * @returns {string}
 */
export function redactUrl(url) {
  return redact(url ?? '', 0)
}

/**
 * Make every morgan format print the redacted URL: morgan's own `:url` token, which `dev`, `tiny`
 * and the other built-in formats use, is replaced. Call it before `morgan(format)`.
 *
 * @param {{ token: (name: string, callback: (req: { originalUrl?: string, url?: string }) => string) => unknown }} morgan
 */
export function redactAccessLogUrls(morgan) {
  morgan.token('url', req => redactUrl(req.originalUrl || req.url))
}
