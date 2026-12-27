# Nestled Starter Template

Nestled is a production-ready SaaS starter built with an Nx monorepo, a NestJS
GraphQL API, Prisma/PostgreSQL, React Router, Apollo Client, organization
tenancy, RBAC foundations, billing, admin tooling, audit logging, and generated
typed SDKs.

The template is designed to give new applications the boring but difficult SaaS
foundation up front so teams can focus on their product-specific features.

## Stack

- Monorepo: Nx with pnpm
- API: NestJS, GraphQL, Prisma, PostgreSQL
- Web: React, React Router v7, Apollo Client
- Shared: generated GraphQL SDK and TypeScript utilities
- Admin: scoped platform RBAC, generated root CRUD, and data browser

Every app built from the template runs the same library versions: the Nestled stack,
[`.nestled-updates/stack.yaml`](../../.nestled-updates/stack.yaml). `npx @nestledjs/upgrades apply`
keeps a project in line with it. See [`docs/template/stack.md`](stack.md).

## Getting Started

Prerequisites:

- Node 24.23.0, the Node 24 LTS line (pinned in `.tool-versions` and `.nvmrc`; `engines` requires at least 24.23.0)
- pnpm
- PostgreSQL or Docker

Install dependencies:

```bash
pnpm install
```

Create environment file:

```bash
cp .env.example .env
```

Set at least:

```bash
DATABASE_URL=postgresql://prisma:prisma@localhost:5432/prisma
SITE_URL=http://localhost:4200
API_URL=http://localhost:3000
```

`JWT_SECRET` and `API_COOKIE_SECRET` can stay empty, and `TWO_FACTOR_ENCRYPTION_KEY` commented
out, for local development: under `NODE_ENV=development` or `test` the API uses a built-in development value. A
deployment needs its own (`openssl rand -hex 32` for each): outside those two modes the API refuses
to start without a `JWT_SECRET`, or with a placeholder value published with the template in any of
the three, and warns at startup about one shorter than 32 characters.

The default ports are the same in every nestled app, so only one can run at a time. To run
several side by side, choose a unique port block with
[`docs/dev/dev-ports.md`](../dev/dev-ports.md), record it in a private team inventory, and set it
in `.env` — no code change is needed. `.env.example` documents which port and URL vars must move
together; `pnpm nestled-doctor` warns when only one half has.

Generate Prisma and seed:

```bash
pnpm prisma generate
pnpm prisma:seed
```

Run the apps in separate terminals:

```bash
pnpm dev:api
pnpm dev:web
```

## Database

Use Prisma directly for migrations:

```bash
pnpm prisma migrate dev
pnpm prisma migrate deploy
```

Use the provided seed script for baseline data:

```bash
pnpm prisma:seed
```

## Code Generation

After changing the Prisma schema, run:

```bash
pnpm db-update
```

This regenerates Prisma-related code, generated CRUD, model metadata, and the
GraphQL SDK.

Generated admin CRUD documents live under `libs/shared/sdk/src/__admin` and are replaced during
generation. User-facing documents under `libs/shared/sdk/src/graphql` are application-owned: add
them only for explicit application resolvers, and do not call generated CRUD fields from them.

## Routes

Web routes are not auto-discovered. When adding or moving a page, update:

```text
apps/web/app/routes.tsx
```

## Admin Data Browser

The admin area includes generated CRUD and a data browser for operational
management. Normal application models should generate admin CRUD. Security-
sensitive internal models, such as password hash history or token material, can
opt out with a documented `@skipCrud` annotation.

Generated CRUD and the data browser are root-only. Delegate ordinary platform operations through
code-owned platform permissions and the `/admin/access-control` console instead of lowering that
boundary.

## Roles and permissions

Platform roles authorize cross-organization operational work. Organization roles authorize work
inside a verified organization membership. The template keeps their tables, decorators, APIs, and
management surfaces separate so a null organization ID never changes a role's meaning.

The reusable platform-admin console lives at `/admin/access-control`. The client-facing
organization role example lives at `/settings/roles` and is intentionally application code so you
can adapt terminology, seats, ownership, and delegation rules. Permission keys are defined in seed
catalogs; administrators compose roles but cannot invent new keys through the UI.

See [`docs/security/scoped-rbac.md`](../security/scoped-rbac.md) before adding a capability.

