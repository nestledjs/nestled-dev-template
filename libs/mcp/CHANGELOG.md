# Changelog

All notable changes to `@nestledjs/mcp`. The README's "Changes" section has the details and the
behaviour changes for each version.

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
