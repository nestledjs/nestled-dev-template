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

// Names a downstream app had hidden by the 0.4 substring pattern; none is a secret. "otp" inside
// n-o-t-p, "hash" inside has-H once lowercased, "token" naming facts about tokens, and other
// substrings the 0.4 pattern caught.
const NOT_SECRET = `
  doNotPublish do_not_publish notPublishableReason isNotPrimary hasHeadphones hasHelmet
  has_helmet hashtag tokenTtlHours token_ttl_hours apiTokensCount api_tokens_count
  tokenExpiresAt tokenType basalt footprintArea isSaltwater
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

describe('the default redaction rule (whole words, 0.5.0)', () => {
  it.each(NOT_SECRET)('does not redact %s', name => {
    expect(redacted(name)).toBe(false)
  })

  it.each(SECRET)('redacts %s', name => {
    expect(redacted(name)).toBe(true)
  })

  it('keeps both lists complete', () => {
    expect(NOT_SECRET).toHaveLength(17)
    expect(SECRET).toHaveLength(48)
  })
})
