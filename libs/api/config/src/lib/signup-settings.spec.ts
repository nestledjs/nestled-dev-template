import { configuration, publicSignupEnabled } from './configuration'

describe('PUBLIC_SIGNUP_ENABLED', () => {
  it('defaults to open', () => {
    expect(publicSignupEnabled({})).toBe(true)
  })

  it('reads PUBLIC_SIGNUP_ENABLED', () => {
    expect(publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'false' })).toBe(false)
    expect(publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'true' })).toBe(true)
  })

  it('falls back to the older PUBLIC_REGISTRATION_ENABLED', () => {
    expect(publicSignupEnabled({ PUBLIC_REGISTRATION_ENABLED: 'false' })).toBe(false)
  })

  it('prefers PUBLIC_SIGNUP_ENABLED when both are set', () => {
    expect(
      publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'true', PUBLIC_REGISTRATION_ENABLED: 'false' }),
    ).toBe(true)
    expect(
      publicSignupEnabled({ PUBLIC_SIGNUP_ENABLED: 'false', PUBLIC_REGISTRATION_ENABLED: 'true' }),
    ).toBe(false)
  })
})

describe('signup hardening settings', () => {
  const ENV = { ...process.env }
  const KEYS = [
    'REQUIRE_EMAIL_VERIFICATION',
    'UNVERIFIED_ACCOUNT_CLEANUP_ENABLED',
    'UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS',
    'UNVERIFIED_ACCOUNT_DELETE_DAYS',
    'CLEANUP_EXCLUDED_EMAIL_DOMAINS',
    'LOGIN_THROTTLE_LIMIT',
    'LOGIN_THROTTLE_TTL',
  ]

  beforeEach(() => {
    for (const key of KEYS) delete process.env[key]
  })

  afterEach(() => {
    for (const key of KEYS) delete process.env[key]
    Object.assign(process.env, ENV)
  })

  it('requires verification, keeps the cleanup off, and limits logins to 10 per 15 minutes by default', () => {
    const config = configuration()
    expect(config.signupProtection.requireEmailVerification).toBe(true)
    expect(config.signupProtection.loginThrottle).toMatchObject({ ttlSeconds: 900, limit: 10 })
    expect(config.unverifiedAccountCleanup).toEqual({
      enabled: false,
      deactivateDays: 7,
      deleteDays: 30,
      excludedEmailDomains: [],
    })
  })

  it('reads the excluded domains as a trimmed, lower-cased list', () => {
    process.env['CLEANUP_EXCLUDED_EMAIL_DOMAINS'] = ' Agents.Example.com, ,service.example.com '
    process.env['UNVERIFIED_ACCOUNT_CLEANUP_ENABLED'] = 'true'
    expect(configuration().unverifiedAccountCleanup).toMatchObject({
      enabled: true,
      excludedEmailDomains: ['agents.example.com', 'service.example.com'],
    })
  })
})
