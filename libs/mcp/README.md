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
  https or loopback-http redirect URIs only unless the app allows native apps' private-use
  schemes, with an app hook to narrow the policy; client names stripped of control and bidi-override characters),
  Client ID Metadata Documents (fetched with an SSRF-safe, address-pinned resolver; a document
  host that is down or answers 5xx gets `503 temporarily_unavailable` with `Retry-After`, not
  `invalid_client`), S256-only PKCE (a 43-character S256 challenge and an RFC 7636 verifier),
  RFC 8707 resource binding, RFC 9207 `iss`, a consent step bound to the signed-in session with
  a CSRF token, and per-instance rate limits on every OAuth route.
- **Or, for an app that already runs its own authorization server** (an OIDC provider with its own
  registered clients), the protected-resource side only: the RFC 9728 document naming that server,
  the `401` challenge, and bearer verification through the app's callback. See External
  authorization server.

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
- **`ThrottlerModule` with a throttler named `signup`** (built-in authorization server only).
  `POST /api/mcp/register` is `@UseGuards(ThrottlerGuard)` with `@Throttle({ signup: { limit:
MCP_REGISTER_LIMIT, ttl: MCP_REGISTER_WINDOW_MS } })`, and `GET /api/mcp/authorize` with
  `MCP_AUTHORIZE_LIMIT` per `MCP_AUTHORIZE_WINDOW_MS` (30 a minute) on the same throttler, each route
  in its own bucket per client IP. Without `ThrottlerModule.forRoot(...)` in the app, the guard
  cannot be resolved. Without a `signup` throttler, those routes are not rate limited by it; the
  package's own limits (`oauthRateLimits`) apply either way. Behind a proxy, set Express's
  `trust proxy` so that `req.ip` is the client's address: every per-IP limit reads it.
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
        // Your API's configured public origin, so a forged Host cannot move any OAuth URL. It
        // must be the origin only: unset, or with a path such as `/api`, every MCP and OAuth
        // request fails loudly with a 500 rather than falling back to the request's host.
        resolveBaseUrl: () => process.env.API_URL ?? '',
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

| Option                           | Type                                                              | Notes                                                                                                                                                                                    |
| -------------------------------- | ----------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `serverInfo`                     | `{ name: string; version: string }`                               | Reported by `initialize` and `server/discover`.                                                                                                                                          |
| `realm`                          | `string`                                                          | The `401` challenge's realm. Default `MCP`.                                                                                                                                              |
| `tools`                          | `McpToolRegistrar<TAuth>[]`                                       | Registered in order on the server built for each request.                                                                                                                                |
| `resolveCaller`                  | `(req) => McpCallerResolution<TAuth>` (or a Promise)              | The caller; null answers `401`; `{ denied: 'forbidden', reason? }` answers `403` `insufficient_scope`. Default `resolveMcpCaller` (never denies).                                        |
| `oauth`                          | `McpOAuthHost`                                                    | The app side of the authorization server.                                                                                                                                                |
| `oauthRateLimits`                | `McpOAuthRateLimits \| false`                                     | Per-instance limits on the OAuth routes (`429` + `Retry-After`). On by default; see OAuth rate limits.                                                                                   |
| `protectedResourceMetadata`      | `McpProtectedResourceMetadataOptions`                             | `scopesSupported` (also the `401` challenge's `scope`), `resourceName`, `resourceDocumentation`, `location` of the challenge's URL, response `headers`. See Protected-resource metadata. |
| `accessTokenTtlDays`             | `number \| (() => number \| Promise<number>)`                     | Days a `/token` credential lives (`expires_in`). Default 90; a function is read per token.                                                                                               |
| `maxBodyBytes`                   | `number`                                                          | Largest body served; larger answers `413`. Default 1 MB. The app's JSON body parser limit (Express: 100 kB) applies first.                                                               |
| `rateLimitPerMinute`             | `number`                                                          | Requests per caller (user id) per minute, per instance; over it `429` with `Retry-After`. Default: no limit.                                                                             |
| `resolveBaseUrl`                 | `(req) => string`                                                 | The API's trusted public origin; the only source of every URL the package emits or compares. Default: the request's origin. See below.                                                   |
| `allowPrivateUseRedirectSchemes` | `boolean`                                                         | Accept native apps' private-use redirect URIs (`com.example.app:/cb`, `someapp://host/cb`) on every path: registration, metadata documents and `/authorize`. Default false. See below.   |
| `validateRegistration`           | `(body, defaults) => { clientName, redirectUris }` (or a Promise) | Checks a Dynamic Client Registration before it is stored. Default: `validateMcpClientRegistration`. See below.                                                                           |

`McpModuleAsyncOptions` adds `imports`, `inject` and `useFactory` (returning the options above, or
`McpExternalModuleOptions`). Both forms take `classDecorators?: ClassDecorator[]`, applied to the
module's controllers (`McpController` and `McpOAuthController`, or `McpProtectedResourceController`
in external mode) when the module is defined (before Nest reads their metadata). Use it for the
marker your global guard reads: the endpoint authenticates bearer tokens itself and the OAuth routes
are pre-authentication. Both forms also take `authorizationServer?: 'built-in' | 'external'`, which
decides which controllers exist; `forRoot` infers it from the options, `forRootAsync` needs it for
external mode. A mismatch between it and the options fails at startup.

