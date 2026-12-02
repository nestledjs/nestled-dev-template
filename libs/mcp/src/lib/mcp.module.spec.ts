import {
  CanActivate,
  ExecutionContext,
  INestApplication,
  Injectable,
  Module,
  ModuleMetadata,
  SetMetadata,
} from '@nestjs/common'
import { APP_GUARD, Reflector } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerModule } from '@nestjs/throttler'
import * as express from 'express'
import { createHash } from 'node:crypto'
import { McpModule } from './mcp.module'
import { McpController } from './mcp.controller'
import { McpOAuthController } from './mcp-oauth.controller'
import { MCP_MODULE_OPTIONS, type McpModuleOptions } from './mcp-options'
import { createSpecOptions } from '../testing/prisma-shaped-host'

const LEVEL_KEY = 'spec:level'
const SpecPublic = () => SetMetadata(LEVEL_KEY, 'public')

/** A fail-closed global guard like an app's: only routes marked public get through. */
@Injectable()
class FailClosedGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    return (
      this.reflector.getAllAndOverride(LEVEL_KEY, [context.getHandler(), context.getClass()]) ===
      'public'
    )
  }
}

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

async function start(imports: NonNullable<ModuleMetadata['imports']>): Promise<INestApplication> {
  const moduleRef = await Test.createTestingModule({
    imports: [
      ThrottlerModule.forRoot({ throttlers: [{ name: 'signup', ttl: 3_600_000, limit: 3 }] }),
      ...imports,
    ],
    providers: [{ provide: APP_GUARD, useClass: FailClosedGuard }],
  }).compile()
  const app = moduleRef.createNestApplication({ bodyParser: false, logger: false })
  app.use(express.json())
  app.setGlobalPrefix('api')
  await app.init()
  return app
}

async function listen(app: INestApplication): Promise<string> {
  await app.listen(0, '127.0.0.1')
  return (await app.getUrl()).replace('[::1]', '127.0.0.1')
}

