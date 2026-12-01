# @nestledjs/mcp

A remote [Model Context Protocol](https://modelcontextprotocol.io) server for NestJS, built on the
v2 SDK (`@modelcontextprotocol/server`). It gives an API:

- **The MCP endpoint** at `/api/mcp`: stateless Streamable HTTP, one server per request and no
  sessions, so any instance answers any request. It serves both protocol eras on one URL:
  2026-07-28 requests through the SDK's `createMcpHandler` (`server/discover`, per-request version
  negotiation, header checks, `subscriptions/listen` refused in-band), and 2025-era clients
  (`initialize`, plain JSON-RPC, batches) with a plain JSON body and no SSE.
- **An OAuth authorization server** for remote connectors: RFC 8414 / OIDC discovery, RFC 9728
  protected-resource metadata, Dynamic Client Registration (RFC 7591, rate limited and pruned;
  https or loopback-http redirect URIs only by default, normalised, with an app hook to change the
  policy; client names stripped of control and bidi-override characters),
  Client ID Metadata Documents (fetched with an SSRF-safe, address-pinned resolver; a document
  host that is down or answers 5xx gets `503 temporarily_unavailable` with `Retry-After`, not
  `invalid_client`), S256-only PKCE (a 43-character S256 challenge and an RFC 7636 verifier),
  RFC 8707 resource binding, RFC 9207 `iss`, and a consent step bound to the signed-in session with
  a CSRF token.

The app supplies what only it knows: its tools, who a request is from, and its accounts.

## Install

```bash
pnpm add @nestledjs/mcp
```

## Requirements

