/**
 * Spec support, not package source: tool registrars shaped like the template's (the same names,
 * order, input schemas and queries, reduced to what the transport specs observe), so the endpoint
 * specs that moved here keep their expectations. The template's real tools are covered by their
 * own specs in libs/api/custom.
 */
import { z } from 'zod-v4'
import type { McpToolRegistrar } from '../lib/mcp-options'

/* eslint-disable @typescript-eslint/no-explicit-any -- mocks of an app's Prisma client */

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
})

export function specTools(data: any): McpToolRegistrar[] {
  return [
    {
      register(server, auth) {
        server.registerTool(
          'get_organization',
          { description: 'Get the current organization', inputSchema: z.object({}) },
          async () => {
            if (!auth.organizationId) {
              return {
                content: [{ type: 'text' as const, text: 'No organization' }],
                isError: true,
              }
            }
            const org = await data.organization.findFirst({
              where: {
                id: auth.organizationId,
                ...(auth.isSuperAdmin ? {} : { members: { some: { userId: auth.userId } } }),
              },
            })
            return text(org)
          },
        )
        if (!auth.organizationId) {
          server.registerTool(
            'list_organizations',
            {
              description: 'List organizations',
              inputSchema: z.object({
                limit: z.coerce.number().min(1).max(100).default(20),
              }),
            },
            async ({ limit }) =>
              text(
                await data.organizationMember.findMany({
                  where: { userId: auth.userId },
                  take: limit,
                }),
              ),
          )
        }
      },
    },
    {
      register(server, auth) {
        server.registerTool(
          'get_profile',
          { description: 'Get the current user profile', inputSchema: z.object({}) },
          async () => text(await data.user.findUnique({ where: { id: auth.userId } })),
        )
      },
    },
  ]
}