describe('McpModule', () => {
  afterEach(() => {
    // The decorators are applied to the shared controller classes; clear them between cases.
    Reflect.deleteMetadata(LEVEL_KEY, McpController)
    Reflect.deleteMetadata(LEVEL_KEY, McpOAuthController)
  })

  it('applies classDecorators to both controllers, so a fail-closed guard lets them through', async () => {
    const app = await start([
      McpModule.forRoot({ ...createSpecOptions({ data }), classDecorators: [SpecPublic()] }),
    ])
    const origin = await listen(app)

    const metadata = await fetch(`${origin}/api/mcp/.well-known/oauth-protected-resource`)
    expect(metadata.status).toBe(200)
    const endpoint = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(endpoint.status).toBe(401)
    await app.close()
  })

  it('leaves the controllers undecorated without classDecorators', async () => {
    const app = await start([McpModule.forRoot(createSpecOptions({ data }))])
    const origin = await listen(app)

    const metadata = await fetch(`${origin}/api/mcp/.well-known/oauth-protected-resource`)
    expect(metadata.status).toBe(403)
    await app.close()
  })

  it('builds its options with forRootAsync from injected providers', async () => {
    const CONFIG = 'SPEC_CONFIG'
    @Module({
      providers: [{ provide: CONFIG, useValue: { realm: 'Spec Realm' } }],
      exports: [CONFIG],
    })
    class ConfigModule {}

    const useFactory = jest.fn((config: { realm: string }): McpModuleOptions => ({
      ...createSpecOptions({ data }),
      realm: config.realm,
    }))
    const app = await start([
      McpModule.forRootAsync({
        imports: [ConfigModule],
        inject: [CONFIG],
        useFactory,
        classDecorators: [SpecPublic()],
      }),
    ])
    const origin = await listen(app)

    expect(useFactory).toHaveBeenCalledWith({ realm: 'Spec Realm' })
    expect(app.get(MCP_MODULE_OPTIONS).realm).toBe('Spec Realm')
    const endpoint = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    expect(endpoint.headers.get('www-authenticate')).toMatch(/^Bearer realm="Spec Realm", /)
    await app.close()
  })

  it('serves the caller resolveCaller returns, to every tool registrar', async () => {
    const register = jest.fn()
    const resolveCaller = jest.fn((req: express.Request) =>
      req.headers['x-spec-user']
        ? { userId: String(req.headers['x-spec-user']), organizationId: null, isSuperAdmin: false }
        : null,
    )
    const app = await start([
      McpModule.forRoot({
        ...createSpecOptions({ data }),
        tools: [{ register }],
        resolveCaller,
        classDecorators: [SpecPublic()],
      }),
    ])
    const origin = await listen(app)

    const response = await fetch(`${origin}/api/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-spec-user': 'user-9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })

    expect(response.status).toBe(200)
    expect(register).toHaveBeenCalledWith(expect.anything(), {
      userId: 'user-9',
      organizationId: null,
      isSuperAdmin: false,
    })
    await app.close()
  })

  describe('OAuth over HTTP (0.3.0)', () => {
    const VERIFIER = 'fake-pkce-verifier-for-tests-only-0000000000000'
    const CHALLENGE = createHash('sha256').update(VERIFIER).digest('base64url')
    const REDIRECT_URI = 'http://127.0.0.1:9999/callback'

    function flowData() {
      const clients = new Map<string, any>()
      return {
        user: {
          findUnique: jest.fn(async ({ select }: any) =>
            select?.emails
              ? { firstName: 'Ada', lastName: null, emails: [] }
              : { id: 'user-1', authGeneration: 0, isActive: true },
          ),
        },
        userSession: {
          findUnique: jest.fn(async () => ({ isValid: true, userId: 'user-1', expiresAt: null })),
        },
        organizationMember: { findMany: jest.fn(async () => []), findFirst: jest.fn() },
        mcpOAuthClient: {
          create: jest.fn(async ({ data: row }: any) => (clients.set(row.id, row), row)),
          findUnique: jest.fn(async ({ where }: any) => clients.get(where.id) ?? null),
          updateMany: jest.fn(async () => ({ count: 1 })),
          deleteMany: jest.fn(async () => ({ count: 0 })),
        },
      }
    }

    it('runs register, authorize, consent and token for one user under the default limits', async () => {
      const createAccessToken = jest.fn(async () => 'fake-issued-token')
      const options = createSpecOptions({
        data: flowData(),
        jwtService: {
          verify: (token: string) => {
            if (token !== 'fake-session') throw new Error('invalid')
            return { userId: 'user-1', sessionId: 'session-1', authGeneration: 0 }
          },
        },
        config: {
          get: (key: string) => (key === 'siteUrl' ? 'https://app.example.com' : undefined),
        },
      })
      const app = await start([
        McpModule.forRoot({
          ...options,
          oauth: { ...options.oauth, createAccessToken },
          classDecorators: [SpecPublic()],
        }),
      ])
      const origin = await listen(app)
      const cookie = { cookie: '__session=fake-session' }

      const registered = await fetch(`${origin}/api/mcp/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ client_name: 'Spec Client', redirect_uris: [REDIRECT_URI] }),
      })
      expect(registered.status).toBe(201)
      const { client_id: clientId } = await registered.json()

      const authorizeUrl = new URL(`${origin}/api/mcp/authorize`)
      authorizeUrl.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_challenge: CHALLENGE,
        code_challenge_method: 'S256',
        state: 'spec-state',
      }).toString()
      const authorized = await fetch(authorizeUrl, { headers: cookie, redirect: 'manual' })
      expect(authorized.status).toBe(302)
      const requestId = new URL(authorized.headers.get('location') as string).searchParams.get(
        'request',
      ) as string

      const pending = await fetch(`${origin}/api/mcp/authorize/pending?request=${requestId}`, {
        headers: cookie,
      })
      const { csrfToken } = await pending.json()
      const decided = await fetch(`${origin}/api/mcp/authorize/decision`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...cookie },
        body: JSON.stringify({ request: requestId, csrf_token: csrfToken, decision: 'approve' }),
      })
      expect(decided.status).toBe(200)
      const code = new URL((await decided.json()).redirect_to).searchParams.get('code') as string

      const token = await fetch(`${origin}/api/mcp/token`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT_URI,
          code_verifier: VERIFIER,
          client_id: clientId,
        }),
      })
      expect(token.status).toBe(200)
      expect(token.headers.get('cache-control')).toBe('no-store')
      expect(await token.json()).toMatchObject({ access_token: 'fake-issued-token' })
      expect(createAccessToken).toHaveBeenCalledWith(
        expect.objectContaining({
          client: { clientId, clientName: 'Spec Client', kind: 'registered' },
          scope: 'openid',
        }),
      )
      await app.close()
    })

    it('answers a /token flood with 429, Retry-After and an OAuth JSON error', async () => {
      const app = await start([
        McpModule.forRoot({
          ...createSpecOptions({ data }),
          oauthRateLimits: { tokenPerIp: { limit: 5, windowSeconds: 60 } },
          classDecorators: [SpecPublic()],
        }),
      ])
      const origin = await listen(app)
      const post = () =>
        fetch(`${origin}/api/mcp/token`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ grant_type: 'authorization_code', code: 'x', client_id: 'y' }),
        })

      for (let i = 0; i < 5; i++) expect((await post()).status).toBe(400)
      const flooded = await post()

      expect(flooded.status).toBe(429)
      expect(Number(flooded.headers.get('retry-after'))).toBeGreaterThan(0)
      expect(flooded.headers.get('content-type')).toMatch(/application\/json/)
      expect(await flooded.json()).toEqual({
        error: 'temporarily_unavailable',
        error_description: expect.stringContaining('retry after'),
      })
      await app.close()
    })
  })
})
