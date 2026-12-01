/**
 * RFC 8707 resource indicators for the MCP endpoint.
 *
 * Tokens issued by the MCP OAuth token endpoint are bound to the MCP endpoint's canonical URI (its
 * `resource`, as the protected resource metadata names it). A bound token is accepted only at
 * `/api/mcp`, and only when it names the URI the request arrived at; everywhere else in the API
 * it is refused. API tokens a user creates in settings, and MCP tokens issued before binding
 * existed, have no resource and keep working everywhere they did.
 */

export interface RequestLike {
  protocol: string
  get: (name: string) => string | undefined
}

/** The path of the MCP endpoint, below the API origin. */
export const MCP_RESOURCE_PATH = '/api/mcp'

/**
 * The canonical form of a resource URI, for comparison: lowercase scheme and host (URL does that),
 * no fragment, no trailing slash. Null when `value` is not an absolute http(s) URI or has a
 * fragment, which RFC 8707 forbids.
 */
export function canonicalResource(value: string): string | null {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.hash || (url.protocol !== 'https:' && url.protocol !== 'http:')) return null
  let path = url.pathname
  while (path.length > 1 && path.endsWith('/')) path = path.slice(0, -1)
  return `${url.protocol}//${url.host}${path === '/' ? '' : path}${url.search}`
}

/**
 * The first value of a forwarding header. A proxy chain can send a comma-separated list
 * (`https, http`), whose first entry is the one the client used.
 */
export function firstForwardedValue(value: string | undefined): string | undefined {
  const first = value?.split(',')[0]?.trim()
  return first || undefined
}

/** The origin (`scheme://host`) a request arrived at, as the client addressed it. */
export function requestOrigin(req: RequestLike): string {
  const proto = firstForwardedValue(req.get('x-forwarded-proto')) || req.protocol
  const host = firstForwardedValue(req.get('x-forwarded-host')) || req.get('host')
  return `${proto}://${host}`
}

/**
 * The origin a `resolveBaseUrl` returned, checked and normalised: an absolute `http(s)` URL with
 * no credentials, query, fragment or path (a trailing `/` is allowed), returned as
 * `scheme://host[:port]`. Anything else throws: a misconfigured resolver must fail loudly, never
 * fall back to the request's own (forgeable) host.
 */
export function trustedMcpOrigin(value: unknown): string {
  let url: URL | null = null
  if (typeof value === 'string') {
    try {
      url = new URL(value.trim())
    } catch {
      url = null
    }
  }
  if (
    !url ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    url.username ||
    url.password ||
    url.search ||
    // A bare trailing `#` leaves URL's `hash` empty, so the string is checked as well.
    url.hash ||
    String(value).includes('#') ||
    (url.pathname !== '/' && url.pathname !== '')
  ) {
    throw new Error(
      'MCP resolveBaseUrl must return the API origin only (https://host[:port]), with no path, ' +
        `query or fragment; got ${JSON.stringify(value)}`,
    )
  }
  return url.origin
}

/**
 * The public origin of the API for this request: what `resolveBaseUrl` returns when the app
 * supplies one (checked by {@link trustedMcpOrigin}), else the origin the request arrived at
 * ({@link requestOrigin}, which reads `X-Forwarded-*` and `Host` and so is only as trustworthy as
 * the proxy in front of the API).
 */
export function mcpPublicOrigin<R extends RequestLike>(
  req: R,
  resolveBaseUrl?: (req: R) => string,
): string {
  return resolveBaseUrl ? trustedMcpOrigin(resolveBaseUrl(req)) : requestOrigin(req)
}

/** The canonical MCP resource URI for an API origin. */
export function mcpResourceForOrigin(origin: string): string {
  const base = `${origin}${MCP_RESOURCE_PATH}`
  return canonicalResource(base) ?? base
}

/**
 * The canonical MCP resource URI for the origin a request arrived at, or, when `resolveBaseUrl` is
 * given, for the origin it returns. Pass the same resolver as the module's `resolveBaseUrl` when
 * checking a token's binding in the app's bearer-token middleware, so a forged `Host` or
 * `X-Forwarded-Host` cannot change the resource the token is compared with.
 */
export function requestMcpResource<R extends RequestLike>(
  req: R,
  resolveBaseUrl?: (req: R) => string,
): string {
  return mcpResourceForOrigin(mcpPublicOrigin(req, resolveBaseUrl))
}

/** Whether a token bound to `tokenResource` may be used at `expectedResource`. */
export function isSameResource(tokenResource: string, expectedResource: string): boolean {
  const a = canonicalResource(tokenResource)
  return a !== null && a === canonicalResource(expectedResource)
}
