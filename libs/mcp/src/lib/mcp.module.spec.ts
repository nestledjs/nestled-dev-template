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
})