### External authorization server (`externalAuthorizationServer`)

An app that already runs an OAuth/OIDC authorization server (its users sign in through it, and its
MCP client is a registration there) keeps it, and uses the package for the resource side only. Pass
`McpExternalModuleOptions`: the common options (`serverInfo`, `realm`, `tools`, `resolveBaseUrl`,
`maxBodyBytes`, `rateLimitPerMinute`, `protectedResourceMetadata`) and

```ts
externalAuthorizationServer: {
  issuer: string | ((req: Request) => string)
  verifyAccessToken(token: string, req: Request): McpCallerResolution<TAuth> | Promise<...>
}
```

with no `oauth` and no `resolveCaller` (both refused at startup), and with `resolveBaseUrl`
(required in this mode, refused at startup without it: the audience check below compares with
`requestMcpResource(req, resolveBaseUrl)`, which without it trusts the request's `Host` and
`X-Forwarded-Host`). The module then registers
`McpController` and `McpProtectedResourceController` only: no `/register`, `/authorize`,
`/authorize/pending`, `/authorize/decision`, `/token`, `/jwks` or authorization-server metadata, so
no Dynamic Client Registration, Client ID Metadata Documents, consent page or session cookie. What
stays:

- **The protected-resource metadata** at `/api/mcp/.well-known/oauth-protected-resource` (and the
  root URL through `mcpRootWellKnownRewrite`): `resource` is `<origin>/api/mcp` (from
  `resolveBaseUrl` when set), `authorization_servers` is `[issuer]`, exactly as given. A function
  issuer is read per request. An issuer must be an absolute `https` URL (`http` on a loopback host),
  with no query, fragment or credentials; a bad static one fails at startup, a bad per-request one answers
  `500` instead of publishing it.
- **The challenge.** A request without a bearer token is answered `401` without calling the
  verifier; `verifyAccessToken` returning null is `401` with `error="invalid_token"`; a denial
  (`{ denied: 'forbidden', reason?, code? }`) is `403` `insufficient_scope`, with `code` in the body.
- **The endpoint, tools, body cap and `rateLimitPerMinute`**, unchanged.

`verifyAccessToken` is the endpoint's whole authentication. Before it names a caller it **must**
check that the token is genuine and live (signed by or found at the issuer, not revoked, not
expired), that it was issued for this resource (its audience, `resource` binding or client is this
MCP endpoint, `requestMcpResource(req, resolveBaseUrl)` with the module's `resolveBaseUrl`, not
another API or client of the same issuer: the MCP authorization spec requires the audience check), and that the account and grant behind it are still active. Return null for
anything else, and do not throw for a bad token (a throw is a `500`, or a `503` for an outage such as a lost database connection). A result without a string
`userId` is treated as nobody (`401`), as it is from `resolveCaller` in either mode. It receives every bearer
token, so an app that also accepts its own API tokens at the endpoint tells them apart there.

```ts
McpModule.forRootAsync({
  authorizationServer: 'external',
  imports: [OidcModule],
  inject: [OidcTokens, Config],
  useFactory: (tokens: OidcTokens, config: Config): McpExternalModuleOptions => ({
    serverInfo: { name: 'my-api', version: '1.0.0' },
    tools: [staffTools()],
    resolveBaseUrl: () => config.apiOrigin,
    externalAuthorizationServer: {
      issuer: () => config.oidcIssuer,
      verifyAccessToken: (token, req) => tokens.callerFor(token, req),
    },
    protectedResourceMetadata: { scopesSupported: ['openid', 'mcp'], location: 'endpoint' },
  }),
  classDecorators: [Public()],
})
```

### Protected-resource metadata (`protectedResourceMetadata`)

Optional, in either mode. `scopesSupported`, `resourceName` and `resourceDocumentation` become the
document's `scopes_supported`, `resource_name` and `resource_documentation`; with
`scopesSupported`, the `401` challenge also carries `scope="<scopes, space separated>"` (RFC 6750
section 3). `location` chooses the URL the challenge's `resource_metadata` names: `root` (default),
`<origin>/.well-known/oauth-protected-resource/api/mcp` (RFC 9728's location, which needs
`mcpRootWellKnownRewrite`), or `endpoint`, `<origin>/api/mcp/.well-known/oauth-protected-resource`.
Both URLs serve the document. `headers` are set on the document's response (for example
`Cache-Control`); the app's CORS layer runs first. Without these options the document and challenge
are as in 0.2.0.

### OAuth rate limits (`oauthRateLimits`)

The built-in authorization server's routes are rate limited by the package, per API instance (a
fixed window in memory; behind N instances a client can make N times the limit), on top of the
`signup` throttler on `/register` and `GET /authorize`. Over a limit the route answers `429` with
`Retry-After` and an OAuth JSON body, `{ "error": "temporarily_unavailable", "error_description":
"Too many requests; retry after N seconds" }`; `/register` answers through a Nest `HttpException`
with the same body. A limited `/token` request is refused before the code is read, so the code is not
used up.

