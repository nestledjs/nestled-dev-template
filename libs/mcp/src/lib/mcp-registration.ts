import { isAcceptableRedirectUri, type RedirectUriPolicy } from './mcp-client-metadata'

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
/**
 * The longest client name kept: a `client_name` longer than this is refused at registration, and a
 * Client ID Metadata Document's name is cut to it.
 */
export const MAX_CLIENT_NAME_LENGTH = 100
/** The name a client is shown under when it gave none (or none that survives sanitising). */
export const DEFAULT_CLIENT_NAME = 'MCP Client'

/**
 * Which redirect URIs a registration may name beyond `https` and loopback `http`. The module's
 * `allowPrivateUseRedirectSchemes` option sets `allowPrivateUseSchemes` for every path (DCR, Client
 * ID Metadata Documents and the /authorize re-check); see {@link RedirectUriPolicy}.
 */
export type McpRegistrationPolicy = RedirectUriPolicy

/**
 * The package's default checks, as handed to a `validateRegistration` hook: already bound to the
 * module's redirect policy (`allowPrivateUseRedirectSchemes`). Call it and narrow the result, or
 * replace it. Whatever the hook returns is checked again against {@link assertRegistrationFloor}
 * under the same policy, so a hook cannot allow what the module option does not.
 */
export type McpDefaultRegistrationValidator = (
  body: Record<string, unknown>,
) => McpClientRegistration

function invalidRedirectUris(message: string): McpRegistrationError {
  return new McpRegistrationError('invalid_redirect_uri', message)
}

function utf8Bytes(values: string[]): number {
  return values.reduce((sum, value) => sum + Buffer.byteLength(value, 'utf8'), 0)
}

function acceptedForms(policy: McpRegistrationPolicy): string {
  return policy.allowPrivateUseSchemes
    ? 'an absolute https URI, http on localhost, 127.0.0.1 or [::1], or a reverse-domain ' +
        'private-use scheme (com.example.app:/callback), with no fragment or credentials'
    : 'an absolute https URI, or http on localhost, 127.0.0.1 or [::1], with no fragment or ' +
        'credentials'
}

/**
 * One redirect URI under the default policy, as it will be stored; throws when it is refused.
 * `http(s)` URIs are normalised (`new URL(uri).toString()`); a private-use URI is stored exactly as
 * given, since URL normalisation of other schemes is not defined well enough to promise that the
 * client's own string still matches it.
 */
function storedRedirectUri(value: unknown, policy: McpRegistrationPolicy): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw invalidRedirectUris('Each redirect_uri must be a non-empty string')
  }
  if (value.length > MAX_REDIRECT_URI_LENGTH) {
    throw invalidRedirectUris(`A redirect_uri may be at most ${MAX_REDIRECT_URI_LENGTH} characters`)
  }
  if (!isAcceptableRedirectUri(value, policy)) {
    throw invalidRedirectUris(`Each redirect_uri must be ${acceptedForms(policy)}`)
  }
  const url = new URL(value)
  return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : value
}

/**
 * The package's registration policy, applied to every `POST /api/mcp/register` unless the app's
 * `validateRegistration` hook replaces it:
 *
 * - `client_name`: trimmed; missing, not a string or blank is {@link DEFAULT_CLIENT_NAME}; longer
 *   than {@link MAX_CLIENT_NAME_LENGTH} is refused (`invalid_client_metadata`).
 * - `redirect_uris`: 1 to {@link MAX_REGISTERED_REDIRECT_URIS} strings, each at most
 *   {@link MAX_REDIRECT_URI_LENGTH} characters that {@link isAcceptableRedirectUri} accepts under
 *   `policy` (`https`, loopback `http`, and reverse-domain private-use schemes only with
 *   `allowPrivateUseSchemes`; never a `#` or credentials); `http(s)` ones normalised
 *   (`new URL(uri).toString()`), others kept as given; duplicates dropped; at most
 *   {@link MAX_REDIRECT_URI_BYTES} UTF-8 bytes together. Anything else is `invalid_redirect_uri`.
 */
export function validateMcpClientRegistration(
  body: Record<string, unknown>,
  policy: McpRegistrationPolicy = {},
): McpClientRegistration {
  const rawName = body?.['client_name']
  const trimmed = typeof rawName === 'string' ? rawName.trim() : ''
  if (trimmed.length > MAX_CLIENT_NAME_LENGTH) {
    throw new McpRegistrationError(
      'invalid_client_metadata',
      `client_name may be at most ${MAX_CLIENT_NAME_LENGTH} characters`,
    )
  }
  const clientName = trimmed || DEFAULT_CLIENT_NAME

  const raw = body?.['redirect_uris']
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_REGISTERED_REDIRECT_URIS) {
    throw invalidRedirectUris(`redirect_uris must list 1-${MAX_REGISTERED_REDIRECT_URIS} URIs`)
  }
  const redirectUris = [...new Set(raw.map(uri => storedRedirectUri(uri, policy)))]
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
 * accepts under `policy` (the module's `allowPrivateUseRedirectSchemes`), at most 4096 bytes
 * together, and a string `clientName`. A hook can narrow the default policy; it cannot go below
 * this.
 */
export function assertRegistrationFloor(
  registration: unknown,
  policy: McpRegistrationPolicy = {},
): McpClientRegistration {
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
        isAcceptableRedirectUri(uri, policy),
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
