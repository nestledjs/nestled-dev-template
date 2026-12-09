import { UserExtensionResolver } from './user-extension.resolver'

jest.mock('./auth.service', () => ({ AuthService: class AuthService {} }))

describe('UserExtensionResolver.hasPassword', () => {
  const resolver = new UserExtensionResolver({} as any)
  const as = (id?: string) => ({ req: { user: id ? { id } : undefined } }) as any

  it("tells the caller whether their own account has a password, never the password's hash", () => {
    expect(
      resolver.hasPassword({ id: 'user-1', password: 'stored-hash' } as any, as('user-1')),
    ).toBe(true)
    expect(resolver.hasPassword({ id: 'user-1', password: null } as any, as('user-1'))).toBe(false)
    expect(resolver.hasPassword({ id: 'user-1', password: '' } as any, as('user-1'))).toBe(false)
  })

  it("answers nothing about someone else's account", () => {
    const other = { id: 'user-2', password: 'stored-hash' } as any

    expect(resolver.hasPassword(other, as('user-1'))).toBeNull()
    expect(resolver.hasPassword({ id: 'user-2', password: null } as any, as('user-1'))).toBeNull()
  })

  it('answers nothing to a caller who is not signed in', () => {
    const row = { id: 'user-1', password: 'stored-hash' } as any

    expect(resolver.hasPassword(row, as())).toBeNull()
    expect(resolver.hasPassword(row, {} as any)).toBeNull()
  })

  it('answers nothing from a row that does not carry the credential column', () => {
    // A row selected without `password` says nothing either way: null, not "no password".
    expect(resolver.hasPassword({ id: 'user-1' } as any, as('user-1'))).toBeNull()
  })
})
