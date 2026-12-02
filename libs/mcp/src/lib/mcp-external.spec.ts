import { INestApplication, Module, ModuleMetadata } from '@nestjs/common'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import * as express from 'express'
import { McpModule } from './mcp.module'
import { McpOAuthService } from './mcp-oauth.service'
import type { McpExternalModuleOptions } from './mcp-options'
import { mcpRootWellKnownRewrite } from './mcp-well-known'
import { requestOrigin } from './mcp-resource'
import { createSpecOptions } from '../testing/prisma-shaped-host'

const ISSUER = 'https://id.example.com/oidc'
const TOKEN = 'fake-external-access-token'
const STAFF = { userId: 'staff-1', organizationId: null, isSuperAdmin: false }

const data = {
  user: { findUnique: jest.fn() },
  organizationMember: { findMany: jest.fn(), findFirst: jest.fn() },
  mcpOAuthClient: {
    create: jest.fn(),
    findUnique: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  },
}

/** The verifier an app with its own authorization server would write, reduced to a lookup. */
const verifyAccessToken = jest.fn(async (token: string) => {
  if (token === TOKEN) return STAFF
  if (token === 'fake-userless-token') return {} as typeof STAFF
  if (token === 'fake-no-grant-token') {
    return { denied: 'forbidden' as const, reason: 'No MCP tools.', code: 'NO_MCP_GRANT' }
  }
  return null
})

function externalOptions(
  overrides: Partial<McpExternalModuleOptions> = {},
): McpExternalModuleOptions {
  return {
    serverInfo: { name: 'spec', version: '1.0.0' },
    tools: [],
    // The spec's server listens on a random port; a real app returns its configured origin.
    resolveBaseUrl: req => requestOrigin(req),
    externalAuthorizationServer: { issuer: ISSUER, verifyAccessToken },
    ...overrides,
  }
}

async function start(imports: NonNullable<ModuleMetadata['imports']>): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot({ throttlers: [{ name: 'signup', ttl: 3_600_000, limit: 3 }] }),
      ...imports,
    ],
  }).compile()
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false })
  app.use(express.json())
  app.use(mcpRootWellKnownRewrite)
  app.setGlobalPrefix('api')
  await app.init()
  await app.listen(0, '127.0.0.1')
  return app
}

async function originOf(app: INestApplication): Promise<string> {
  return (await app.getUrl()).replace('[::1]', '127.0.0.1')
}

const toolsList = (headers: Record<string, string> = {}) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
})