| Limit                | Route                      | Key                                                                        | Default     |
| -------------------- | -------------------------- | -------------------------------------------------------------------------- | ----------- |
| `tokenPerIp`         | `POST /token`              | client IP (`req.ip`)                                                       | 30 a minute |
| `tokenPerClient`     | `POST /token`              | `client_id` from one client IP                                             | 20 a minute |
| `registerPerIp`      | `POST /register`           | client IP                                                                  | 20 an hour  |
| `authorizePerIp`     | `GET /authorize`           | client IP                                                                  | 60 a minute |
| `authorizePerClient` | `GET /authorize`           | `client_id` from one client IP                                             | 30 a minute |
| `consentDecision`    | `POST /authorize/decision` | `consentDecisionKey(req, session)`: the signed-in user, else the client IP | 30 a minute |

Each is `{ limit, windowSeconds }` or `false` (off); `oauthRateLimits: false` turns all of them off.
An unusable value fails at startup. A per-client limit counts a `client_id` from one address, never
a `client_id` alone: the `client_id` is whatever the request names, so a bucket per `client_id`
would let anyone flooding with a popular client's id lock out all of its users. The consent decision is keyed by user
because the web app's consent page posts every user's decision from its own server: a per-IP
bucket would be shared by all of them. Pass `consentDecisionKey` to key it otherwise; a key function
that returns no key (empty or not a string) gets the default key.
`GET /authorize/pending` (session-bound and read-only) and the discovery documents are not limited.
`DEFAULT_MCP_OAUTH_RATE_LIMITS` holds the defaults.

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

### Redirect URIs (`allowPrivateUseRedirectSchemes`)

A redirect URI is acceptable (`isAcceptableRedirectUri`) when it is an absolute `https` URI or
`http` on `localhost`, `127.0.0.1` or `[::1]`, with no `#` (a bare trailing one included) and no
credentials (`https://good.example@evil.example/cb` is refused). Every other scheme is refused:
`ftp:`, `ws:`, `wss:`, `view-source:`, `mailto:`, script and local-file schemes, and native apps'
private-use schemes.

`allowPrivateUseRedirectSchemes: true` adds native apps' private-use schemes (RFC 8252 section
7.1): any valid scheme that is not `http`/`https` and not on the refused list. The reverse-domain
form RFC 8252 recommends (`com.example.app:/callback`) is the one to use for a new app; an undotted
scheme some desktop clients use (`someapp://host/oauth/callback`) is accepted too, so turning the
option on keeps every client 0.1.0 accepted that way. Still refused with the option on: network,
browser, messaging and privileged OS-handler schemes (`REFUSED_PRIVATE_USE_SCHEMES`: `ftp:`,
`ws:`, `view-source:`, `mailto:`, `tel:`, `itms-services:`, `intent:`, `jar:` and similar, plus every
`ms-` Windows handler such as `ms-msdt:`), the script and local-file schemes
(`javascript:`, `vbscript:`, `data:`, `file:`, `blob:`, `about:`), and any URI with a fragment or
credentials. The option governs every path a redirect URI takes, the same way:

- **Dynamic Client Registration**: the default policy, the `defaults` a `validateRegistration` hook
  is handed, and the floor its result is checked against.
- **Client ID Metadata Documents**: a listed URI the policy refuses is dropped from the document (a
  document left with none is `invalid_client`); an unsafe one (a fragment, credentials, remote
  `http`, a script scheme) refuses the whole document, as in 0.1.0.
- **`/authorize`**: the requested `redirect_uri` is checked for every client before its
  registration is consulted, so a registration stored under 0.1.0 with a private-use URI gets no
  code while the option is off.

Off by default because any app on the user's device can claim a private-use scheme, so a code sent
there can reach another app. Turn it on only if the clients your users connect need it.

### Registration policy (`validateRegistration`)

`POST /api/mcp/register` (after its throttle) checks the body with `validateMcpClientRegistration`:

- `client_name` is trimmed; missing, not a string or blank becomes `MCP Client`; over 100 characters
  is refused (`invalid_client_metadata`). It is then stripped of control and bidi characters.
- `redirect_uris` must be 1-10 strings of at most 2048 characters, each acceptable as above, at
  most 4096 bytes together. `http(s)` URIs are normalised (`new URL(uri).toString()`); a private-use
  URI is stored exactly as sent. Duplicates are dropped. Anything else is a `400`
  `invalid_redirect_uri` (RFC 7591).

Pass `validateRegistration(body, defaults)` to change that: call `defaults(body)` (the policy above,
bound to `allowPrivateUseRedirectSchemes`) and narrow the result, or write your own. Return
`{ clientName, redirectUris }`; throw `McpRegistrationError(code, message)` (or a Nest
`HttpException`) to refuse. Whatever the hook returns is checked again by
`assertRegistrationFloor` under the module's redirect policy, which no hook can relax: 1-10 URIs,
the length and byte limits, and `isAcceptableRedirectUri`.

