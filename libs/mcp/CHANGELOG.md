# Changelog

All notable changes to `@nestledjs/mcp`. The README's "Changes" section has the details and the
behaviour changes for each version.

## 0.7.0

### Changed

- Accepts NestJS 12 as well as 11: the `@nestjs/common` and `@nestjs/core` peer ranges are
  `^11.0.0 || ^12.0.0`. No behaviour change.

## 0.6.0

### Changed

- The MCP endpoint answers an outage with `503` and `Retry-After` instead of `500`, so clients try
  again. An outage is a `503` HttpException, or a Prisma, PostgreSQL or network connection error,
  thrown while the caller is looked up (`resolveCaller`, `verifyAccessToken`) or the server is built.
  Every other failure answers as before.

### Added

- `isMcpOutage` and `MCP_OUTAGE_RETRY_AFTER_SECONDS`.

## 0.5.0

### Changed

- The superadmin data tools' default redaction rule matches within the words of a camelCase,
  snake_case or acronym name, never across them. `otp` no longer matches `doNotPublish`, `hash` no
  longer matches `hasHelmet`, `basalt` and `hashtag` are visible, and the word `token` followed by a
  metadata word (`tokenTtlHours`, `apiTokensCount`, `tokenExpiresAt`) is no longer redacted.
  Run-together secrets (`stripesecretkey`, `otpauthUrl`, `tokenvalue`, `saltvalue`) and token ids
  and versions (`tokenId`, `tokenVersion`) stay redacted. Real secrets (`otp`, `otpSecret`, `totpSecret`,
  `passwordHash`, `refreshToken`, `accessToken`, `apiKey`, `webhookSecret`, `tokenHash`,
  `twoFactorSecret`, `recoveryCodes`, their snake_case forms, ...) are still redacted.
- `MCP_ADMIN_DATA_REDACTED_FIELD_PATTERN` is deprecated (the catalog no longer uses it).

### Added

- `policy.tenant` (`{ model, field }`): `data_update` and `data_update_many` dry runs warn when a
  change points rows at a record of another tenant. A warning only; the write is not refused, and
  a failed tenant lookup drops the warning rather than failing the dry run. The setting is checked
  at startup against `models`.
- `isMcpAdminDataRedactedFieldName`, `adminDataFieldWords`, the `McpAdminDataTenant` and
  `McpAdminDataCrossTenantWarning` types, and `AdminDataRelation.toFields`.

## 0.4.1

### Fixed

- The superadmin data tools no longer write a foreign key that points into a read-only model. In
  0.4.0 a foreign key was writable whenever its target was visible, so with `Organization` or
  `User` read-only a write could still move a row into another organization or onto another user.
  Such foreign keys are now read-only; a model whose required foreign key points at a read-only
  model can no longer be created through `data_create`.
- `data_delete` says that its cascade preview covers only the models the catalog lists.

## 0.4.0

### Added

- Superadmin data tools: `createMcpAdminDataTools` registers `data_models`, `data_list`,
  `data_get`, `data_count` (scope `admin:data`) and `data_create`, `data_update`, `data_delete`,
  `data_update_many`, `data_delete_many` (scope `admin:data:write`) for an unscoped platform
  superadmin token. Hidden, read-only (including the identity tables `Email` and `Invite`) and
  redacted defaults that a policy can add to but not
  remove; writes audited through the host's `writeAudit` in the write's Serializable transaction; bulk writes
  behind a dry run and an HMAC confirm token bound to the matched ids.
- Scope constants and helpers: `MCP_ADMIN_DATA_SCOPE`, `MCP_ADMIN_DATA_WRITE_SCOPE`,
  `MCP_RESERVED_SCOPE_PREFIX`, `isReservedMcpScope`, `stripReservedScopes`, `hasMcpScope`.
- `McpAuthContext.tokenId` and `McpAuthContext.scopes`; `resolveMcpCaller` copies them from
  `req.apiTokenId` and `req.apiTokenScopes`.

### Changed

- OAuth never grants an `admin:` scope: `/authorize` and `/token` strip them, and
  `createAccessToken` receives the stripped scope.

## 0.3.0

### Added

- External authorization-server mode: `externalAuthorizationServer: { issuer, verifyAccessToken }`
  (`McpExternalModuleOptions`, `authorizationServer: 'external'` in `forRootAsync`). The package
  requires `resolveBaseUrl`, registers no OAuth routes and keeps the protected-resource document (listing the external issuer),
  the `401`/`403` challenges, the endpoint, the tools and the per-caller rate limit.
  `McpProtectedResourceController` serves the document in that mode.
- `oauthRateLimits`: per-instance limits on `/token` (per IP, and per `client_id` from one IP),
  `/register`, `GET /authorize` (the same two) and the consent decision, with `429`,
  `Retry-After` and an OAuth JSON error. On by default (`DEFAULT_MCP_OAUTH_RATE_LIMITS`).
- `consentDecisionKey`: the consent decision is limited per signed-in user (per IP without a
  session) instead of per IP.
- `createAccessToken` receives `client` (`{ clientId, clientName, kind }`) and `scope`.
- `protectedResourceMetadata`: `scopesSupported` (also the challenge's `scope`), `resourceName`,
  `resourceDocumentation`, `location` of the challenge's `resource_metadata`, response `headers`.
- `McpCallerDenial.code`, sent in the `403` body.
- A Prisma reference implementation of the code and consent stores (`src/testing`), and the table
  shapes in the README.

### Changed

- The consent decision no longer uses the app's `signup` throttler (no `ThrottlerGuard` on it).
- The consent decision reads the session before it takes the pending request.
- A caller (from `resolveCaller` or `verifyAccessToken`) without a non-empty string `userId` is
  treated as nobody (`401`).
- At `/token` the client's name is looked up before the code is used up, so a failed lookup cannot
  burn the code; a failed registration lookup names the token by its `client_id`.
- `forRoot` provides its options through a checking factory; a configuration that does not match
  the module's mode fails at startup.

### Fixed

- `/token` responses carry `Cache-Control: no-store` and `Pragma: no-cache` (RFC 6749 5.1).
- A bearer token separated from `Bearer` by more than one space or a tab is read.

## 0.2.0

- `resolveBaseUrl`, `allowPrivateUseRedirectSchemes`, `validateRegistration`; redirect URIs are an
  allowlist; `/authorize` re-checks `redirect_uri`. See the README.

## 0.1.0

- First release: the MCP endpoint and its OAuth authorization server, extracted from
  nestled-template.