- **Peer dependencies:** `@nestjs/common` and `@nestjs/core` 11, `@nestjs/throttler` 6 and
  `@modelcontextprotocol/server` 2.4+. The typings use Express request types, so a TypeScript app
  also needs `@types/express` 5 (with Nest's Express platform, `express` 5 is already there). Both are
  optional peers because nothing from them is loaded at runtime.
- **`ThrottlerModule` with a throttler named `signup`.** `POST /api/mcp/register` is
  `@UseGuards(ThrottlerGuard)` with `@Throttle({ signup: { limit: MCP_REGISTER_LIMIT, ttl:
MCP_REGISTER_WINDOW_MS } })`, and `GET /api/mcp/authorize` and `POST /api/mcp/authorize/decision`
  each with `MCP_AUTHORIZE_LIMIT` per `MCP_AUTHORIZE_WINDOW_MS` (30 a minute) on the same throttler,
  each route in its own bucket per client IP. Without `ThrottlerModule.forRoot(...)` in the app, the
  guard cannot be resolved. Without a `signup` throttler, those routes are not rate limited by it.
  Behind a proxy, set Express's `trust proxy` so that `req.ip` is the client's address.
- **An Express app with the global prefix `api`**, a JSON body parser, and bearer-token middleware
  bound to `McpController` (see Use).
- **A test of the routes in your app.** The controllers are inside this package, so static checks
  that scan your app's source (guard baselines, public-operation lists) do not see them. Keep a spec
  that pins the routes as your app wires them: every method and path on `McpController` and
  `McpOAuthController`, the guards and throttles on each, and the public marker your
  `classDecorators` apply. It should fail when a route appears or disappears, when a guard is
  dropped, or when the marker is removed. nestled-template's
  `libs/api/custom/src/lib/plugins/mcp/mcp.module.spec.ts` is an example.

## Use

```ts
import { Module } from '@nestjs/common'
import { McpModule } from '@nestledjs/mcp'

@Module({
  imports: [
    McpModule.forRootAsync({
      imports: [DataModule, TokensModule],
      inject: [DataService, TokensService],
      useFactory: (data: DataService, tokens: TokensService) => ({
        serverInfo: { name: 'my-api', version: '1.0.0' },
        tools: [profileTools(data), projectTools(data)],
        oauth: new MyMcpOAuthHost(data, tokens),
        // Your API's configured public origin, so a forged Host cannot move any OAuth URL.
        resolveBaseUrl: () => process.env.API_URL!,
      }),
      // Your fail-closed global guard's "public" marker, if you have one.
      classDecorators: [Public()],
    }),
  ],
})
export class AppMcpModule {}
```

`McpModule.forRoot(options)` takes the same options (including `classDecorators`) directly.

Then, in the app:

- **Authenticate bearer tokens in front of the endpoint.** Bind your token middleware to
  `McpController` (`consumer.apply(TokenMiddleware).forRoutes(McpController)`). A token `/token`
  issued is bound to the MCP endpoint (RFC 8707): refuse it unless
  `isSameResource(token.resource, requestMcpResource(req, resolveBaseUrl))`, passing the same
  `resolveBaseUrl` as the module. By default the
  endpoint reads the caller from `req.user` (`{ id, isSuperAdmin? }`) and the token's organization
  from `req.apiTokenOrganizationId`; with no `req.user` it answers `401` with a
  `WWW-Authenticate` challenge naming the protected-resource metadata. Pass `resolveCaller` to read
  the caller some other way. When the token is valid but its owner may not use MCP (no tools, no
  plan, a role without access), have `resolveCaller` return `{ denied: 'forbidden', reason }`: the
  endpoint answers `403` with `WWW-Authenticate: Bearer error="insufficient_scope"`, so the client
  keeps the token instead of authorizing again. `isMcpCallerDenial` tells the shapes apart.
- **Mount the root discovery rewrite** before routing: `app.use(mcpRootWellKnownRewrite)`. It
  serves `/.well-known/oauth-protected-resource/api/mcp`,
  `/.well-known/oauth-authorization-server/api/mcp` and `/.well-known/openid-configuration/api/mcp`
  from the routes under `/api/mcp/.well-known/`.
- **Parse JSON bodies** before the controller (Nest's body parser, or `express.json()`).
- **Configure the `signup` throttler** (see Requirements).
- **Serve the consent page** at `<siteUrl>/mcp-connect?request=<id>`. It reads
  `GET /api/mcp/authorize/pending?request=<id>` with the browser's session cookie, shows the client,
  redirect host, account and organizations, and posts the decision to
  `POST /api/mcp/authorize/decision` (`request`, `csrf_token`, `decision`: `approve` or `deny`,
  `organization_id`), then sends the browser to the returned `redirect_to`. A signed-out user is
  sent to `<siteUrl>/login?redirect=<the authorize URL>` first.

The endpoint lives at `/mcp` below the app's global prefix and assumes that prefix is `api`
(`MCP_RESOURCE_PATH`), which the discovery documents and the `401` challenge name.

## Options

### `McpModuleOptions<TAuth>`

| Option                 | Type                                                              | Notes                                                                                                                                             |
| ---------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverInfo`           | `{ name: string; version: string }`                               | Reported by `initialize` and `server/discover`.                                                                                                   |
| `realm`                | `string`                                                          | The `401` challenge's realm. Default `MCP`.                                                                                                       |
| `tools`                | `McpToolRegistrar<TAuth>[]`                                       | Registered in order on the server built for each request.                                                                                         |
| `resolveCaller`        | `(req) => McpCallerResolution<TAuth>` (or a Promise)              | The caller; null answers `401`; `{ denied: 'forbidden', reason? }` answers `403` `insufficient_scope`. Default `resolveMcpCaller` (never denies). |
| `oauth`                | `McpOAuthHost`                                                    | The app side of the authorization server.                                                                                                         |
| `accessTokenTtlDays`   | `number \| (() => number \| Promise<number>)`                     | Days a `/token` credential lives (`expires_in`). Default 90; a function is read per token.                                                        |
| `maxBodyBytes`         | `number`                                                          | Largest body served; larger answers `413`. Default 1 MB. The app's JSON body parser limit (Express: 100 kB) applies first.                        |
| `rateLimitPerMinute`   | `number`                                                          | Requests per caller (user id) per minute, per instance; over it `429` with `Retry-After`. Default: no limit.                                      |
| `resolveBaseUrl`       | `(req) => string`                                                 | The API's trusted public origin; the only source of every URL the package emits or compares. Default: the request's origin. See below.            |
| `validateRegistration` | `(body, defaults) => { clientName, redirectUris }` (or a Promise) | Checks a Dynamic Client Registration before it is stored. Default: `validateMcpClientRegistration`. See below.                                    |

`McpModuleAsyncOptions` adds `imports`, `inject` and `useFactory` (returning the options above).
Both forms take `classDecorators?: ClassDecorator[]`, applied to `McpController` and
`McpOAuthController` when the module is defined (before Nest reads their metadata). Use it for the
marker your global guard reads: the endpoint authenticates bearer tokens itself and the OAuth routes
are pre-authentication.

### Public origin (`resolveBaseUrl`)

Every URL the package emits or compares is built from the API's origin: the issuer and discovery
documents, the `resource` a token is bound to (and the `resource` a client may name), the `401` and
`403` challenges' `resource_metadata`, the login redirect back to `/authorize`, and the URL the SDK
handler sees. By default that origin is the one the request arrived at (`X-Forwarded-Proto` and
`X-Forwarded-Host`, else the protocol and `Host`), which is only as trustworthy as the proxy in front
of the API: a request with a forged `Host` gets documents naming that host.

`resolveBaseUrl(req)` replaces it. Return the origin only (`https://api.example.com`, a trailing `/`
allowed): a value with a path, query, fragment or credentials, or one that does not parse, throws
and the request fails with `500`, so a misconfiguration is never quietly replaced by the request's
host. Use your configured public API URL; an app that serves several hosts can choose from its own
allowlist by `req`. Pass the same function to `requestMcpResource(req, resolveBaseUrl)` in your
bearer-token middleware, so tokens are checked against the same resource they were bound to.

### Registration policy (`validateRegistration`)

`POST /api/mcp/register` (after its throttle) checks the body with `validateMcpClientRegistration`:

- `client_name` is trimmed; missing, not a string or blank becomes `MCP Client`; over 100 characters
  is refused (`invalid_client_metadata`). It is then stripped of control and bidi characters.
- `redirect_uris` must be 1-10 strings of at most 2048 characters, each an absolute `https` URI or
  `http` on `localhost`, `127.0.0.1` or `[::1]`, with no `#` at all (a bare trailing one included),
  at most 4096 bytes together. Each is normalised (`new URL(uri).toString()`) and duplicates are
  dropped. Anything else is a `400` `invalid_redirect_uri` (RFC 7591).

Pass `validateRegistration(body, defaults)` to change that. Call `defaults(body)` and narrow the
result, call `defaults(body, { allowPrivateUseSchemes: true })` to accept native apps'
private-use schemes (`com.example.app:/callback`, an editor's `scheme://`), or write your own.
Return `{ clientName, redirectUris }`; throw `McpRegistrationError(code, message)` (or a Nest
`HttpException`) to refuse. Whatever the hook returns is checked again by
`assertRegistrationFloor`, which no hook can relax: 1-10 URIs, the length and byte limits, and
`isAcceptableRedirectUri` (no script or local-file scheme, no fragment, plain `http` only on
loopback).

`/authorize` checks the requested `redirect_uri` with `isAcceptableRedirectUri` for every client,
before the registration is consulted, so a stored row that registration would refuse now (one
written by older code or by hand) never receives a code. It must still be one the client
registered: an exact match, or for `http(s)` the same URI once both are normalised, and a loopback
redirect may use any port.

### Authorization codes

A code is single use (RFC 6749 section 4.1.2, OAuth 2.1 section 4.1.3) and is used up by the first
attempt to redeem it, successful or not: a wrong `code_verifier`, `client_id` or `redirect_uri`
burns it, and the client starts a new authorization. An exchange that fails PKCE is what an
intercepted code looks like, and a retry would let the holder guess. This is how the code behaved
before it moved into this package.

A code or consent request stored without a `resource` (written before resource binding, or by a
host whose table allows null) is still honoured and never yields an unbound token: a code is bound
to this endpoint's resource for the `/token` request; a consent request uses its `issuer` as the
resource (they are the same URI) and the other way round, and one with neither is answered as
expired. Tokens your app issued without a resource are your middleware's to accept or refuse; the
package does not see them.

### `McpToolRegistrar<TAuth>`

```ts
interface McpToolRegistrar<TAuth extends McpAuthContext = McpAuthContext> {
  register(server: McpServer, auth: TAuth): void
}
```

Called once per request with that request's caller. Create registrars in your options factory so
they close over your services. Scope every query by `auth`: a registrar is the authorization
boundary for the data its tools reach.

### Strict tool input

Schema libraries strip object keys a schema does not declare, so a misspelled or unsupported
argument is dropped and the tool reports success for something it never did. Register tools with
`registerStrictTool(server, name, config, handler)` (the same arguments as `server.registerTool`)
to refuse such arguments by name instead: the call fails with a tool error such as
`Unknown argument "subprojectId"; it takes: taskId, title`, and the tool does not run.
`strictInput(schema)` wraps a single schema the same way. Both read the argument names from the
JSON Schema the tool publishes and advertise `additionalProperties: false`; `_`-prefixed keys
(protocol metadata), unions and passthrough or catchall objects are left alone. Tools registered
with `server.registerTool` directly keep the library's behaviour.

### `McpAuthContext`

```ts
interface McpAuthContext {
  userId: string
  organizationId: string | null // the organization the credential is scoped to
  isSuperAdmin: boolean
}
```

Extend it with your own fields and return the extended value from `resolveCaller`; every registrar
receives it.

`isSuperAdmin` is the platform superadmin flag, and it stays in the core context. An app that adds
its own notion of an administrator (an `isAdmin`, an organization role that manages everything)
must make that flag true for every platform superadmin as well: never a narrower check that a
superadmin can fail. Tools may test either flag, and a superadmin must pass both.

### `McpOAuthHost`

| Member                                                                               | Used for                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionTokens(req)`                                                                 | The request's session tokens (all values of the session cookie), newest first, unverified.                                                                                                   |
| `verifySessionToken(token)`                                                          | The claims (`McpSessionClaims`) when the token verifies; null or a throw when it does not.                                                                                                   |
| `isSessionCurrent(claims)`                                                           | Whether verified claims still hold (not revoked, account active). The first current one wins.                                                                                                |
| `isUserActive(userId)`                                                               | Checked again by `/token` before it issues a credential.                                                                                                                                     |
| `listUserOrganizations(userId)`                                                      | The consent page's organization choice, oldest membership first.                                                                                                                             |
| `getAccountSummary(userId)`                                                          | The consent page's `{ name, email }`.                                                                                                                                                        |
| `validateOrgMembership(userId, organizationId)`                                      | An `org=` on `/authorize`, and again at `/token` for the code's organization.                                                                                                                |
| `createAccessToken({ userId, organizationId, authGeneration, resource, expiresAt })` | The bearer credential `/token` returns. Bind it to `resource` (the MCP endpoint) and expire it at `expiresAt`; return the token, or `{ token, expiresAt }` when the host set another expiry. |
| `clients`                                                                            | `McpOAuthClientStore`: `create`, `find`, `touch(id, usedAt)`, `prune({ neverUsedCreatedBefore, lastUsedBefore })`.                                                                           |
| `codes?`                                                                             | `McpOAuthCodeStore`: authorization codes between consent and `/token`. Default in memory (one instance only).                                                                                |
| `pending?`                                                                           | `McpOAuthPendingStore`: `/authorize` requests waiting for consent. Default in memory (one instance only).                                                                                    |
| `apiUrl()`                                                                           | The API origin, for the MCP base URL when no request is at hand (default `http://localhost:3000`).                                                                                           |
| `siteUrl()`                                                                          | The web app origin serving `/login` and `/mcp-connect` (default `http://localhost:4200`).                                                                                                    |

`McpSessionClaims` is `{ userId, sessionId?, authGeneration?, isEmulating? }`. Only a
session-bound token authorizes a client: claims without a `sessionId` are treated as no session
(the consent routes answer as signed out), since a session is what the user can revoke; have
`isSessionCurrent` check that the session is live. An emulation session never authorizes a
client. Registrations go to `clients`, which must be shared by every instance.

### Code and consent stores

`codes` and `pending` are `McpOAuthRecordStore<T>`s: `create(key, record)`, `find(key, now)`,
`take(key, now)` and `prune({ expiredBefore, keepNewest, user })`. Every record carries the
`userId` it belongs to. The consent page, the decision and
the token exchange can each reach a different API instance, so an app that runs more than one
backs both with a table (nestled-template's adapter uses `McpOAuthCode` and
`McpOAuthPendingAuthorization`). Left out, each instance keeps its own in memory
(`InMemoryMcpOAuthRecordStore`, also exported for tests) and logs a warning at startup.

- `key` is the SHA-256 (hex) of the code or request id (`mcpOAuthKey`). The secret itself is never
  handed to the store.
- `take` must be atomic: of concurrent takes of one key, on any instance, at most one gets the
  record (a `DELETE ... RETURNING` does this). An expired record is removed and not returned.
- After every write the package calls `prune` with the current time, the writing user's cap
  (`user: { userId, keepNewest }`; `MAX_PENDING_AUTH_CODES_PER_USER` and
  `MAX_PENDING_AUTHORIZATIONS_PER_USER`, 20 each) and a global backstop (`MAX_PENDING_AUTH_CODES`,
  `MAX_PENDING_AUTHORIZATIONS`, 10,000 each). A store deletes expired records, then that user's
  oldest past its cap (never another user's), then the oldest of all past the backstop, so one
  account cannot crowd out others and the table cannot grow without bound. A failed prune is
  logged and does not fail the request.

## Exports

`McpModule`, `McpController`, `McpOAuthController`, `McpOAuthService`, `McpServerFactory`,
`MCP_MODULE_OPTIONS`, `resolveMcpCaller`, `mcpRootWellKnownRewrite`, `MCP_ROOT_WELL_KNOWN_ROUTES`,
the resource helpers (`MCP_RESOURCE_PATH`, `canonicalResource`, `requestOrigin`,
`requestMcpResource`, `mcpPublicOrigin`, `trustedMcpOrigin`, `mcpResourceForOrigin`,
`isSameResource`, `firstForwardedValue`) for the app's token middleware, the registration helpers
(`validateMcpClientRegistration`, `assertRegistrationFloor`, `McpRegistrationError` and the limits),
the redirect and client-metadata helpers (`isAcceptableRedirectUri`, `isRegisteredRedirectUri`,
`isLoopbackHttp`, ...), the OAuth limits and errors, and every option type.

## Changes

### 0.2.0

New options, both optional:

- `resolveBaseUrl`: the trusted public origin (see Public origin). Without it, behaviour is 0.1.0's.
- `validateRegistration`: a hook for the registration policy (see Registration policy).

Behaviour changes for 0.1.0 adopters:

- **Registration is stricter by default.** `POST /api/mcp/register` now refuses private-use and
  custom-scheme redirect URIs (0.1.0 accepted them), refuses a `client_name` over 100 characters
  (0.1.0 cut it at 200), and stores redirect URIs normalised and de-duplicated. A client that
  registers a private-use scheme gets `400 invalid_redirect_uri`; to keep accepting them, pass
  `validateRegistration: (body, defaults) => defaults(body, { allowPrivateUseSchemes: true })`.
  Clients registered under 0.1.0 keep working: their stored URIs are not re-validated against the
  new policy, only against `isAcceptableRedirectUri` (which still accepts private-use schemes).
- **`/authorize` re-checks `redirect_uri` with `isAcceptableRedirectUri` for registered clients**
  too, not only for Client ID Metadata Document clients, so a stored URI that is now unacceptable
  (plain `http` to a remote host, a fragment, a script scheme) is refused.
- **A registered redirect URI matches its normalised form**: a client that registered
  `HTTPS://Client.example.com/cb` and sends the same string still matches the stored
  `https://client.example.com/cb`. Only `http(s)` URIs are compared this way.
- **Records without a `resource`** are bound to this endpoint instead of yielding an unbound token
  (or failing at the database); see Authorization codes.
- `McpOAuthController.token` takes the request as an optional third argument, and
  `McpOAuthService.validateRedirectUris` is deprecated in favour of `validateRegistration`.
- `MAX_REGISTERED_REDIRECT_URIS` and `MAX_REDIRECT_URI_BYTES` are now exported from the registration
  module (same values, same names, still exported from the package root).

Unchanged: `registerStrictTool`, the stores and their TTLs and caps, the body cap, the rate limit and
`resolveCaller`. A code is still used up by a failed exchange (see Authorization codes).

## Planned

Not yet in the package; the option types are shaped so these can be added without breaking changes:

- `oauth: false`, for an endpoint that accepts only the app's own tokens (no OAuth routes or
  `resource_metadata`).
- Per-tool authorization and handler wrappers (audit, error mapping, budgets) around registrars.
- Standard Schema input helpers and a shared tool catalog.
- A configurable endpoint path and throttler name.

## License

MIT
