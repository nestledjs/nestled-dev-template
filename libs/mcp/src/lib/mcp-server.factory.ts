import { Inject, Injectable } from '@nestjs/common'
import { McpServer } from '@modelcontextprotocol/server'
import type { McpAuthContext } from './mcp-auth'
import { MCP_MODULE_OPTIONS, type McpAnyModuleOptions } from './mcp-options'

@Injectable()
export class McpServerFactory {
  constructor(@Inject(MCP_MODULE_OPTIONS) private readonly options: McpAnyModuleOptions) {}

  /**
   * A fresh server per HTTP request, built for one caller. Nothing is shared between requests, so
   * any instance can answer any request.
   *
   * `listChanged` is advertised as false: the tool set is fixed for the life of a request and the
   * server never publishes change notifications. Advertising it would invite 2026-07-28 clients to
   * hold a `subscriptions/listen` stream open, which the endpoint refuses (see McpController).
   */
  create(auth: McpAuthContext): McpServer {
    const server = new McpServer(this.options.serverInfo, {
      capabilities: { tools: { listChanged: false } },
    })

    for (const registrar of this.options.tools) {
      registrar.register(server, auth)
    }

    return server
  }
}
