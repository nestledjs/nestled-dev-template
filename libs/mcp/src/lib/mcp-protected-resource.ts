import { Controller, Get, Inject, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import {
  MCP_MODULE_OPTIONS,
  type McpAnyModuleOptions,
  type McpProtectedResourceMetadataOptions,
} from './mcp-options'
import { MCP_RESOURCE_PATH, mcpPublicOrigin } from './mcp-resource'

/** RFC 9728 Protected Resource Metadata for the MCP endpoint. */
export interface McpProtectedResourceMetadata {
  resource: string
  authorization_servers: string[]
  bearer_methods_supported: string[]
  scopes_supported?: string[]
  resource_name?: string
  resource_documentation?: string
}

/**
 * The protected-resource metadata for the MCP endpoint at `resource`, protected by the
 * authorization server `issuer`. `authorization_servers` carries exactly one entry: clients use the
 * first. The optional fields appear only when the options set them.
 */
export function buildProtectedResourceMetadata(
  resource: string,
  issuer: string,
  options: McpProtectedResourceMetadataOptions | undefined,
): McpProtectedResourceMetadata {
  const metadata: McpProtectedResourceMetadata = {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
  }
  if (options?.scopesSupported?.length) metadata.scopes_supported = [...options.scopesSupported]
  if (options?.resourceName) metadata.resource_name = options.resourceName
  if (options?.resourceDocumentation) {
    metadata.resource_documentation = options.resourceDocumentation
  }
  return metadata
}

/** The URL the `401`/`403` challenge's `resource_metadata` names, for an API origin. */
export function mcpResourceMetadataUrl(
  origin: string,
  location: McpProtectedResourceMetadataOptions['location'],
): string {
  return location === 'endpoint'
    ? `${origin}${MCP_RESOURCE_PATH}/.well-known/oauth-protected-resource`
    : `${origin}/.well-known/oauth-protected-resource${MCP_RESOURCE_PATH}`
}

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]'
}

/**
 * An external authorization server's issuer, checked: an absolute `https` URL (`http` only on a
 * loopback host), with no credentials, query or fragment (RFC 8414 section 2). Returned exactly as given, because a client
 * compares the issuer in the server's own metadata with this string. Anything else throws, so a
 * misconfiguration fails loudly instead of publishing a wrong issuer.
 */
export function checkedExternalIssuer(value: unknown): string {
  let url: URL | null = null
  if (typeof value === 'string') {
    try {
      url = new URL(value)
    } catch {
      url = null
    }
  }
  const acceptable =
    url !== null &&
    typeof value === 'string' &&
    (url.protocol === 'https:' || (url.protocol === 'http:' && isLoopbackHost(url.hostname))) &&
    !url.username &&
    !url.password &&
    !url.hash &&
    !url.search &&
    !value.includes('#') &&
    !value.includes('?')
  if (!acceptable) {
    throw new Error(
      '@nestledjs/mcp: externalAuthorizationServer.issuer must be an absolute https URL ' +
        `(http only on a loopback host) with no query, fragment or credentials; got ${JSON.stringify(value)}`,
    )
  }
  return value as string
}

/** Sets the document's configured response headers. */
export function setProtectedResourceHeaders(
  res: Pick<Response, 'setHeader'> | undefined,
  options: McpProtectedResourceMetadataOptions | undefined,
): void {
  if (!res) return
  for (const [name, value] of Object.entries(options?.headers ?? {})) res.setHeader(name, value)
}

/**
 * The protected-resource metadata route when the app runs its own authorization server
 * (`externalAuthorizationServer`): the only route the package adds besides the endpoint. Served at
 * `/api/mcp/.well-known/oauth-protected-resource`, and at
 * `/.well-known/oauth-protected-resource/api/mcp` through `mcpRootWellKnownRewrite`.
 */
@Controller('mcp')
export class McpProtectedResourceController {
  constructor(@Inject(MCP_MODULE_OPTIONS) private readonly options: McpAnyModuleOptions) {}

  @Get('.well-known/oauth-protected-resource')
  getProtectedResourceMetadata(
    @Req() req: Request,
    @Res({ passthrough: true }) res?: Response,
  ): McpProtectedResourceMetadata {
    const external = this.options.externalAuthorizationServer
    if (!external) {
      throw new Error('@nestledjs/mcp: McpProtectedResourceController needs an external server')
    }
    const origin = mcpPublicOrigin(req, this.options.resolveBaseUrl)
    const issuer = checkedExternalIssuer(
      typeof external.issuer === 'function' ? external.issuer(req) : external.issuer,
    )
    setProtectedResourceHeaders(res, this.options.protectedResourceMetadata)
    return buildProtectedResourceMetadata(
      `${origin}${MCP_RESOURCE_PATH}`,
      issuer,
      this.options.protectedResourceMetadata,
    )
  }
}