A requested `redirect_uri` must be one the client registered: an exact match, or for `http(s)` the
same URI once both are normalised (so a client that registered `HTTPS://Client.example.com/cb`
still matches the stored `https://client.example.com/cb`), and a loopback redirect may use any port.
`/token` compares `redirect_uri` with the exact string `/authorize` accepted.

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

### Superadmin data tools (`createMcpAdminDataTools`, 0.4.0)

A registrar of generic data tools over the app's Prisma client, for a platform superadmin: read
any model the app's generated CRUD exposes, across organizations, and (with write access) create,
update and delete rows. They exist so an operator can inspect and repair data from an MCP client
without a database proxy.

| Tool                                        | Scope              | Does                                                                     |
| ------------------------------------------- | ------------------ | ------------------------------------------------------------------------ |
| `data_models`                               | `admin:data`       | The catalog: models, their readable and writable fields, read-only ones. |
| `data_list`, `data_get`, `data_count`       | `admin:data`       | Read, with a checked `where`, `select`, `orderBy`, cursor and `take`.    |
| `data_create`, `data_update`, `data_delete` | `admin:data:write` | One row, in a transaction with its audit record.                         |
| `data_update_many`, `data_delete_many`      | `admin:data:write` | Many rows: a dry run first, then the write with its confirm token.       |

```ts
createMcpAdminDataTools({
  models: DATABASE_MODELS, // the generator's catalog: no @skipCrud model, no @graphqlOmit field
  client: prisma, // anything with $transaction and the model delegates
  isPlatformSuperAdmin: async userId => /* read the flag and active account now */,
  writeAudit: async (tx, records) => tx.auditLog.createMany({ data: records.map(toRow) }),
  confirmSecret, // at least 32 bytes; derive it (HKDF) rather than reuse a signing key
  policy: { hiddenModels, readOnlyModels, redactFields, unredactFields, tenant }, // optional, additive
  limits: { maxTake, bulkRowCeiling, ... }, // optional, may only be lowered (bulkRowCeiling: up to 10000)
  logger, // optional; unexpected errors are logged, the caller sees a generic message
})
```

Who gets them. The registrar registers nothing unless the caller is a platform superadmin
(`isSuperAdmin`), unscoped (`organizationId: null`), has a `tokenId`, and has the `admin:data`
scope; the four write tools also need `admin:data:write`. Every call then awaits
`isPlatformSuperAdmin(userId)` before any query, so a user demoted after the token was minted is
refused on their next call. Scopes come from `McpAuthContext.scopes` (set by `resolveMcpCaller`
from `req.apiTokenScopes`); the app mints scoped tokens itself, from a signed-in session.

`admin:` scopes are reserved: the OAuth server strips every `admin:` scope at `/authorize` and
`/token`, and passes `createAccessToken` the stripped scope, so no OAuth client can obtain one
(`stripReservedScopes`, `isReservedMcpScope`, `MCP_RESERVED_SCOPE_PREFIX`).

What they cannot reach, whatever the policy says:

- **Hidden models** (not listed, read or written, nor reachable through a relation): sessions,
  password history, the MCP OAuth tables and the platform role tables, plus `policy.hiddenModels`,
  and any model without a single `id` field.
- **Read-only models**: `ApiToken`, `AuditLog`, `OAuthAccount`, `SecurityEvent`, `LoginAttempt`,
  `Email` and `Invite`, plus `policy.readOnlyModels`. `Email` and `Invite` are identity tables: a
  sign-in, password reset or OAuth link finds an account by any `Email` row, and a resent
  invitation mails its link to `Invite.email`, so writing either would let a token take over an
  account or redirect an invitation. These defaults match by model name only; an app's identity
  table under another name needs `readOnlyModels`.
- **Redacted fields** (never returned, filtered, sorted or written): any field the default name
  rule matches, plus `policy.redactFields`. `unredactFields` lifts only the name rule for an exact
  `Model.field`. Since 0.5.0 the rule matches within words, never across them
  (`isMcpAdminDataRedactedFieldName`): the name is split at camelCase and acronym boundaries,
  digits, `_` and `-` (`twoFactorSecret` is `two factor secret`, `APIKey` is `api key`), and it is
  redacted when
  - a word contains `password`, `passwd`, `secret`, `credential`, `recovery`, `apikey` or
    `privatekey`: `passwordHash`, `recovery_codes`, run-together `stripesecretkey`,
    `credentialsjson`, `privatekeypem`;
  - a word starts or ends with `otp`, `hash` or `salt`: `otpSecret`, `totpSecret`, `otpauthUrl`,
    `saltvalue`, except the ordinary words `basalt`, `hashtag`, `saltwater` and `footprint` (and
    their plurals);
  - two words make `api key` or `private key`: `apiKey`, `private_key`;
  - a word contains `token`, except the word `token` or `tokens` followed by a word that says it is
    a fact about tokens (`count`, `ttl`, `expires`, `expiry`, `expiration`, `lifetime`, `type`,
    `kind`, `status`, `limit`, `max`, `min`, `issued`, `used`, `revoked`, `created`):
    `refreshToken`, `tokenHash`, `tokenvalue`, `tokenId` and `tokenVersion` are redacted,
    `tokenTtlHours` and `apiTokensCount` are not.

  0.4 matched the same words as substrings, so it also hid ordinary fields: `doNotPublish`
  (n-o-t-p), `hasHelmet` (h-a-s-h once lowercased), `basalt`. Check `redactedFields` in
  `data_models` after upgrading; a name the rule no longer catches that does hold a secret goes in
  `redactFields`.

