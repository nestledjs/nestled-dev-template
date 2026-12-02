import { DynamicModule, Module, Provider, Type } from '@nestjs/common'
import type { McpAuthContext } from './mcp-auth'
import { McpController } from './mcp.controller'
import { McpOAuthController } from './mcp-oauth.controller'
import { McpOAuthService } from './mcp-oauth.service'
import {
  MCP_MODULE_OPTIONS,
  type McpAnyModuleOptions,
  type McpAuthorizationServerMode,
  type McpModuleAsyncOptions,
  type McpModuleDefinitionOptions,
} from './mcp-options'
import { checkedExternalIssuer, McpProtectedResourceController } from './mcp-protected-resource'
import { McpServerFactory } from './mcp-server.factory'

/** The controllers each mode registers, in the order Nest maps their routes. */
const MCP_CONTROLLERS: Record<McpAuthorizationServerMode, Type[]> = {
  'built-in': [McpController, McpOAuthController],
  external: [McpController, McpProtectedResourceController],
}

/**
 * Applies the app's class decorators to the mode's controllers. Done when the module is defined,
 * before Nest scans the controllers, so every guard sees the metadata.
 */
function applyClassDecorators(
  decorators: readonly ClassDecorator[] | undefined,
  mode: McpAuthorizationServerMode,
): void {
  for (const decorator of decorators ?? []) {
    for (const controller of MCP_CONTROLLERS[mode]) decorator(controller)
  }
}

/**
 * The options, checked against the mode the module was defined with: the built-in server needs
 * `oauth` and no external server; an external one needs `externalAuthorizationServer` (with a
 * `verifyAccessToken` and a well-formed static issuer) and neither `oauth` nor `resolveCaller`,
 * which it replaces. A mismatch throws at startup rather than serving the wrong routes.
 */
export function checkMcpModuleOptions<T extends McpAnyModuleOptions<McpAuthContext>>(
  options: T,
  mode: McpAuthorizationServerMode,
): T {
  const external = options?.externalAuthorizationServer
  if (mode === 'built-in') {
    if (external) {
      throw new Error(
        '@nestledjs/mcp: externalAuthorizationServer is set but the module was defined for the ' +
          "built-in authorization server; pass authorizationServer: 'external' to forRootAsync",
      )
    }
    if (!options?.oauth) {
      throw new Error('@nestledjs/mcp: the built-in authorization server needs the `oauth` option')
    }
    return options
  }
  if (!external || typeof external.verifyAccessToken !== 'function') {
    throw new Error(
      "@nestledjs/mcp: authorizationServer: 'external' needs externalAuthorizationServer " +
        'with an issuer and a verifyAccessToken function',
    )
  }
  if (options.oauth) {
    throw new Error(
      '@nestledjs/mcp: `oauth` configures the built-in authorization server; leave it out ' +
        'with externalAuthorizationServer',
    )
  }
  if (options.resolveCaller) {
    throw new Error(
      '@nestledjs/mcp: with externalAuthorizationServer the caller comes from its ' +
        'verifyAccessToken; leave resolveCaller out',
    )
  }
  if (typeof options.resolveBaseUrl !== 'function') {
    throw new Error(
      "@nestledjs/mcp: externalAuthorizationServer needs resolveBaseUrl (the API's trusted " +
        'origin): verifyAccessToken checks the audience against requestMcpResource(req, ' +
        "resolveBaseUrl), which without it trusts the request's Host and X-Forwarded-Host",
    )
  }
  if (typeof external.issuer !== 'function') checkedExternalIssuer(external.issuer)
  return options
}

function moduleFor(
  optionsProvider: Provider,
  imports: DynamicModule['imports'],
  mode: McpAuthorizationServerMode,
): DynamicModule {
  const oauth = mode === 'built-in' ? [McpOAuthService] : []
  return {
    module: McpModule,
    imports: imports ?? [],
    controllers: MCP_CONTROLLERS[mode],
    providers: [optionsProvider, McpServerFactory, ...oauth],
    exports: [MCP_MODULE_OPTIONS, McpServerFactory, ...oauth],
  }
}

/**
 * The MCP endpoint (`/mcp` below the app's global prefix) and its OAuth authorization server, or,
 * with `externalAuthorizationServer`, the endpoint as a resource protected by the app's own
 * authorization server. See the package README for the options and what the app must provide.
 */
@Module({})
export class McpModule {
  static forRoot<TAuth extends McpAuthContext = McpAuthContext>(
    options: McpAnyModuleOptions<TAuth> & McpModuleDefinitionOptions,
  ): DynamicModule {
    const mode =
      options.authorizationServer ?? (options.externalAuthorizationServer ? 'external' : 'built-in')
    applyClassDecorators(options.classDecorators, mode)
    return moduleFor(
      {
        provide: MCP_MODULE_OPTIONS,
        useFactory: () => checkMcpModuleOptions(options as McpAnyModuleOptions, mode),
      },
      [],
      mode,
    )
  }

  static forRootAsync<TAuth extends McpAuthContext = McpAuthContext>(
    options: McpModuleAsyncOptions<TAuth>,
  ): DynamicModule {
    const mode = options.authorizationServer ?? 'built-in'
    applyClassDecorators(options.classDecorators, mode)
    return moduleFor(
      {
        provide: MCP_MODULE_OPTIONS,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Nest's factory signature
        useFactory: async (...args: any[]) =>
          checkMcpModuleOptions((await options.useFactory(...args)) as McpAnyModuleOptions, mode),
        inject: options.inject ?? [],
      },
      options.imports,
      mode,
    )
  }
}
