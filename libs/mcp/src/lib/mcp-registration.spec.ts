import {
  assertRegistrationFloor,
  DEFAULT_CLIENT_NAME,
  McpRegistrationError,
  validateMcpClientRegistration,
} from './mcp-registration'

function refusal(run: () => unknown): McpRegistrationError {
  try {
    run()
  } catch (err) {
    expect(err).toBeInstanceOf(McpRegistrationError)
    return err as McpRegistrationError
  }
  throw new Error('expected a refusal')
}

describe('validateMcpClientRegistration (the default policy)', () => {
  it.each([
    ['https', 'https://client.example.com/cb', 'https://client.example.com/cb'],
    ['localhost http', 'http://localhost:33418/cb', 'http://localhost:33418/cb'],
    ['127.0.0.1 http', 'http://127.0.0.1/cb', 'http://127.0.0.1/cb'],
    ['[::1] http', 'http://[::1]:8080/cb', 'http://[::1]:8080/cb'],
    ['an origin without a path', 'https://Client.Example.com', 'https://client.example.com/'],
  ])('accepts %s', (_label, uri, stored) => {
    expect(validateMcpClientRegistration({ redirect_uris: [uri] }).redirectUris).toEqual([stored])
  })

  it.each([
    ['plain http to a remote host', 'http://client.example.com/cb'],
    ['a private-use scheme', 'com.example.app:/cb'],
    ['a custom scheme with a host', 'example-editor://oauth/cb'],
    ['credentials', 'https://good.example.com@evil.example.com/cb'],
    ['a bare trailing #', 'https://client.example.com/cb#'],
    ['javascript:', 'javascript:alert(1)'],
    ['data:', 'data:text/html,x'],
    ['a relative URI', 'cb'],
  ])('refuses %s as invalid_redirect_uri', (_label, uri) => {
    expect(refusal(() => validateMcpClientRegistration({ redirect_uris: [uri] })).error).toBe(
      'invalid_redirect_uri',
    )
  })

  it('allows private-use schemes only when asked, stored as sent', () => {
    const relaxed = { allowPrivateUseSchemes: true }
    expect(
      validateMcpClientRegistration(
        { redirect_uris: ['com.Example.App://Cb/a b', 'com.Example.App://Cb/a b'] },
        relaxed,
      ).redirectUris,
    ).toEqual(['com.Example.App://Cb/a b'])
    expect(
      validateMcpClientRegistration({ redirect_uris: ['example-editor://host/cb'] }, relaxed)
        .redirectUris,
    ).toEqual(['example-editor://host/cb'])
    expect(
      validateMcpClientRegistration({ redirect_uris: ['COM.EXAMPLE.APP:/oauth/callback'] }, relaxed)
        .redirectUris,
    ).toEqual(['COM.EXAMPLE.APP:/oauth/callback'])
    for (const uri of ['tel:+15555550100', 'ftp://c.example.com/cb', 'wss://c.example.com/cb']) {
      expect(
        refusal(() => validateMcpClientRegistration({ redirect_uris: [uri] }, relaxed)).error,
      ).toBe('invalid_redirect_uri')
    }
    expect(
      refusal(() =>
        validateMcpClientRegistration({ redirect_uris: ['javascript:alert(1)'] }, relaxed),
      ).error,
    ).toBe('invalid_redirect_uri')
    expect(
      refusal(() =>
        validateMcpClientRegistration({ redirect_uris: ['http://client.example.com/cb'] }, relaxed),
      ).error,
    ).toBe('invalid_redirect_uri')
  })

  it.each([
    ['missing', undefined],
    ['not a list', 'https://client.example.com/cb'],
    ['empty', []],
    ['11 entries', Array.from({ length: 11 }, (_, i) => `https://c.example.com/${i}`)],
  ])('refuses redirect_uris that are %s', (_label, redirectUris) => {
    expect(
      refusal(() => validateMcpClientRegistration({ redirect_uris: redirectUris })).error,
    ).toBe('invalid_redirect_uri')
  })

  it('de-duplicates after normalising, keeping the first order', () => {
    expect(
      validateMcpClientRegistration({
        redirect_uris: [
          'https://b.example.com/cb',
          'https://A.example.com:443/cb',
          'https://a.example.com/cb',
        ],
      }).redirectUris,
    ).toEqual(['https://b.example.com/cb', 'https://a.example.com/cb'])
  })

  it('counts the byte budget over the URIs as stored', () => {
    const long = (i: number) => `https://client.example.com/${i}/${'é'.repeat(700)}`
    expect(
      refusal(() => validateMcpClientRegistration({ redirect_uris: [long(1), long(2)] })).error,
    ).toBe('invalid_redirect_uri')
  })

  it.each([
    [undefined, DEFAULT_CLIENT_NAME],
    [42, DEFAULT_CLIENT_NAME],
    ['   ', DEFAULT_CLIENT_NAME],
    ['  Desktop  ', 'Desktop'],
    ['x'.repeat(100), 'x'.repeat(100)],
  ])('names a client_name of %p %p', (clientName, expected) => {
    expect(
      validateMcpClientRegistration({
        client_name: clientName,
        redirect_uris: ['https://client.example.com/cb'],
      }).clientName,
    ).toBe(expected)
  })

  it('refuses a client_name over 100 characters as invalid_client_metadata', () => {
    expect(
      refusal(() =>
        validateMcpClientRegistration({
          client_name: 'x'.repeat(101),
          redirect_uris: ['https://client.example.com/cb'],
        }),
      ).error,
    ).toBe('invalid_client_metadata')
  })
})

describe('assertRegistrationFloor', () => {
  it('passes a private-use scheme only under a policy that allows it', () => {
    const registration = { clientName: 'Native', redirectUris: ['com.example.app:/cb'] }
    expect(assertRegistrationFloor(registration, { allowPrivateUseSchemes: true })).toEqual(
      registration,
    )
    expect(refusal(() => assertRegistrationFloor(registration)).error).toBe('invalid_redirect_uri')
  })

  it.each([
    ['nothing', undefined],
    ['no URIs', { clientName: 'x', redirectUris: [] }],
    ['a remote http URI', { clientName: 'x', redirectUris: ['http://client.example.com/cb'] }],
    ['a fragment', { clientName: 'x', redirectUris: ['https://client.example.com/cb#'] }],
    ['a script scheme', { clientName: 'x', redirectUris: ['javascript:alert(1)'] }],
    [
      'credentials',
      { clientName: 'x', redirectUris: ['https://good.example.com@evil.example.com/cb'] },
    ],
    [
      'an over-long URI',
      { clientName: 'x', redirectUris: [`https://c.example.com/${'a'.repeat(2048)}`] },
    ],
    [
      'too many bytes',
      {
        clientName: 'x',
        redirectUris: [1, 2, 3].map(i => `https://c.example.com/${i}/${'a'.repeat(1500)}`),
      },
    ],
  ])('refuses %s', (_label, registration) => {
    expect(refusal(() => assertRegistrationFloor(registration)).error).toBe('invalid_redirect_uri')
  })

  it('refuses a registration without a string client name', () => {
    expect(
      refusal(() =>
        assertRegistrationFloor({ clientName: 1, redirectUris: ['https://c.example.com/cb'] }),
      ).error,
    ).toBe('invalid_client_metadata')
  })
})