- **Never written**: ids, `@updatedAt`, `@crudReadOnly` fields (such as `isSuperAdmin`), and
  foreign keys to hidden or read-only models. A foreign key to a visible, writable model is
  writable. So with `Organization` read-only, a row cannot be moved into another organization, and
  with `User` read-only, it cannot be reassigned to another user. A model whose required foreign key
  points at a read-only model cannot be created through these tools either.
- **Delete previews** list cascades and cleared links in catalog models only; a hidden or
  `@skipCrud` model that references the row can be cascaded or cleared too, unseen.

Each call is bounded: `take` at most 100, `select` required on models with more than 30 readable
fields, a `where` of at most 16 KB, 200 keys and values, 3 relation hops and 500 values in a list,
no `Json` or `Bytes` filters, no raw SQL and no field references. Prototype keys are refused.

Cross-tenant warning (0.5.0). With `policy.tenant` set, a `data_update` or `data_update_many`
dry run returns `warnings` when the change points rows at a record of another tenant. Nothing is
refused: re-linking across tenants is the superadmin's call, and the confirmed write goes ahead.

```ts
policy: { tenant: { model: 'Organization', field: 'organizationId' } }
```

`model` is the tenant root (a row of it is its own tenant) and `field` the scalar holding the
tenant id on the models under it. For each changed foreign key, the new tenant is that of the record
it would point at (its id on the root model, or its `field`), and a row's tenant now is its own
`field`, its id on the root model, or else the tenant of the record the same key points at now.
Setting `field` itself counts as a move to that tenant, and other keys changed in the same update
are checked against the tenant the row moves to. A `field` that is not a declared foreign key is
looked up on the tenant root like one (no warning when the root model is not in the catalog). Each
warning is
`{ kind: 'cross-tenant', field, oldTenant, newTenant, rows, message }`, one per field and old
tenant. Only one hop is followed: a record whose model has no `field` has no tenant, and a cleared
key, a global row (null tenant) or a record that does not exist gives no warning. The check is
advisory: if one of its lookups fails, the dry run returns without warnings and the failure goes
to `logger.warn`. Without `policy.tenant` there are no warnings. At startup `policy.tenant.model`
must name a model of `models`, and `field` a scalar on another model, or
`createMcpAdminDataTools` throws.

Writes. Every write transaction is Serializable (a conflict, Prisma `P2034`, is retried up to three
times), so the `before` values audited are the ones overwritten. A single-row write reads the row, writes it and calls `writeAudit` in one transaction; if
the audit fails the write is rolled back. A bulk write is two calls: `dryRun: true` returns the
count, a sample of 10, what a delete would cascade to or set to null (Prisma's default `SetNull` for an optional
relation without `onDelete` included), and a confirm token (HMAC-signed,
5 minutes, bound to the user, token, model, `where`, `data` and the exact set of matched ids). The
second call re-reads the ids, refuses if they changed, writes only those ids and rolls back if the
count differs, with one audit record per row sharing a `batchId`. Over `bulkRowCeiling` the dry
run refuses.

The app must review its own schema and add to `policy`:

- **`readOnlyModels`: every table that proves identity or receives an auth link or code**, that
  is anything a sign-in, password reset, invitation, magic link, email or phone verification,
  2FA or account-linking flow looks a person up by (an alternate-email or username table, a phone
  number used for SMS codes, a pending-signup or verification-request table, an SSO identity
  mapping). Writing such a row is an account takeover, whatever its fields are called.
- **`hiddenModels` or `redactFields`: credentials the default name pattern misses** (a webhook
  signing key stored as `signingKey`, a column of OAuth refresh values named `refresh`).

### `McpAuthContext`

```ts
interface McpAuthContext {
  userId: string
  organizationId: string | null // the organization the credential is scoped to
  isSuperAdmin: boolean
  tokenId?: string // 0.4.0: the API token's id, for audit
  scopes?: readonly string[] // 0.4.0: the token's scopes (admin:data, admin:data:write)
}
```

Extend it with your own fields and return the extended value from `resolveCaller`; every registrar
receives it.

`isSuperAdmin` is the platform superadmin flag, and it stays in the core context. An app that adds
its own notion of an administrator (an `isAdmin`, an organization role that manages everything)
must make that flag true for every platform superadmin as well: never a narrower check that a
superadmin can fail. Tools may test either flag, and a superadmin must pass both.

### `McpOAuthHost`