describe('external authorization server mode', () => {
  let app: INestApplication | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
    verifyAccessToken.mockClear()
  })

  it('registers none of the OAuth routes', async () => {
    app = await start([McpModule.forRoot(externalOptions())])
    const origin = await originOf(app)

    const probes: Array<[string, string]> = [
      ['POST', '/api/mcp/register'],
      ['GET', '/api/mcp/authorize?client_id=x'],
      ['GET', '/api/mcp/authorize/pending?request=x'],
      ['POST', '/api/mcp/authorize/decision'],
      ['POST', '/api/mcp/token'],
      ['GET', '/api/mcp/jwks'],
      ['GET', '/api/mcp/.well-known/oauth-authorization-server'],
      ['GET', '/api/mcp/.well-known/openid-configuration'],
      ['GET', '/.well-known/oauth-authorization-server/api/mcp'],
    ]
    for (const [method, path] of probes) {
      const response = await fetch(`${origin}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        body: method === 'POST' ? '{}' : undefined,
      })
      expect([path, response.status]).toEqual([path, 404])
    }
    expect(() => app?.get(McpOAuthService)).toThrow()
  })

  it('publishes protected-resource metadata naming the external issuer, at both URLs', async () => {
    app = await start([
      McpModule.forRoot(
        externalOptions({
          protectedResourceMetadata: {
            scopesSupported: ['openid', 'mcp'],
            resourceName: 'Example API',
            resourceDocumentation: 'https://docs.example.com/mcp',
            headers: { 'Cache-Control': 'public, max-age=60' },
          },
        }),
      ),
    ])
    const origin = await originOf(app)

    for (const path of [
      '/api/mcp/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/api/mcp',
    ]) {
      const response = await fetch(`${origin}${path}`)
      expect(response.status).toBe(200)
      expect(response.headers.get('cache-control')).toBe('public, max-age=60')
      expect(await response.json()).toEqual({
        resource: `${origin}/api/mcp`,
        authorization_servers: [ISSUER],
        bearer_methods_supported: ['header'],
        scopes_supported: ['openid', 'mcp'],
        resource_name: 'Example API',
        resource_documentation: 'https://docs.example.com/mcp',
      })
    }
  })

  it('reads a per-request issuer, and fails closed on one that is not a URL', async () => {
    const issuer = jest.fn((req: express.Request) =>
      req.headers['x-spec-broken'] ? 'not a url' : `${ISSUER}/tenant`,
    )
    app = await start([
      McpModule.forRoot(
        externalOptions({ externalAuthorizationServer: { issuer, verifyAccessToken } }),
      ),
    ])
    const origin = await originOf(app)
    const url = `${origin}/api/mcp/.well-known/oauth-protected-resource`

    expect((await (await fetch(url)).json()).authorization_servers).toEqual([`${ISSUER}/tenant`])
    expect((await fetch(url, { headers: { 'x-spec-broken': '1' } })).status).toBe(500)
  })

  it('challenges a request without a bearer token, naming the metadata and the scope', async () => {
    app = await start([
      McpModule.forRoot(
        externalOptions({
          protectedResourceMetadata: { scopesSupported: ['openid', 'mcp'], location: 'endpoint' },
        }),
      ),
    ])
    const origin = await originOf(app)

    const response = await fetch(`${origin}/api/mcp`, toolsList())

    expect(response.status).toBe(401)
    expect(response.headers.get('www-authenticate')).toBe(
      `Bearer realm="MCP", resource_metadata="${origin}/api/mcp/.well-known/oauth-protected-resource", scope="openid mcp"`,
    )
    expect(verifyAccessToken).not.toHaveBeenCalled()
  })

  it('serves the caller verifyAccessToken returns, and refuses what it refuses', async () => {
    const register = jest.fn()
    app = await start([McpModule.forRoot(externalOptions({ tools: [{ register }] }))])
    const origin = await originOf(app)

    const served = await fetch(`${origin}/api/mcp`, toolsList({ authorization: `Bearer ${TOKEN}` }))
    expect(served.status).toBe(200)
    expect(verifyAccessToken).toHaveBeenCalledWith(TOKEN, expect.anything())
    expect(register).toHaveBeenCalledWith(expect.anything(), STAFF)

    const unknown = await fetch(
      `${origin}/api/mcp`,
      toolsList({ authorization: 'Bearer fake-unknown-token' }),
    )
    expect(unknown.status).toBe(401)
    expect(unknown.headers.get('www-authenticate')).toContain('error="invalid_token"')
    expect(unknown.headers.get('www-authenticate')).toContain(
      `resource_metadata="${origin}/.well-known/oauth-protected-resource/api/mcp"`,
    )

    const userless = await fetch(
      `${origin}/api/mcp`,
      toolsList({ authorization: 'Bearer fake-userless-token' }),
    )
    expect(userless.status).toBe(401)

    const denied = await fetch(
      `${origin}/api/mcp`,
      toolsList({ authorization: 'Bearer fake-no-grant-token' }),
    )
    expect(denied.status).toBe(403)
    expect(denied.headers.get('www-authenticate')).toContain('error="insufficient_scope"')
    expect(await denied.json()).toEqual({
      error: 'Forbidden',
      message: 'No MCP tools.',
      code: 'NO_MCP_GRANT',
    })
  })

  it('takes the mode from forRootAsync', async () => {
    @Module({ providers: [{ provide: 'ISSUER', useValue: ISSUER }], exports: ['ISSUER'] })
    class IssuerModule {}
    app = await start([
      McpModule.forRootAsync({
        authorizationServer: 'external',
        imports: [IssuerModule],
        inject: ['ISSUER'],
        useFactory: (issuer: string) =>
          externalOptions({ externalAuthorizationServer: { issuer, verifyAccessToken } }),
      }),
    ])
    const origin = await originOf(app)

    expect((await fetch(`${origin}/api/mcp/token`, { method: 'POST' })).status).toBe(404)
    const metadata = await fetch(`${origin}/api/mcp/.well-known/oauth-protected-resource`)
    expect((await metadata.json()).authorization_servers).toEqual([ISSUER])
  })

  describe('refuses a configuration that does not match its mode', () => {
    const compile = (imports: NonNullable<ModuleMetadata['imports']>) =>
      Test.createTestingModule({ imports }).compile()

    it('external options in a module defined for the built-in server', async () => {
      await expect(
        compile([McpModule.forRootAsync({ useFactory: () => externalOptions() })]),
      ).rejects.toThrow(/authorizationServer: 'external'/)
    })

    it('the built-in server without oauth', async () => {
      await expect(
        compile([
          McpModule.forRootAsync({
            useFactory: () => ({ serverInfo: { name: 'x', version: '1' }, tools: [] }) as never,
          }),
        ]),
      ).rejects.toThrow(/needs the `oauth` option/)
    })

    it('an external server alongside oauth or resolveCaller', async () => {
      const oauth = createSpecOptions({ data }).oauth
      await expect(
        compile([
          McpModule.forRootAsync({
            authorizationServer: 'external',
            useFactory: () => ({ ...externalOptions(), oauth }) as never,
          }),
        ]),
      ).rejects.toThrow(/leave it out/)
      await expect(
        compile([
          McpModule.forRootAsync({
            authorizationServer: 'external',
            useFactory: () => ({ ...externalOptions(), resolveCaller: () => null }) as never,
          }),
        ]),
      ).rejects.toThrow(/leave resolveCaller out/)
    })

    it('an issuer that is not an https URL', async () => {
      for (const issuer of [
        'http://id.example.com',
        'https://id.example.com/#x',
        'https://id.example.com/oidc?tenant=example',
        'https://id.example.com/oidc?',
        'nope',
      ]) {
        await expect(
          compile([
            McpModule.forRoot(
              externalOptions({ externalAuthorizationServer: { issuer, verifyAccessToken } }),
            ),
          ]),
        ).rejects.toThrow(/issuer must be an absolute https URL/)
      }
    })

    it('external mode without resolveBaseUrl', async () => {
      await expect(
        compile([McpModule.forRoot(externalOptions({ resolveBaseUrl: undefined }))]),
      ).rejects.toThrow(/externalAuthorizationServer needs resolveBaseUrl/)
    })

    it('external mode without externalAuthorizationServer', async () => {
      await expect(
        compile([
          McpModule.forRootAsync({
            authorizationServer: 'external',
            useFactory: () => createSpecOptions({ data }),
          }),
        ]),
      ).rejects.toThrow(/needs externalAuthorizationServer/)
    })
  })
})
