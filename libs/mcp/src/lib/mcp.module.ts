import { DynamicModule, Module, Provider } from '@nestjs/common'
import type { McpAuthContext } from './mcp-auth'
import { McpController } from './mcp.controller'
import { McpOAuthController } from './mcp-oauth.controller'
import { McpOAuthService } from './mcp-oauth.service'
import {
  MCP_MODULE_OPTIONS,
  type McpModuleAsyncOptions,
  type McpModuleDefinitionOptions,
  type McpModuleOptions,
} from './mcp-options'
import { McpServerFactory } from './mcp-server.factory'

/** The controllers the module registers, in the order Nest maps their routes. */
const MCP_CONTROLLERS = [McpController, McpOAuthController]

/**
 * Applies the app's class decorators to the package's controllers. Done when the module is
 * defined, before Nest scans the controllers, so every guard sees the metadata.
 */
function applyClassDecorators(decorators: readonly ClassDecorator[] | undefined): void {
  for (const decorator of decorators ?? []) {
    for (const controller of MCP_CONTROLLERS) decorator(controller)
  }
}

function moduleFor(optionsProvider: Provider, imports: DynamicModule['imports']): DynamicModule {
  return {
    module: McpModule,
    imports: imports ?? [],
    controllers: MCP_CONTROLLERS,
    providers: [optionsProvider, McpServerFactory, McpOAuthService],
    exports: [MCP_MODULE_OPTIONS, McpServerFactory, McpOAuthService],
  }
}

/**
 * The MCP endpoint (`/mcp` below the app's global prefix) and its OAuth authorization server.
 * See the package README for the options and what the app must provide.
 */
@Module({})
export class McpModule {
  static forRoot<TAuth extends McpAuthContext = McpAuthContext>(
    options: McpModuleOptions<TAuth> & McpModuleDefinitionOptions,
  ): DynamicModule {
    applyClassDecorators(options.classDecorators)
    return moduleFor({ provide: MCP_MODULE_OPTIONS, useValue: options }, [])
  }

  static forRootAsync<TAuth extends McpAuthContext = McpAuthContext>(
    options: McpModuleAsyncOptions<TAuth>,
  ): DynamicModule {
    applyClassDecorators(options.classDecorators)
    return moduleFor(
      {
        provide: MCP_MODULE_OPTIONS,
        useFactory: options.useFactory,
        inject: options.inject ?? [],
      },
      options.imports,
    )
  }
}