| Member                                                                                              | Used for                                                                                                                                                                                                                                                                                                            |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sessionTokens(req)`                                                                                | The request's session tokens (all values of the session cookie), newest first, unverified.                                                                                                                                                                                                                          |
| `verifySessionToken(token)`                                                                         | The claims (`McpSessionClaims`) when the token verifies; null or a throw when it does not.                                                                                                                                                                                                                          |
| `isSessionCurrent(claims)`                                                                          | Whether verified claims still hold (not revoked, account active). The first current one wins.                                                                                                                                                                                                                       |
| `isUserActive(userId)`                                                                              | Checked again by `/token` before it issues a credential.                                                                                                                                                                                                                                                            |
| `listUserOrganizations(userId)`                                                                     | The consent page's organization choice, oldest membership first.                                                                                                                                                                                                                                                    |
| `getAccountSummary(userId)`                                                                         | The consent page's `{ name, email }`.                                                                                                                                                                                                                                                                               |
| `validateOrgMembership(userId, organizationId)`                                                     | An `org=` on `/authorize`, and again at `/token` for the code's organization.                                                                                                                                                                                                                                       |
| `createAccessToken({ userId, organizationId, authGeneration, resource, expiresAt, client, scope })` | The bearer credential `/token` returns. Bind it to `resource` (the MCP endpoint) and expire it at `expiresAt`; return the token, or `{ token, expiresAt }` when the host set another expiry. `client` (0.3.0) is `{ clientId, clientName, kind }` for labelling or keying the token; `scope` is the approved scope. |
| `clients`                                                                                           | `McpOAuthClientStore`: `create`, `find`, `touch(id, usedAt)`, `prune({ neverUsedCreatedBefore, lastUsedBefore })`.                                                                                                                                                                                                  |
| `codes?`                                                                                            | `McpOAuthCodeStore`: authorization codes between consent and `/token`. Default in memory (one instance only).                                                                                                                                                                                                       |
| `pending?`                                                                                          | `McpOAuthPendingStore`: `/authorize` requests waiting for consent. Default in memory (one instance only).                                                                                                                                                                                                           |
| `apiUrl()`                                                                                          | The API origin, for the MCP base URL when no request is at hand (default `http://localhost:3000`).                                                                                                                                                                                                                  |
| `siteUrl()`                                                                                         | The web app origin serving `/login` and `/mcp-connect` (default `http://localhost:4200`).                                                                                                                                                                                                                           |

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
- Keep `take` a single delete of the row's own columns: no relation `include` in it. With one,
  Prisma reads the row before deleting it, and two concurrent redemptions can both read it.
