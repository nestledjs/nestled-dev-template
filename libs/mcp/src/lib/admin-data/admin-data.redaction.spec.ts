import { buildAdminDataCatalog } from './admin-data.catalog'

/** Whether the default rule redacts a String scalar of this name, through the catalog. */
function redacted(name: string): boolean {
  const catalog = buildAdminDataCatalog([
    {
      name: 'Thing',
      modelPropertyName: 'thing',
      fields: [
        { name: 'id', kind: 'scalar', type: 'String', isId: true },
        { name, kind: 'scalar', type: 'String' },
      ],
    },
  ])
  return catalog.models.get('Thing')?.redactedFields.includes(name) === true
}

// Field names as whitespace-separated lists, so no line pairs a credential-like name with a value.

// Ordinary names the old substring pattern hid; none is a secret. "otp" inside n-o-t-p, "hash"
// inside has-H once lowercased, "token" naming facts about tokens, and ordinary words that begin or
// end with otp, hash or salt (the exceptions to the run-together rule).
const NOT_SECRET = `
  doNotPublish do_not_publish notPublishableReason isNotPrimary hasHeadphones hasHelmet
  has_helmet hashtag tokenTtlHours token_ttl_hours apiTokensCount api_tokens_count
  tokenExpiresAt tokenType basalt footprintArea isSaltwater footprint hashtags
`
  .trim()
  .split(/\s+/)

// camelCase, snake_case, SCREAMING_CASE, acronyms, run-together lowercase, and what the 0.4
// pattern covered and still does.
const SECRET = `
  otp otpSecret totpSecret passwordHash hash refreshToken accessToken apiKey secret
  webhookSecret tokenHash password twoFactorSecret recoveryCodes otp_secret totp_secret
  password_hash refresh_token access_token api_key webhook_secret token_hash
  two_factor_secret recovery_codes API_KEY OTP APIKey userOTPCode apikey refreshtoken
  passwordhash webhooksecret token tokens resetTOKEN tokenValue secrets hashedPassword
  passwd salt passwordSalt otpCode credentialId credentials privateKey private_key
  refreshHash recoveryEmail
`
  .trim()
  .split(/\s+/)

// Run-together words: secret words inside one word, and otp, hash or salt at either end of one.
const RUN_TOGETHER_SECRET = `
  otpauth_url otpauthUrl OTPAUTH_URL tokenvalue stripesecretkey STRIPESECRETKEY privatekeypem
  webhooksecretkey clientsecretvalue recoverycodes credentialsjson saltvalue
`
  .trim()
  .split(/\s+/)

// What a token is, not a fact about it: a token row's id, a revocation counter.
const TOKEN_IDENTITY = `
  tokenId tokenVersion refreshTokenId token_id token_version
`
  .trim()
  .split(/\s+/)

describe('the default redaction rule (whole words, 0.5.0)', () => {
  it.each(NOT_SECRET)('does not redact %s', name => {
    expect(redacted(name)).toBe(false)
  })

  it.each(SECRET)('redacts %s', name => {
    expect(redacted(name)).toBe(true)
  })

  it.each(RUN_TOGETHER_SECRET)('redacts the run-together %s', name => {
    expect(redacted(name)).toBe(true)
  })

  it.each(TOKEN_IDENTITY)('redacts %s (a token id or version is not metadata)', name => {
    expect(redacted(name)).toBe(true)
  })

  it('keeps every list complete', () => {
    expect(NOT_SECRET).toHaveLength(19)
    expect(SECRET).toHaveLength(48)
    expect(RUN_TOGETHER_SECRET).toHaveLength(12)
    expect(TOKEN_IDENTITY).toHaveLength(5)
  })
})
