import type { ConfigService } from '@nestjs/config'
import type { JwtService } from '@nestjs/jwt'
import type { Request } from 'express'
import type {
  McpConsentOrganization,
  McpOAuthClientRecord,
  McpOAuthClientStore,
  McpOAuthHost,
} from '@nestledjs/mcp'
import type { ApiCoreDataAccessService } from '@nestled-template/api/core/data-access'
import { sessionCookieName } from '@nestled-template/api/config'
import { orderSessionTokensNewestFirst, requestCookieValues } from '@nestled-template/api/utils'
import type { ApiTokensService } from '../api-tokens/api-tokens.service'
import { AuthTokenClaims, isAuthTokenCurrent } from '../auth/auth-token-claims'

const CLIENT_SELECT = { id: true, clientName: true, redirectUris: true } as const

/** McpOAuthClient rows: Dynamic Client Registrations, shared by every API instance. */
class PrismaMcpOAuthClientStore implements McpOAuthClientStore {
  constructor(private readonly data: ApiCoreDataAccessService) {}

  create(record: McpOAuthClientRecord): Promise<McpOAuthClientRecord> {
    return this.data.mcpOAuthClient.create({ data: record, select: CLIENT_SELECT })
  }

  find(id: string): Promise<McpOAuthClientRecord | null> {
    return this.data.mcpOAuthClient.findUnique({ where: { id }, select: CLIENT_SELECT })
  }

  async touch(id: string, usedAt: Date): Promise<void> {
    await this.data.mcpOAuthClient.updateMany({ where: { id }, data: { lastUsedAt: usedAt } })
  }

  async prune(criteria: { neverUsedCreatedBefore: Date; lastUsedBefore: Date }): Promise<number> {
    const { count } = await this.data.mcpOAuthClient.deleteMany({
      where: {
        OR: [
          { lastUsedAt: null, createdAt: { lt: criteria.neverUsedCreatedBefore } },
          { lastUsedAt: { lt: criteria.lastUsedBefore } },
        ],
      },
    })
    return count
  }
}

/**
 * libs/mcp/src/testing/prisma-shaped-host.ts (nestled-dev-template only) mirrors this class for the
 * package's specs: change it in the same commit as this one.
 *
 * The template's side of the @nestledjs/mcp OAuth authorization server: sessions are the API's
 * session cookie and JWTs, accounts and organizations are Prisma rows, and the token a client gets
 * is an API token bound to the MCP endpoint.
 */
export class TemplateMcpHost implements McpOAuthHost<AuthTokenClaims> {
  readonly clients: McpOAuthClientStore

  constructor(
    private readonly data: ApiCoreDataAccessService,
    private readonly apiTokensService: Pick<ApiTokensService, 'generateApiToken'>,
    private readonly jwtService: Pick<JwtService, 'verify'>,
    private readonly config: Pick<ConfigService, 'get'>,
  ) {
    this.clients = new PrismaMcpOAuthClientStore(data)
  }

  /** Every session cookie on the request, newest first by unverified `iat`. */
  sessionTokens(req: Request): string[] {
    return orderSessionTokensNewestFirst(requestCookieValues(req, sessionCookieName()))
  }

  /** Throws when the token does not verify, which the package treats as "not this one". */
  verifySessionToken(token: string): AuthTokenClaims {
    return this.jwtService.verify<AuthTokenClaims>(token)
  }

  /**
   * The same check JwtStrategy applies, for the session cookie /authorize reads directly: pass
   * claims only from a verified token. A deactivated account's session is not current.
   */
  async isSessionCurrent(claims: AuthTokenClaims): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: claims.userId },
      select: { id: true, authGeneration: true, isActive: true },
    })
    // JwtStrategy refuses a deactivated account's session; so does /authorize.
    if (!user || user.isActive === false) return false
    return isAuthTokenCurrent(this.data, claims, user)
  }

  /**
   * Whether the account exists and is not deactivated: the check JwtStrategy applies to every
   * session and API token, applied by /token before it issues one.
   */
  async isUserActive(userId: string): Promise<boolean> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      select: { isActive: true },
    })
    return !!user && user.isActive !== false
  }

  async listUserOrganizations(userId: string): Promise<McpConsentOrganization[]> {
    const memberships = await this.data.organizationMember.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
      select: { organization: { select: { id: true, name: true } } },
    })
    return memberships.map(m => ({ id: m.organization.id, name: m.organization.name }))
  }

  async getAccountSummary(userId: string): Promise<{ name: string | null; email: string | null }> {
    const user = await this.data.user.findUnique({
      where: { id: userId },
      select: {
        firstName: true,
        lastName: true,
        emails: {
          orderBy: [{ primary: 'desc' }, { createdAt: 'asc' }],
          take: 1,
          select: { email: true },
        },
      },
    })
    const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ').trim()
    return { name: name || null, email: user?.emails[0]?.email ?? null }
  }

  async validateOrgMembership(userId: string, organizationId: string): Promise<boolean> {
    const membership = await this.data.organizationMember.findFirst({
      where: { userId, organizationId },
      select: { id: true },
    })
    return !!membership
  }

  /**
   * An API token for the MCP client, bound to `resource` (the MCP endpoint): it is accepted at
   * `/api/mcp` and nowhere else.
   */
  async createAccessToken(params: {
    userId: string
    organizationId: string | null
    authGeneration: number
    resource: string
  }): Promise<string> {
    const result = await this.apiTokensService.generateApiToken(
      params.userId,
      {
        name: `MCP (${new Date().toISOString()})`,
        organizationId: params.organizationId ?? undefined,
      },
      params.authGeneration,
      { resource: params.resource },
    )
    return result.token
  }

  /** API_URL is the origin only (no `/api` suffix — see libs/api/config/src/lib/validation.ts). */
  apiUrl(): string | undefined {
    return this.config.get<string>('apiUrl')
  }

  siteUrl(): string | undefined {
    return this.config.get<string>('siteUrl')
  }
}