- After every write the package calls `prune` with the current time, the writing user's cap
  (`user: { userId, keepNewest }`; `MAX_PENDING_AUTH_CODES_PER_USER` and
  `MAX_PENDING_AUTHORIZATIONS_PER_USER`, 20 each) and a global backstop (`MAX_PENDING_AUTH_CODES`,
  `MAX_PENDING_AUTHORIZATIONS`, 10,000 each). A store deletes expired records, then that user's
  oldest past its cap (never another user's), then the oldest of all past the backstop, so one
  account cannot crowd out others and the table cannot grow without bound. A failed prune is
  logged and does not fail the request.

A Prisma reference implementation, with the two models an app adds (the app writes its own
migration), is `src/testing/prisma-record-store.ts` in the package's repository
(nestled-dev-template, `libs/mcp`), and is what nestled-template's adapter does. Its spec redeems
one code from ten concurrent `take`s and checks that exactly one gets it. The models:

```prisma
model McpOAuthCode {
  codeHash            String   @id // mcpOAuthKey(code)
  createdAt           DateTime @default(now())
  expiresAt           DateTime
  userId              String
  authGeneration      Int
  organizationId      String?
  clientId            String
  redirectUri         String
  codeChallenge       String
  codeChallengeMethod String
  scope               String
  resource            String

  @@index([expiresAt])
  @@index([createdAt])
  @@index([userId, createdAt])
}

model McpOAuthPendingAuthorization {
  idHash                  String   @id // mcpOAuthKey(request id)
  createdAt               DateTime @default(now())
  expiresAt               DateTime
  csrfToken               String
  userId                  String
  sessionId               String?
  authGeneration          Int
  clientId                String
  clientName              String
  redirectUri             String
  state                   String?
  codeChallenge           String
  scope                   String
  requestedOrganizationId String?
  issuer                  String
  resource                String

  @@index([expiresAt])
  @@index([createdAt])
  @@index([userId, createdAt])
}
```

`create` writes the record's fields plus the key column; `find` and `take` select exactly the
record's fields (`MCP_OAUTH_CODE_SELECT`, `MCP_OAUTH_PENDING_SELECT` in the reference); `take` is
`delete({ where: { codeHash }, select })`, and Prisma's `P2025` (nothing to delete) means another
request got it first.

## Exports

`McpModule`, `McpController`, `McpOAuthController`, `McpOAuthService`, `McpServerFactory`,
`McpProtectedResourceController`, `checkMcpModuleOptions`, `MCP_MODULE_OPTIONS`, `resolveMcpCaller`,
the protected-resource helpers (`buildProtectedResourceMetadata`, `mcpResourceMetadataUrl`,
`checkedExternalIssuer`), the rate-limit helpers (`DEFAULT_MCP_OAUTH_RATE_LIMITS`,
`defaultConsentDecisionKey`, `mcpClientIp`), `mcpRootWellKnownRewrite`, `MCP_ROOT_WELL_KNOWN_ROUTES`,
the resource helpers (`MCP_RESOURCE_PATH`, `canonicalResource`, `requestOrigin`,
`requestMcpResource`, `mcpPublicOrigin`, `trustedMcpOrigin`, `mcpResourceForOrigin`,
`isSameResource`, `firstForwardedValue`) for the app's token middleware, the registration helpers
(`validateMcpClientRegistration`, `assertRegistrationFloor`, `McpRegistrationError` and the limits),
`isMcpOutage`, `MCP_OUTAGE_RETRY_AFTER_SECONDS`, the superadmin data tools (`createMcpAdminDataTools`, `mcpAdminDataAccess`,
`MCP_ADMIN_DATA_READ_TOOLS`, `MCP_ADMIN_DATA_WRITE_TOOLS`, `buildAdminDataCatalog`,
`isMcpAdminDataRedactedFieldName`, `adminDataFieldWords`, the scope
constants and helpers, the confirm-token helpers and the types), the redirect and client-metadata helpers (`isAcceptableRedirectUri`, `isRegisteredRedirectUri`,
`isLoopbackHttp`, `isPrivateUseScheme`, `RedirectUriPolicy`, ...), the OAuth limits and errors, and every option type.

## Changes

### 0.7.0

Works with NestJS 12 as well as 11. No behaviour change.

### 0.6.0

Behaviour change on the MCP endpoint:

- **An outage answers `503` with `Retry-After`**, not `500`. It covers a `503` HttpException and
  Prisma, PostgreSQL or network connection errors thrown by `resolveCaller`, `verifyAccessToken` or
  the tool registrars. To have another failure answered the same way, throw Nest's
  `ServiceUnavailableException`. An error inside a tool call is still a tool error in a `200`.
- **`isMcpOutage`** and **`MCP_OUTAGE_RETRY_AFTER_SECONDS`** are exported.

### 0.5.0

Behaviour change in the superadmin data tools, plus one optional addition:

- **The default redaction rule matches within words, never across them** (see Superadmin data
  tools). Fields where a secret word only straddled a word boundary, or ordinary words, are now
  returned, filterable and writable: `otp` in `doNotPublish`, `hash` in `hasHelmet`, `basalt`,
  `hashtag`, and `token` followed by a metadata word (`tokenTtlHours`, `apiTokensCount`).
  Run-together names (`stripesecretkey`, `otpauthUrl`, `tokenvalue`) and token ids and versions
  (`tokenId`, `tokenVersion`) stay redacted. An app that relied on the substring match to hide a
  secret field the new rule misses adds it to `policy.redactFields`; check `redactedFields` in
  `data_models`.
- **`isMcpAdminDataRedactedFieldName`** and **`adminDataFieldWords`** are exported.
  `MCP_ADMIN_DATA_REDACTED_FIELD_PATTERN` is still exported but deprecated: it is the 0.4 substring
  pattern and the catalog no longer uses it.
- **`policy.tenant`** (optional): the cross-tenant warning in `data_update` and `data_update_many`
  dry runs. Off unless set; a warning only, never a refusal, and a failed lookup only drops the
  warning. Checked at startup against `models`. `AdminDataRelation` gains `toFields`.

### 0.4.1

Behaviour change in the superadmin data tools: a foreign key that points into a read-only model
(the defaults or `policy.readOnlyModels`) is no longer writable. With `Organization` or `User`
read-only, a write can no longer move a row into another organization or onto another user, and a
model whose required foreign key points at a read-only model can no longer be created through
`data_create`. `data_delete` states that its cascade preview covers catalog models only.

### 0.4.0

New, backward compatible for 0.3.0 hosts:

- **Superadmin data tools** (`createMcpAdminDataTools`; see Superadmin data tools). Nothing
  changes until an app registers them and mints scoped tokens.
- **`McpAuthContext.tokenId` and `.scopes`**, filled by `resolveMcpCaller` from
  `req.apiTokenId` and `req.apiTokenScopes`. An app on an external authorization server sets them
  in `verifyAccessToken` if it wants the data tools.
- **Scope constants**: `MCP_ADMIN_DATA_SCOPE`, `MCP_ADMIN_DATA_WRITE_SCOPE`,
  `MCP_RESERVED_SCOPE_PREFIX`, `isReservedMcpScope`, `stripReservedScopes`, `hasMcpScope`.

Behaviour change:

- **The OAuth server strips `admin:` scopes** at `/authorize` and `/token`; `createAccessToken`
  receives the stripped scope (falling back to `openid` when nothing is left). A client that asked
  for an `admin:` scope gets a token without it rather than an error.

### 0.3.0

New, all optional and backward compatible for 0.2.0 hosts:

- **External authorization server** (`externalAuthorizationServer`, `McpExternalModuleOptions`,
  `authorizationServer: 'external'`): no OAuth routes; the protected-resource document lists the
  app's issuer, and `verifyAccessToken(token, req)` authenticates bearer tokens.
- **`createAccessToken` receives `client`** (`{ clientId, clientName, kind }`) and `scope`, so a
  host can label or key the token by its client without a request-scoped store.
- **`protectedResourceMetadata`**: `scopes_supported` (and the challenge's `scope`),
  `resource_name`, `resource_documentation`, the challenge URL's `location`, response headers.
- **A denial's `code`** is sent in the `403` body.
- **Reference Prisma stores** for codes and consent requests, and the table shapes, for apps that
  run more than one instance (see Code and consent stores). The store interface is unchanged.

Behaviour changes:

- **OAuth routes are rate limited by the package** (`oauthRateLimits`, on by default; see OAuth rate
  limits): `/token` (which had no limit), `/register`, `GET /authorize` and the consent decision.
  `oauthRateLimits: false` restores 0.2.0's behaviour on those routes.
- **The consent decision is limited per signed-in user**, not per IP. It no longer has
  `@UseGuards(ThrottlerGuard)`/`@Throttle({ signup })`; a spec in the app that pins the route's
  guards changes accordingly. An app that skipped the `signup` throttle on it (with `SkipThrottle`
  on `McpOAuthController.prototype.decideAuthorization`) can drop that: it is harmless but no
  longer needed.
- **The consent decision reads the session before it takes the pending request** (to key the
  limit). The answers and their order are unchanged, and a request without a session still uses the
  pending record up.
- **`/token` responses carry `Cache-Control: no-store` and `Pragma: no-cache`** (RFC 6749 section
  5.1; they were missing).
- **A bearer token is read after any whitespace** following `Bearer` (it required one space).
- `McpOAuthController.register` takes the request and response as optional second and third
  arguments; `getProtectedResourceMetadata` the response as an optional second.
- `McpOAuthService.createAccessToken` takes `{ client, scope }` as an optional fifth argument.
- `forRoot` provides the options through a factory that checks them (it used `useValue`).

### 0.2.0

New options, all optional:

- `resolveBaseUrl`: the trusted public origin (see Public origin). Without it, behaviour is 0.1.0's.
- `allowPrivateUseRedirectSchemes`: accept native apps' private-use redirect URIs (see Redirect
  URIs). Default false.
- `validateRegistration`: a hook for the registration policy (see Registration policy).

Behaviour changes for 0.1.0 adopters:

- **Redirect URIs are an allowlist.** 0.1.0 accepted any scheme but script and local-file ones,
  on registration, in metadata documents and at `/authorize`. 0.2.0 accepts `https` and loopback
  `http` only, plus private-use schemes (dotted or not) with `allowPrivateUseRedirectSchemes`, and
  refuses credentials in a URI. With the option off (the default), a private-use redirect is
  refused on every path, **including registrations stored under 0.1.0 and Client ID Metadata
  Document clients**: those clients must authorize again with an `https` or loopback redirect, or
  the app turns the option on. With it on, private-use schemes 0.1.0 accepted keep working; only
  network, browser and messaging schemes (`ftp:`, `ws:`, `wss:`, `view-source:`, `mailto:`, `tel:`,
  `sms:`, ...) and URIs with credentials are refused, which 0.1.0 allowed.
- **Registration is stricter by default.** `POST /api/mcp/register` refuses a `client_name` over
  100 characters (0.1.0 cut it at 200), and stores `http(s)` redirect URIs normalised and all of
  them de-duplicated. A client name from a metadata document is cut at 100 (was 200).
- **`/authorize` re-checks `redirect_uri`** for every client, not only metadata-document clients,
  so a stored URI that is now unacceptable is refused.
- **A registered `http(s)` redirect URI matches its normalised form**, so normalising at
  registration does not break a client that sends the string it registered.
- **Records without a `resource`** are bound to this endpoint instead of yielding an unbound token
  (or failing at the database); see Authorization codes.
- `McpOAuthController.token` takes the request as an optional third argument.
- `McpOAuthService.validateRedirectUris` is deprecated in favour of `validateRegistration`, and
  applies the 0.2.0 policy: it refuses private-use schemes unless `allowPrivateUseRedirectSchemes`
  is set, the refused schemes above, and URIs with credentials.
- `isAcceptableRedirectUri(uri, policy?)` and `parseClientMetadataDocument(id, raw, policy?)` take
  the redirect policy; without it they are strict. `MAX_REGISTERED_REDIRECT_URIS`,
  `MAX_REDIRECT_URI_BYTES` and `DEFAULT_CLIENT_NAME` now live in the registration module (same
  names, still exported from the package root), with `MAX_CLIENT_NAME_LENGTH` (100).

Unchanged: `registerStrictTool`, the stores and their TTLs and caps, the body cap, the rate limit and
`resolveCaller`. A code is still used up by a failed exchange (see Authorization codes).

## Planned

Not yet in the package; the option types are shaped so these can be added without breaking changes:

- `oauth: false`, for an endpoint that accepts only the app's own tokens (no OAuth routes or
  `resource_metadata`). External mode covers an app with its own authorization server.
- A shared (Redis) store for the OAuth rate limits, so they count across instances.
- Per-tool authorization and handler wrappers (audit, error mapping, budgets) around app registrars.
- Standard Schema input helpers and a shared tool catalog.
- A configurable endpoint path and throttler name.

## License

MIT
