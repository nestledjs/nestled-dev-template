import { isAcceptableRedirectUri, isLoopbackHttp } from './mcp-client-metadata'

/**
 * Dynamic Client Registration (RFC 7591) input checks. Anyone can register, and every registration
 * is stored and names the only places an authorization code for that client may be sent, so the
 * body is checked and normalised before it is stored.
 */

/** A registration as it will be stored: the client's display name and its redirect URIs. */
export interface McpClientRegistration {
  clientName: string
  redirectUris: string[]
}

/** The RFC 7591 section 3.2.2 error codes a registration is refused with. */
export type McpRegistrationErrorCode = 'invalid_redirect_uri' | 'invalid_client_metadata'

/**
 * A registration refused: answered `400` with `{ error, error_description }` (RFC 7591 section
 * 3.2.2). Throw it from a `validateRegistration` hook to refuse a registration the same way.
 */
export class McpRegistrationError extends Error {
  constructor(
    readonly error: McpRegistrationErrorCode,
    message: string,
  ) {
    super(message)
  }
}

/** Bounds on a registration: how many redirect URIs, how long each, and all of them together. */
export const MAX_REGISTERED_REDIRECT_URIS = 10
export const MAX_REDIRECT_URI_LENGTH = 2048
/** All of a registration's redirect URIs together, in UTF-8 bytes. */
export const MAX_REDIRECT_URI_BYTES = 4096
/** The longest `client_name` the default policy accepts, after trimming. */
export const MAX_REGISTERED_CLIENT_NAME_LENGTH = 100
/** The name a client that gives none is registered under. */
export const DEFAULT_REGISTERED_CLIENT_NAME = 'MCP Client'

/** Options for {@link validateMcpClientRegistration}. */
export interface McpRegistrationPolicy {
  /**
   * Also accept a native app's private-use scheme redirect (RFC 8252 section 7.1, such as
   * `com.example.app:/callback` or an editor's own `scheme://`). Off by default: such a scheme can
   * be claimed by any app installed on the user's device, so a code sent there can reach another
   * app. Script and local-file schemes are refused whatever this says.
   */
  allowPrivateUseSchemes?: boolean
}

/**
 * The checks a `validateRegistration` hook is handed, to call and then narrow or widen. Its result
 * is checked again against {@link assertRegistrationFloor}, which no hook can relax.
 */
export type McpDefaultRegistrationValidator = (
  body: Record<string, unknown>,
  policy?: McpRegistrationPolicy,
) => McpClientRegistration

function invalidRedirectUris(message: string): McpRegistrationError {
  return new McpRegistrationError('invalid_redirect_uri', message)
}

function utf8Bytes(values: string[]): number {
  return values.reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8'), 0)
}

/** One redirect URI under the default policy, normalised; throws when it is refused. */
function normaliseRedirectUri(value: unknown, policy: McpRegistrationPolicy): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidRedirectUris('Each redirect_uri must be a non-empty string')
  }
  if (value.length > MAX_REDIRECT_URI_LENGTH) {
    throw invalidRedirectUris(`A redirect_uri may be at most ${MAX_REDIRECT_URI_LENGTH} characters`)
  }
  // Any `#`, a bare trailing one included (URL reports an empty hash for it): RFC 6749 3.1.2.
  if (value.includes('#') || !isAcceptableRedirectUri(value)) {
    throw invalidRedirectUris(
      'Each redirect_uri must be an absolute https URI, or http on localhost, 127.0.0.1 or [::1], ' +
        'with no fragment',
    )
  }
  const url = new URL(value)
  const allowed =
    url.protocol === 'https:' ||
    isLoopbackHttp(url) ||
    (policy.allowPrivateUseSchemes === true && url.protocol !== 'http:')
  if (!allowed) {
    throw invalidRedirectUris(
      'Each redirect_uri must be an absolute https URI, or http on localhost, 127.0.0.1 or [::1]',
    )
  }
  return url.toString()
}

/**
 * The package's registration policy, applied to every `POST /api/mcp/register` unless the app's
 * `validateRegistration` hook replaces it:
 *
 * - `client_name`: trimmed; missing, not a string or blank is {@link DEFAULT_REGISTERED_CLIENT_NAME};
 *   longer than {@link MAX_REGISTERED_CLIENT_NAME_LENGTH} is refused (`invalid_client_metadata`).
 * - `redirect_uris`: 1 to {@link MAX_REGISTERED_REDIRECT_URIS} strings, each at most
 *   {@link MAX_REDIRECT_URI_LENGTH} characters, an absolute `https` URI or `http` on the loopback
 *   interface (private-use schemes only with `allowPrivateUseSchemes`), with no `#` at all;
 *   normalised (`new URL(uri).toString()`), duplicates dropped, at most
 *   {@link MAX_REDIRECT_URI_BYTES} UTF-8 bytes together. Anything else is `invalid_redirect_uri`.
 */
export function validateMcpClientRegistration(
  body: Record<string, unknown>,
  policy: McpRegistrationPolicy = {},
): McpClientRegistration {
  const rawName = body?.['client_name']
  const trimmed = typeof rawName === 'string' ? rawName.trim() : ''
  if (trimmed.length > MAX_REGISTERED_CLIENT_NAME_LENGTH) {
    throw new McpRegistrationError(
      'invalid_client_metadata',
      `client_name may be at most ${MAX_REGISTERED_CLIENT_NAME_LENGTH} characters`,
    )
  }
  const clientName = trimmed || DEFAULT_REGISTERED_CLIENT_NAME

  const raw = body?.['redirect_uris']
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REGISTERED_REDIRECT_URIS) {
    throw invalidRedirectUris(
      `redirect_uris must list 1-${MAX_REGISTERED_REDIRECT_URIS} https or loopback http URIs`,
    )
  }
  const redirectUris = [...new Set(raw.map(uri => normaliseRedirectUri(uri, policy)))]
  if (utf8Bytes(redirectUris) > MAX_REDIRECT_URI_BYTES) {
    throw invalidRedirectUris(
      `redirect_uris may be at most ${MAX_REDIRECT_URI_BYTES} bytes together`,
    )
  }
  return { clientName, redirectUris }
}

/**
 * The checks every registration passes before it is stored, whatever the app's hook returned:
 * 1-10 redirect URIs, each a string of at most 2048 characters that {@link isAcceptableRedirectUri}
 * accepts (no script or local-file scheme, no fragment, plain `http` only on loopback), at most
 * 4096 bytes together, and a string `clientName`. A hook can narrow the default policy or allow
 * private-use schemes; it cannot go below this.
 */
export function assertRegistrationFloor(registration: unknown): McpClientRegistration {
  const candidate = registration as Partial<McpClientRegistration> | null
  const uris = candidate?.redirectUris
  if (
    !Array.isArray(uris) ||
    uris.length === 0 ||
    uris.length > MAX_REGISTERED_REDIRECT_URIS ||
    !uris.every(
      uri =>
        typeof uri === 'string' &&
        uri.length <= MAX_REDIRECT_URI_LENGTH &&
        isAcceptableRedirectUri(uri),
    ) ||
    utf8Bytes(uris) > MAX_REDIRECT_URI_BYTES
  ) {
    throw invalidRedirectUris('redirect_uris are not acceptable')
  }
  if (typeof candidate?.clientName !== 'string') {
    throw new McpRegistrationError('invalid_client_metadata', 'client_name must be a string')
  }
  return { clientName: candidate.clientName, redirectUris: [...uris] }
}