## Billing

Stripe billing is optional. If Stripe environment variables are not configured,
billing features should remain disabled rather than blocking local development.

## Session Cookies & Split-Subdomain Deploys

The API sets the session cookie's `Domain` attribute from `API_COOKIE_DOMAIN`.
For local development leave it as `localhost` (host-only). When the web app and
API are deployed on different subdomains (e.g. `app.example.com` +
`api.example.com`), set it to the shared registrable domain with a leading dot:

```bash
API_COOKIE_DOMAIN=.example.com
```

On such a split-subdomain deploy the web service **must** know the same value.
Set `API_COOKIE_DOMAIN` on the web service too, the same name the API uses. On
Railway, reference the API's variable from the web service:

```bash
API_COOKIE_DOMAIN=${{api.API_COOKIE_DOMAIN}}
```

`VITE_COOKIE_DOMAIN` also works, at runtime or inlined at build time, and wins if
both are set on the web service. A comma-separated value sets the cookie on its
first entry; `localhost`, `127.0.0.1` and `[::1]` (exactly) mean a host-only
cookie. The API and the web server apply the same rule
(`cookieDomainFromSetting` in `libs/api/config` and `apps/web/app/session/session-cookie.ts`).

Every sign-out the web server performs (`/force-logout`, the server render's
sign-out on a rejected session, the root loader's redirect to `/login`) expires
the session cookie both for that domain and host-only. If the web service does
not know the domain, the parent-domain cookie the API set survives a sign-out
and signs the user straight back in. The `expired=1` circuit breaker in the
login/root/force-logout loaders stops that turning into a login↔dashboard
redirect loop, but only a matching domain gives a clean logout. Leave both
unset/`localhost` for single-host or local deploys.

Common variables:

```bash
STRIPE_SECRET_KEY=sk_test_...
STRIPE_PUBLISHABLE_KEY=pk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
STRIPE_CURRENCY=usd
```

## Signup Protection

Email verification is optional by default (`REQUIRE_EMAIL_VERIFICATION=false`): a new password
signup is signed in at once and its organization created, and the verification email is still
sent and can be followed later. With `REQUIRE_EMAIL_VERIFICATION=true`, new signups must verify
their email before they get a session or an organization; the organization they asked for is
created when the verify link is opened. An account that has not verified (an older session, an
API token, an MCP client) is then refused everything except `me`, the verify and resend operations
and `logout`, and the web app shows it a "verify your email" screen.

Every verification email carries a link and a 6-digit code; either verifies the account. The code
expires after 15 minutes (72 hours in the sweep's notice), is stored hashed, works once, is bound
to the account and its primary address, and is thrown away after 5 wrong tries; attempts are also
limited per IP and per account, with at most 20 wrong codes per account a day.
It is entered with `verifyEmailCode(email, code)` signed out (register's "check your email", a
refused login, resend, a failed link) or `verifyMyEmailCode(code)` signed in. Refusals are generic
and never say whether an address has an account.

**Verify later.** With verification optional, `VERIFY_BEFORE_SENSITIVE_ACTIONS=true` still refuses
an unverified account, with `EMAIL_VERIFICATION_REQUIRED_FOR_ACTION`, when it invites teammates or
creates API, MCP or admin data tokens; the web app answers with a "verify your email to do this"
prompt (resend and code entry). Gate an app's own operations with the same switch by adding
`@RequireVerifiedEmail()` (from `@nestled-template/api/utils`) to the resolver or controller method,
after its auth guard; `verifiedEmailRefusal(enabled, user)` applies the rule outside a resolver.

**Unused-account sweep.** With `UNVERIFIED_ACCOUNT_CLEANUP_ENABLED=true`, a daily job finds unused
accounts: never verified, not signed in to and no session created or used after the signup day, and
nothing in their organization beyond what signup created. At `UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS` it
deactivates each and sends one email, "we deactivate unused accounts, click to keep yours", with a
signed single-use "keep my account" link, a code and the deletion date. The link (or code) verifies
the email, reactivates the account and sends the person to sign in. Signing in to a paused account
with the right password answers `ACCOUNT_PAUSED_UNUSED` (a wrong one reveals nothing), emails the
link and code again, and the login page takes the code and signs them in. At
`UNVERIFIED_ACCOUNT_DELETE_DAYS`, and no sooner than the difference after that email, an account
that is still unused with an empty organization is deleted; any other stays deactivated. The sweep
never deactivates an account that is not unused, and never touches super admins, invited or
login-provider accounts, accounts with a platform role or an API token, shared organizations, or
`CLEANUP_EXCLUDED_EMAIL_DOMAINS`. The API refuses to start unless `UNVERIFIED_ACCOUNT_DELETE_DAYS` is
at least `UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS` + 7.

Invited accounts start unverified and are sent the verification email, like any other. The
invitation token is only in the mailed link (no API returns it, not even to the inviter), but
holding the link is still not taken as proof that the invitee controls the address.
With verification required, an invitee joins the organization but signs in only after verifying.

**On by default, whatever the verification setting**, so check them before deploying:

- **Login limits.** `login`, `forgotPassword` and code entry are limited to `LOGIN_THROTTLE_LIMIT`
  (10) per 15 minutes per client IP and account, and `LOGIN_THROTTLE_IP_LIMIT` (100) per client IP.
  Successful sign-ins count. Behind a proxy set `TRUST_PROXY_HOPS` correctly, or every visitor
  shares the proxy's address and the IP-wide limit.
- **Register bot traps.** `register` needs the `formToken` from `signupSettings` and a blank
  honeypot, no sooner than 3 seconds after the token was fetched. A client other than the web form
  that calls `register` without them gets a normal-looking answer and no account.
- **Provider sign-in** no longer links to an existing account when the provider has not verified
  the address, and new provider accounts get the signup checks (disposable domains, MX, a per-IP
  limit, `PUBLIC_SIGNUP_ENABLED`). When the provider has verified the address and the existing
  account has never proven any address (never verified, holds no verified address, no email change
  pending), the sign-in is the first proof of ownership: the address is marked verified,
  the provider is linked, and every credential issued before (password, sessions, API and MCP
  tokens, two-factor setup, other provider links, pending resets) is removed. The account's data
  stays, and the address is mailed a notice. An established account whose address is unverified
  right now (an email change waiting to be confirmed, say) is never taken over: the sign-in is
  refused until its owner verifies the address. A provider sign-in must start at
  `/api/auth/<provider>/authorize` on the API's own origin and finish in the same
  browser within 10 minutes (a signed `state` in a host-only cookie, and for Google a `nonce`).
- **Two-factor codes.** A pending sign-in allows 5 codes (authenticator or backup), then is void
  and the sign-in starts again. One account allows 10 codes per 15 minutes across sign-ins and 20
  wrong codes a day. Every limit expires by itself. At the day's limit the account is mailed that
  someone knows its password; a password reset or an admin's `unlockAccount` clears the counts.
- **Sensitive account changes** (`changeEmail`, `changePassword`, `enable2FA`, `disable2FA`,
  `linkOAuthAccount`, `unlinkOAuthAccount`, `generateApiToken`, `rotateApiToken`,
  `deleteUserAccount`, `transferOrganizationOwnership`, `mintAdminDataToken`, and handing out an
  organization's Owner role by role change or invitation) are
  confirmed with the current password, 10 attempts per account per 15 minutes, from a signed-in
  session only (never an API token or an emulated session). Give an operation
  of your own the same check with `AccountConfirmationGuard` and a `confirmation` argument. An account with no
  password confirms with a 6-digit code mailed to its current address
  (`requestAccountConfirmationCode`).
- Redis-backed rate-limit counters when `REDIS_URL` is set, and `PUBLIC_SIGNUP_ENABLED`.

The switches below take `true`/`false`, `1`/`0` or `yes`/`no`; anything else stops the API at
startup.

| Variable                                                                               | Default       | What it does                                                                           |
| -------------------------------------------------------------------------------------- | ------------- | -------------------------------------------------------------------------------------- |
| `PUBLIC_SIGNUP_ENABLED` (legacy alias `PUBLIC_REGISTRATION_ENABLED`)                   | `true`        | `false`: invitations only. The new name wins when both are set.                        |
| `REQUIRE_EMAIL_VERIFICATION`                                                           | `false`       | `true`: no session or organization before the email is verified.                       |
| `LOGIN_THROTTLE_ENABLED` / `LOGIN_THROTTLE_TTL` / `LOGIN_THROTTLE_LIMIT`               | on / 900 / 10 | Per IP and account limit on `login`, `forgotPassword` and code entry.                  |
| `LOGIN_THROTTLE_IP_LIMIT`                                                              | 100           | Per-IP limit on the same operations, across accounts (same window).                    |
| `SESSION_MAX_CONCURRENT`                                                               | 5             | Sessions one user may hold; signing in past it ends the least recently active one.     |
| `SIGNUP_FORM_TRAP_ENABLED` / `SIGNUP_FORM_MIN_SECONDS` / `SIGNUP_FORM_MAX_AGE_SECONDS` | on / 3 / 3600 | Honeypot and signed form timestamp on register.                                        |
| `REDIS_URL`                                                                            | unset         | Where rate-limit counts are kept; memory when unset or unreachable.                    |
| `VERIFY_BEFORE_SENSITIVE_ACTIONS`                                                      | `false`       | `true`: unverified accounts may not invite or create tokens (`@RequireVerifiedEmail`). |
| `UNVERIFIED_ACCOUNT_CLEANUP_ENABLED`                                                   | `false`       | The daily unused-account sweep (deactivate and email, later delete).                   |
| `UNVERIFIED_ACCOUNT_DEACTIVATE_DAYS` / `UNVERIFIED_ACCOUNT_DELETE_DAYS`                | 7 / 30        | When the sweep deactivates and emails, then deletes.                                   |
| `CLEANUP_EXCLUDED_EMAIL_DOMAINS`                                                       | empty         | Domains (and subdomains) the backfill and cleanup never touch, e.g. agent identities.  |
| `E2E_ALLOWED_DB_HOSTS`                                                                 | empty         | Extra database hosts the e2e suite may use (a CI service), besides this machine.       |

Deploying this release needs no backfill: verification stays optional. Turning verification on (`REQUIRE_EMAIL_VERIFICATION=true`) for an existing database, in
this order:

1. Apply the migration (`pnpm prisma:deploy`) while the current API keeps serving. It is
   additive, and the backfill reads the column it adds.
1. `pnpm accounts:backfill-verified`: a dry run that lists the existing accounts it would mark
   verified (signed in with an organization holding data, a login-provider account, or invited).
1. The owner reviews the list.
1. `pnpm accounts:backfill-verified --apply` (add `--mark-email-verified` to also record their
   primary address as verified).
1. Set `REQUIRE_EMAIL_VERIFICATION=true` and deploy.

Enabling the unused-account sweep, per app and independent of the above:

1. Apply the migrations (`pnpm prisma:deploy`).
1. `pnpm accounts:cleanup-unverified`: a dry run that lists each account the sweep would act on
   (id, address, created, and "deactivate + email" or "delete").
1. The owner reviews the list.
1. Set `UNVERIFIED_ACCOUNT_CLEANUP_ENABLED=true` and deploy; the daily job does the rest
   (`--apply` runs the same pass by hand, mailing through the API's settings).

## Deployment

For cookie-based auth across web and API domains, deploy both services under the
same registrable root domain:

- Web: `app.example.com`
- API: `api.example.com`

Set `SITE_URL`, `API_URL`, `ALLOWED_ORIGINS`, and cookie domain values to match
the deployed domains.

Uploads default to `STORAGE_PROVIDER=local`, which writes to the API container's disk and loses
every file on redeploy. A deployed API refuses to start on it, so choose a real provider first: see
[`docs/storage.md`](../storage.md).

## Claude PR Review

`.github/workflows/claude-code-review.yml` has Claude review each pull request that changes code,
with one summary comment updated on every push and inline comments on specific lines. It is
advisory, not a required check, and it uses the Claude subscription of whoever owns the token.

To turn it on, run `claude setup-token`, add the token as the repository secret
`CLAUDE_CODE_OAUTH_TOKEN`, and install the Claude GitHub App on the repository. Without the secret
the job passes and does nothing. See [`docs/claude-code-review.md`](../claude-code-review.md).

## Verification

Useful checks:

```bash
pnpm lint
pnpm test
pnpm typecheck
pnpm build:api
pnpm build:web
```

For focused Nx checks:

```bash
pnpm nx show projects
pnpm nx show project api
pnpm nx build api
pnpm nx test data-browser
pnpm nx test access-control
```
