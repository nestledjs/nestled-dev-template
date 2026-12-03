import { ForbiddenException } from '@nestjs/common'
import { GUARDS_METADATA } from '@nestjs/common/constants'
import {
  AccessPolicyGuard,
  ACCESS_POLICY_KEY,
  AUTH_LEVEL_KEY,
  GqlAuthAdminGuard,
} from '@nestled-template/api/utils'
import { AdminDataTokenResolver } from './admin-data-token.resolver'

describe('AdminDataTokenResolver', () => {
  const service = { mintAdminDataToken: jest.fn().mockResolvedValue({ token: 't' }) }
  const config = {
    get: jest.fn((key: string) => (key === 'apiUrl' ? 'https://api.example.com' : undefined)),
  }
  const resolver = new AdminDataTokenResolver(service as never, config as never)
  const superadmin = { id: 'admin-1', isSuperAdmin: true, authGeneration: 5 } as never
  const context = (req: Record<string, unknown> = {}) =>
    ({
      req: {
        headers: {},
        protocol: 'https',
        get: (name: string) => (name === 'host' ? 'web.example.com' : undefined),
        ...req,
      },
    }) as never

  beforeEach(() => service.mintAdminDataToken.mockClear())

  it('is guarded like generated CRUD: superadmin class gate plus the data-browser permission', () => {
    expect(Reflect.getMetadata(GUARDS_METADATA, AdminDataTokenResolver)).toContain(
      GqlAuthAdminGuard,
    )
    expect(Reflect.getMetadata(AUTH_LEVEL_KEY, AdminDataTokenResolver)).toBe('admin')
    const method = AdminDataTokenResolver.prototype.mintAdminDataToken
    expect(Reflect.getMetadata(GUARDS_METADATA, method)).toContain(AccessPolicyGuard)
    expect(Reflect.getMetadata(ACCESS_POLICY_KEY, method)).toMatchObject({
      scope: 'platform',
      permissions: ['platform.data-browser.manage'],
    })
  })

  it('mints for the session user, bound to the MCP endpoint on the public API origin', async () => {
    await resolver.mintAdminDataToken(superadmin, context(), {
      name: 'Claude',
      write: true,
      expiresInDays: 7,
    })

    expect(service.mintAdminDataToken).toHaveBeenCalledWith(
      'admin-1',
      { name: 'Claude', write: true, expiresInDays: 7 },
      5,
      'https://api.example.com/api/mcp',
    )
  })

  it('refuses a request authenticated with an API token', async () => {
    await expect(
      resolver.mintAdminDataToken(superadmin, context({ apiTokenId: 'token-1' }), { name: 'x' }),
    ).rejects.toThrow(ForbiddenException)
    expect(service.mintAdminDataToken).not.toHaveBeenCalled()
  })

  it('refuses while emulating a user', async () => {
    const emulated = { id: 'user-2', isSuperAdmin: true, isEmulating: true } as never
    await expect(resolver.mintAdminDataToken(emulated, context(), { name: 'x' })).rejects.toThrow(
      /emulating/,
    )
    expect(service.mintAdminDataToken).not.toHaveBeenCalled()
  })
})
