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

describe('the default redaction rule (whole words, 0.5.0)', () => {
  // Field names a downstream app had hidden by the 0.4 substring pattern. None is a secret.
  it.each([
    // "otp" inside n-o-t-p
    ['doNotPublish'],
    ['do_not_publish'],
    ['notPublishableReason'],
    ['isNotPrimary'],
    // "hash" inside has-H... once lowercased
    ['hasHeadphones'],
    ['hasHelmet'],
    ['has_helmet'],
    ['hashtag'],
    // "token" naming facts about tokens, not a token
    ['tokenTtlHours'],
    ['token_ttl_hours'],
    ['apiTokensCount'],
    ['api_tokens_count'],
    ['tokenExpiresAt'],
    ['tokenType'],
    // other substrings the 0.4 pattern caught
    ['basalt'],
    ['footprintArea'],
    ['isSaltwater'],
  ])('does not redact %s', name => {
    expect(redacted(name)).toBe(false)
  })

  it.each([
    // camelCase
    ['otp'],
    ['otpSecret'],
    ['totpSecret'],
    ['passwordHash'],
    ['hash'],
    ['refreshToken'],
    ['accessToken'],
    ['apiKey'],
    ['secret'],
    ['webhookSecret'],
    ['tokenHash'],
    ['password'],
    ['twoFactorSecret'],
    ['recoveryCodes'],
    // snake_case and SCREAMING_CASE
    ['otp_secret'],
    ['totp_secret'],
    ['password_hash'],
    ['refresh_token'],
    ['access_token'],
    ['api_key'],
    ['webhook_secret'],
    ['token_hash'],
    ['two_factor_secret'],
    ['recovery_codes'],
    ['API_KEY'],
    ['OTP'],
    // acronyms and run-together lowercase
    ['APIKey'],
    ['userOTPCode'],
    ['apikey'],
    ['refreshtoken'],
    ['passwordhash'],
    ['webhooksecret'],
    // what the 0.4 pattern covered and still does
    ['token'],
    ['tokens'],
    ['resetTOKEN'],
    ['tokenValue'],
    ['secrets'],
    ['hashedPassword'],
    ['passwd'],
    ['salt'],
    ['passwordSalt'],
    ['otpCode'],
    ['credentialId'],
    ['credentials'],
    ['privateKey'],
    ['private_key'],
    ['refreshHash'],
    ['recoveryEmail'],
  ])('redacts %s', name => {
    expect(redacted(name)).toBe(true)
  })
})
