import { configuration } from './configuration'
import { redactConfig } from './redact-config'

describe('redactConfig', () => {
  const saved = process.env['API_COOKIE_SECRET']
  afterAll(() => {
    if (saved === undefined) delete process.env['API_COOKIE_SECRET']
    else process.env['API_COOKIE_SECRET'] = saved
  })

  it('keeps the cookie signing secret out of the DEBUG_CONFIG cookie dump', () => {
    process.env['API_COOKIE_SECRET'] = 'cookie-signing-secret-do-not-log'
    const cookie = configuration().api.cookie

    const logged = JSON.stringify(redactConfig(cookie))

    expect(logged).not.toContain('cookie-signing-secret-do-not-log')
    expect(JSON.parse(logged)).toMatchObject({
      name: cookie.name,
      secret: '[set]',
      options: { httpOnly: true, path: '/' },
    })
  })

  it('redacts secret-looking keys at any depth and says whether they are set', () => {
    const redacted = redactConfig({
      turnstile: { secretKey: 'ts-secret', enabled: true },
      smtp: { user: 'mailer', password: '' },
      providers: [{ name: 'a', apiKey: 'k-1', privateKey: undefined }],
      accessToken: 'tok',
      port: 3000,
    })

    expect(redacted).toEqual({
      turnstile: { secretKey: '[set]', enabled: true },
      smtp: { user: 'mailer', password: '[unset]' },
      providers: [{ name: 'a', apiKey: '[set]', privateKey: '[unset]' }],
      accessToken: '[set]',
      port: 3000,
    })
  })

  it('does not modify the object it is given', () => {
    const input = { secret: 'value', nested: { token: 'value' } }

    redactConfig(input)

    expect(input).toEqual({ secret: 'value', nested: { token: 'value' } })
  })
})
