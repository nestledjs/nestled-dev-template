# Repository Guidelines

## Project Overview

**Nestled Template** is a production-ready SaaS starter template with auth, profiles, organizations/teams, RBAC, billing/subscriptions, admin area, and audit logging. Built as an Nx monorepo with a NestJS GraphQL API and React web frontend.

**Key Stack:**

- **Monorepo:** Nx with pnpm
- **API:** NestJS + GraphQL + Prisma (PostgreSQL)
- **Web:** React with React Router v7 + Apollo Client
- **Shared:** Generated GraphQL SDK, TypeScript utilities

## This Repository Is Public

Everything committed here, and every issue, PR, comment and commit message, is public. Nestled is used by
operators we don't know, on installations we must never identify.

- **Never name a downstream project, client, organization or site**, here or in any public nestledjs repo,
  and never link a private repository. Describe defects in template terms ("on release 2026.10.1,
  `register()` does X"), not by where they were found.
- **Never describe an unfixed vulnerability publicly.** Security problems go through
  [private vulnerability reporting](https://github.com/nestledjs/nestled-dev-template/security/advisories/new).
  The fix ships first; a generic advisory follows.
- **Installation-specific detail stays private,** in the operator's own repository (`.nestled/`) or notes,
  never in this repo.
- **Issues:** template issues are filed here, never on `nestled-template`. Write them against the template,
  with a reproduction on a fresh clone where you can. Maintainers can skip the reproduction, but not this
  content rule.
- **Upgrade notes** (`.nestled-updates/upgrade-notes/`) read like a changelog: the defect, its impact, and the
  template-relative fix. Leave out where it was found.
- The full policy, including how security fixes are handled before disclosure, is in
  [docs/PUBLIC-REPOSITORY-POLICY.md](docs/PUBLIC-REPOSITORY-POLICY.md).

## Project Structure & Module Organization

Application code lives in `apps/`: `apps/api` is the NestJS GraphQL API, `apps/web` is the React/React Router web app, and `apps/api-e2e` contains API end-to-end tests. Shared code lives in `libs/`:

- `libs/api/*` — Backend libraries:
  - `config` — Configuration module
  - `core` — Core business logic and models
  - `custom` — Custom resolvers and plugins
  - `generated-crud` — Auto-generated CRUD resolvers (do not edit)
  - `integrations` — External service integrations (Stripe, email, storage)
  - `prisma` — Prisma client and database utilities
  - `utils` — Backend utilities (guards, decorators, helpers)
- `libs/shared/*` — Isomorphic code:
  - `apollo` — Apollo Client configuration
  - `sdk` — Generated GraphQL SDK (TypeScript types + operations)
  - `styles` — Shared styles
  - `utils` — Shared utilities
- `libs/web/*` — Web-specific helpers/components
- `libs/web-ui` — Low-level UI primitives (Storybook available)
- `libs/shared-components` — Shared React components
- `libs/data-browser` — Data browsing UI components
- `libs/access-control` — Reusable platform access-control UI

Static assets are in `apps/web/public`; helper scripts are in `scripts/`.

## Build, Test, and Development Commands

Use pnpm from the repository root.

### Install & Setup

```bash
pnpm install
cp .env.example .env   # then edit DATABASE_URL and other secrets
pnpm nx run api-prisma:generate
pnpm prisma:seed
```

### Running the Apps

```bash
pnpm dev:api      # API server (localhost:3000)
pnpm dev:web      # Web app (separate terminal)
```

Every nestled app defaults to these same ports, so only one runs at a time. To run several side
by side, choose a unique port block with [`docs/dev/dev-ports.md`](docs/dev/dev-ports.md), record
the assignment in a private team inventory, and set it in the local `.env` — no code change
needed. Never add real repo/client assignments, local sites, or IP ranges to this public repo.
`pnpm nestled-doctor` warns when half a port pair has moved.

### Building

```bash
pnpm build:api
pnpm build:web
pnpm nx build <project-name>
```

### Testing

```bash
pnpm test                          # run Nx test targets (unit/component; never the API e2e)
pnpm test:e2e                      # scripted end-to-end tests
pnpm nx test <project-name>        # focused project test
pnpm nx e2e api-e2e                # API e2e tests

# Test database management (port ${POSTGRES_TEST_PORT:-5433}, separate from dev DB on ${POSTGRES_PORT:-5432})
pnpm test:db:start
pnpm test:db:reset
pnpm test:db:stop
./scripts/test-db.sh start|stop|reset|logs|migrate|ensure|url   # ensure: create a missing local *_test database
```

### Linting & Formatting

```bash
pnpm lint               # ESLint for every project
pnpm format             # write Nx formatting
pnpm format:check       # check formatting
pnpm typecheck          # every project: app/lib, spec and storybook configs (scripts/typecheck-project.mjs),
                        # then scripts/ and tools/ (pnpm typecheck:workspace)
```

A script under `scripts/` that imports a lib (`@nestled-template/...`) runs with
`pnpm tsx --tsconfig scripts/tsconfig.json scripts/<name>.ts`. tsx reads `./tsconfig.json` by
default. The template's root has none, so without the flag the path aliases would not resolve; a
project that added a root tsconfig.json would get that file's settings instead of these.

### Typecheck Memory

`pnpm typecheck` runs one Nx project at a time (`--parallel=1`). Peak memory is roughly the heaviest
compiler times the parallelism, plus about 0.5 GB for Nx, pnpm and the runner. The heaviest config
in a template clone is `apps/api` (about 1.3 GB, mostly third-party type declarations). Measured on
a template clone in a 3 GB Linux container, uncached:

| `--parallel`   | process-tree peak                  |
| -------------- | ---------------------------------- |
| 1              | about 1.85 GB                      |
| 2              | about 2.5 GB                       |
| 3 (Nx default) | over 3.2 GB: out of memory at 3 GB |

- Choose parallelism per host, not per repository: keep 1 on a host with 3 GB or less, use 2 on
  4 GB, and Nx's default on 5–6 GB or more. A clone with a heavier `apps/api` (more SDK clients)
  measures before raising it.
- Measure the peak of the whole process tree, not one process: run
  `NX_DAEMON=false pnpm exec nx run-many -t typecheck --parallel=<n> --skip-nx-cache` inside a
  container with a memory limit (`docker run --memory=3g --memory-swap=3g ...`), or sample the summed
  RSS of the command's process tree every second. `time -l`/`-v` reports a single process only.
- For a one-off faster run on a large host, pass the flag directly:
  `pnpm exec nx run-many -t typecheck --parallel=3 && pnpm typecheck:workspace`.
- `NX_ISOLATE_PLUGINS=false` roughly halves the memory of Nx's project-graph phase (one worker per
  plugin, about 1.9 GB down to 0.9 GB on a warm cache). It does not lower the uncached peak, which
  the compilers set. The `typecheck` script does not set it, because an inline `VAR=value` fails in
  Windows `cmd` and the template has no cross-platform env helper; on a small host set it in the
  shell (`export NX_ISOLATE_PLUGINS=false`, or `$env:NX_ISOLATE_PLUGINS='false'` in PowerShell).
  Nx already turns plugin isolation off in the sandboxes it detects.
- CI (`.github/workflows/ci.yml`) runs typecheck in its own job, three projects at a time with a
  2 GB heap each, which fits GitHub's standard 7.9 GB runner.

### Prisma Operations

```bash
pnpm prisma:generate    # generate Prisma client
pnpm prisma:format      # format schema
pnpm prisma:migrate     # create + apply a migration from schema changes (local DB only)
pnpm prisma:deploy      # apply committed migrations (what Railway runs before each deploy)
pnpm prisma:db-push     # prototype only: push schema without a migration (never for shared envs)
pnpm prisma:seed        # seed database
pnpm prisma:reset       # reset database (destroys data)
pnpm prisma:studio      # open Prisma Studio
```

### Code Generation

```bash
pnpm db-update          # full sync: Prisma → CRUD/models → API schema → typed SDK → Doctor
pnpm sdk                # generate GraphQL SDK only
pnpm sdk:watch          # watch mode for SDK generation
pnpm generate:models    # generate TypeScript models from Prisma
```

### Docker

```bash
pnpm docker:build
pnpm docker:up
pnpm docker:down
pnpm docker:logs
```

## Coding Style & Naming Conventions

TypeScript is the default language. Follow `.editorconfig`: UTF-8, two-space indentation, final newlines, trimmed trailing whitespace. Prettier uses single quotes, no semicolons, trailing commas, 100-character width, `arrowParens: avoid`. Use PascalCase for React components, `useCamelCase` for hooks, `*.spec.ts(x)` for tests, `*.stories.tsx` for Storybook.

## Testing Guidelines

Unit and component tests use Jest and Vitest through Nx project targets. Place tests next to the source they cover when practical, or in existing folders such as `apps/web/tests` and `apps/api-e2e/src`. Run focused checks with Nx, e.g. `pnpm nx test web-ui` or `pnpm nx e2e api-e2e`. The API e2e suite runs only through `api-e2e:e2e`; `api-e2e:test` is its database-free support suite, so `nx run-many -t test` never starts the e2e run or a test database.

## Commit & Pull Request Guidelines

Recent history uses short imperative subjects, often Conventional Commit prefixes such as `feat:` and `chore:`. Keep commits scoped and descriptive, e.g. `feat: add billing webhook validation`. `pnpm install` wires `.githooks/pre-commit` (through the `prepare` script), which formats the staged files with Prettier and scans them with gitleaks when it is installed; never bypass it with `--no-verify`. Before opening a PR, run relevant lint, test, typecheck, and build commands. PRs should include a concise summary, linked issue or task when available, screenshots for UI changes, and notes for migrations, environment variables, or deployment steps.

**All changes land through a pull request against `develop`. Never push directly to `develop`.**
Branch from `origin/develop` rather than checking `develop` out: agents run in per-task git
worktrees, and `git checkout develop` fails there while the main checkout holds it.
The branch rule requiring PRs can be bypassed by maintainer permissions — a direct push succeeds
and only prints `remote: Bypassed rule violations for refs/heads/develop`. Treat that message as a
mistake that needs undoing, not as a normal outcome.

```bash
git fetch origin develop
git switch -c fix/short-slug origin/develop
# ... commit work ...
git push -u origin fix/short-slug
gh pr create --base develop
```

## Release Process

Applies to the published packages `@nestledjs/data-browser` (`libs/data-browser`),
`@nestledjs/shared-components` (`libs/shared-components`), and `@nestledjs/access-control`
(`libs/access-control`). "Release it" means exactly the procedure below.

### Rules

- **Never hand-edit a `version` field.** `nx release version` owns it. A manual bump is what
  produced `shared-components@1.0.15` with no matching git tag.
- **Never run `pnpm pub-release` or `pnpm pub-version`.** They are unscoped and act on both
  packages at once. Always scope with `-p <project>`.
- **Tag only commits that exist on `develop`.** `nx.json` sets
  `version.currentVersionResolver: git-tag`, so the newest tag _is_ the source of truth for the
  next version. The repo allows squash, rebase, and merge commits, so a tag created on a feature
  branch can point at a commit that never lands on `develop`. Version on a branch, tag after merge.
- **A published version and its git tag must always both exist.** If either step fails, fix it
  before doing anything else — divergence here silently breaks the next release.
- **Publishing requires an npm OTP**, which only a human can supply. Expect to hand the publish
  command to the user.
- **Releasing `shared-components` cascades into `data-browser`**, because data-browser peers on
  it; nx bumps both. Expect two versions and two tags. Releasing `data-browser` alone does not
  cascade.
- **Releasing `access-control` is independent.** It peers only on React and does not bump either
  existing package.

### Phase 1 — version bump, via PR

```bash
git fetch origin develop
git switch -c release/<project>-<version> origin/develop
pnpm nx release version -p <project> --specifier <patch|minor|major> --git-commit --no-git-tag
git push -u origin release/<project>-<version>
gh pr create --base develop
```

`--no-git-tag` is essential: the tag is created in Phase 2, after the commit is on `develop`.
Confirm the version nx computed matches expectations before opening the PR — `--dry-run` first if
unsure.

### Phase 2 — publish, after the PR merges

```bash
git fetch origin develop && git switch --detach origin/develop
pnpm nx run <project>:build --skip-nx-cache
node -p "require('./dist/libs/<project>/package.json').version"   # sanity-check the built artifact
cd dist/libs/<project> && npm pack --dry-run                      # inspect what will ship
```

Then publish (the user runs this — the OTP is interactive and single-use):

```bash
pnpm nx release publish -p <project> --otp=<CODE>
```

Immediately after a successful publish, tag the released commit and push it:

```bash
git tag -a <project>@<version> -m "<project>@<version>"
git push origin <project>@<version>
```

### Phase 3 — verify

```bash
npm view @nestledjs/<project> version                                   # matches the release
git tag --list '<project>@*' --sort=-v:refname | head -1                # matches npm
git status --porcelain                                                  # clean
```

The newest git tag and the npm `latest` version must agree. If they do not, resolve it
immediately — either push the missing tag, or backfill it against the commit that was published.

Changelog generation is deliberately not part of this process. `nx.json` configures
`changelog.projectChangelogs.createRelease: github`, but no `CHANGELOG.md` exists in these packages
and no GitHub release has ever been cut, so `nx release changelog` has never run here. Do not
introduce it as part of a routine release; make it a deliberate separate change if wanted.

## Generated Admin CRUD and Explicit Application APIs

Generated CRUD is a super-admin management surface. Every generated query and mutation must use
`GqlAuthAdminGuard` and `@AdminOnly()`; Prisma `@crudAuth` annotations are forbidden and Doctor fails
when one is present. Do not lower generated CRUD to satisfy an application or frontend workflow.

Clients may submit any GraphQL document, but they can only call fields and arguments declared in the
schema. Application resolvers therefore define their own inputs and explicit Prisma `where` and
`select` clauses. They must not accept generated CRUD inputs or inject
`ApiCrudDataAccessService`. The legacy public `createSelect` helper no longer exists.

### Custom Resolvers and Generated CRUD

Generated CRUD methods and generated SDK admin operation names are reserved. Do not edit
`libs/api/generated-crud/*`, do not override generated CRUD methods, and do not create custom
operations that reuse generated names such as `create<Model>`, `update<Model>`, `delete<Model>`,
`<model>`, `<models>`, `<models>Count`, or `__Admin*`.

Generated admin SDK documents live under `libs/shared/sdk/src/__admin/<model>` and are replaced by
codegen. Application-owned documents live under `libs/shared/sdk/src/graphql/<feature>` and must
call only explicit application resolvers; never wrap a generated CRUD root field in a differently
named public operation. Do not create empty `.graphql` placeholders. The generated
`graphql/core/core.graphql` document establishes the application source tree.

`ApiGeneratedCrudFeatureModule` is the sole registration point for generated CRUD resolver
providers. Default model resolvers under `libs/api/custom/src/lib/default/<model>` are independent,
additive resolvers and must not extend `Generated<Model>Resolver`. Never duplicate or override a
generated operation name.

All handwritten application operations belong under `libs/api/custom`, regardless of whether they
are anonymous, authenticated, staff-only, or super-admin-only. Place an operation under
`libs/api/custom/src/lib/default/<model>` when one Prisma model is its primary domain owner. This
includes custom staff and admin operations such as `staffUsersList` or `adminDeleteUser`. Place a
capability under `libs/api/custom/src/lib/plugins/<feature>` when it spans multiple models or owns a
larger product workflow. Authorization level does not determine the folder.

Use names that communicate the operation's audience or workflow and cannot collide with generated
admin CRUD:

```typescript
@Resolver(() => Organization)
export class OrganizationResolver {
  @Mutation(() => Organization)
  userCreateOrganization(@CtxUser() user: User, @Args('input') input: UserCreateOrganizationInput) {
    // Service uses ApiCoreDataAccessService with an explicit user-scoped where/select.
  }
}
```

Use `ApiCoreDataAccessService` for handwritten Prisma access. That service is not generated CRUD;
the resolver or service remains responsible for ownership, tenant scope, selected fields, and
auditing. Resolve user-visible relations deliberately with an explicit query or guarded
`@ResolveField` instead of compiling the incoming selection set recursively.

The only generated CRUD import allowed in handwritten code is `ApiGeneratedCrudFeatureModule` in
`apps/api/src/app.module.ts`, solely to register the sealed admin CRUD surface. Never import,
inject, extend, wrap, or compose generated CRUD inputs, services, or resolvers from a handwritten
resolver or service. This rule also applies to admin-only workflows: protect their explicit
resolver with `GqlAuthAdminGuard` and `@AdminOnly()`, define a purpose-built input, and query Prisma
through `ApiCoreDataAccessService`.

For cross-model features, create a separate plugin resolver under
`libs/api/custom/src/lib/plugins/<feature>` instead of adding unrelated behavior to a default model.

Use `libs/api/integrations` only for thin, reusable NestJS wrappers around third-party providers or
infrastructure, such as SendGrid, Infusionsoft, Stripe, or a storage SDK. Integration services may
expose injectable methods such as `sendgrid.send(...)`; product queries, mutations, authorization,
and workflow decisions remain in `custom/default` or `custom/plugins`.

### Standard Pattern Summary

1. Every normal model gets generated admin CRUD (organization, createOrganization, etc.)
2. Every handwritten application operation lives in `custom`, at any authorization level
3. Avoid `@skipCrud` except for documented security-sensitive internal models
4. Default model resolvers are independent and only add non-colliding custom methods
5. Generated CRUD is always admin-only and keeps its typed, bounded admin filters
6. Handwritten operations define purpose-built DTOs and explicit data access
7. No handwritten resolver or service composes generated CRUD, including admin-only workflows

## CRUD Generation and Security-Sensitive Exceptions

Use `/// @crudReadOnly` on fields whose writes belong to explicit application workflows. With
generators 3.4.0+, they remain readable and filterable but are omitted from generated create/update
inputs and admin editors. Relation annotations also protect the foreign key and inverse write
aliases. `@graphqlOmit` remains the rule for fields that must not be readable at all. Neither
annotation replaces database invariants needed across handwritten and generated write paths.

**DEFAULT PRINCIPLE**: Generate admin CRUD for every normal application model. Do not use
`@skipCrud` to avoid authorization work, hide incomplete models, or create user-specific behavior.
Generated CRUD gives super admins a predictable management surface; custom user workflows belong in
separate resolvers.

`@skipCrud` is allowed only for explicitly documented security-sensitive internal models where even
super-admin generic browsing would be risky or misleading, such as password hash history, token
material, provider secrets, or one-way credential artifacts. When using `@skipCrud`, add a comment
above the model explaining why generated admin CRUD must not exist and provide any necessary custom
maintenance path.

For normal models, generated CRUD uses standard names; custom resolvers use prefixed names. When you
need user-specific operations, create a separate resolver:

```typescript
@Resolver(() => Organization)
export class UserOrganizationResolver {
  @Query(() => [Organization])
  myOrganizations(@CtxUser() user: User): Promise<Organization[]> { ... }

  @Mutation(() => Organization)
  userCreateOrganization(@CtxUser() user: User, @Args('input') input: UserCreateOrganizationInput): Promise<Organization> { ... }
}
```

Scaffold a model-adjacent resolver only when custom behavior is needed:

```bash
pnpm nx g @nestledjs/generators:model-extension Organization --no-interactive
```

**WRONG** ❌:

```prisma
/// @skipCrud  // Do not use this for normal application models.
model Organization { ... }
```

**ACCEPTABLE** ✅:

```prisma
/// @skipCrud
/// Security-sensitive internal credential history. Password hashes should not be exposed
/// through generic admin CRUD or the admin data browser.
model PasswordHistory { ... }
```

## Prisma Import Paths

**CRITICAL**: Always import Prisma types from the project's wrapper, NOT from `@prisma/client` directly.

```typescript
// ✅ CORRECT
import { PrismaClient, User, Upload, StorageProvider } from '@nestled-template/api/prisma'

// ❌ WRONG — will cause build errors
import { User } from '@prisma/client'
```

**Why**: This project uses a custom Prisma wrapper at `@nestled-template/api/prisma`. Importing directly from `@prisma/client` will fail because types are generated in a custom location.

## Route Registration — CRITICAL WORKFLOW STEP

**CRITICAL RULE**: Every time you create or move a page component, you MUST update the route configuration in `/apps/web/app/routes.tsx`.

Routes are NOT auto-discovered from the file system. Without route registration, pages will 404 even if the file exists.

```typescript
// apps/web/app/routes.tsx
export default [
  route('', './routes/_layout.tsx', [
    route('', './routes/_authenticated/_layout.tsx', [
      route('admin', './routes/admin/_layout.tsx', [
        index('./routes/admin/_index.tsx'),
        route('users', './routes/admin/users/_index.tsx'),
        route('audit-logs', './routes/admin/audit-logs/_index.tsx'), // ← new pages go here
      ]),
    ]),
  ]),
] satisfies RouteConfig
```

## Schema Annotations: Calendar Dates vs Timestamps

PostgreSQL-backed Prisma models have no date-only scalar — every temporal column is `DateTime`, so
a birth date and a login timestamp are indistinguishable by type. Mark the columns that are
conceptually a calendar day:

```prisma
/// @dateOnly
birthDate DateTime?
```

The crud generator already copies a field's doc comment into `DatabaseField.documentation`, so the
annotation reaches the client with no generator change. `isDateOnlyField` in
`libs/data-browser/src/lib/utils/graphql-utils.ts` and in `libs/shared/utils/src/lib/table-utils.ts`
is the only supported way to ask the question.

- **A calendar day** is stored at midnight UTC and must be read, rendered, and submitted on the
  **UTC** calendar. Reading it locally moves it to the previous day west of UTC.
- **A timestamp** marks an instant and must be rendered and edited in **local** time.

**Never infer this from the field's name.** `fieldName.includes('date')` matches `mandateNotes`,
`validateStatus`, and `candidateName` while missing `createdAt` — and it matches `updatedAt`, so
the two halves of the same audit pair behave differently. Un-annotated `DateTime` fields are
treated as timestamps, which is the truthful reading of the Prisma type.

## Code Generation Workflow

After making changes to the Prisma schema:

1. Update schema annotations in `/libs/api/prisma/src/lib/schemas/schema.prisma` (`@crudAuth` is
   forbidden)
2. Run `pnpm db-update` to regenerate:
   - Prisma client
   - GraphQL resolvers with updated guards
   - GraphQL model/input classes
   - generated admin SDK documents and custom barrels
   - the code-first `api-schema.graphql`
   - the compiled TypeScript SDK
3. Review generated code in:
   - `/libs/api/generated-crud/feature/` — Resolvers
   - `/libs/api/generated-crud/data-access/` — Data access services
   - `/libs/shared/sdk/src/__admin/` — regenerated admin CRUD documents
   - `/libs/shared/sdk/src/graphql/` — preserved application-owned documents
   - `/libs/shared/sdk/src/generated/` — compiled TypeScript SDK for frontend

`pnpm db-update` is the complete, ordered artifact contract. It runs Doctor and the Prisma/Nestled
generators, then bootstraps the API against a disposable local database long enough to rewrite
`api-schema.graphql`, then compiles the SDK, and only then runs Doctor again, so the SDK contract
is checked against the refreshed schema rather than the previous one. If this workspace already has healthy
`nx serve api` and/or `sdk:watch` processes, it reuses them and waits for their output instead of
starting competitors. Otherwise it uses one-shot processes on an ephemeral API port and stops only
the dependencies it started. Do not add a separate API boot or `pnpm sdk` after it.

`pnpm run nestled-doctor` enforces the static API -> SDK -> client contract. New Query or Mutation
root fields need an SDK document or a written exception, application SDK documents may not refer to
removed root fields, and frontend operations belong in `libs/shared/sdk/src/graphql` rather than
inline `gql` templates. Unused application SDK operations are warning-only because external or
dynamic consumers may exist. Baseline only debt that predates adoption; document intentional
external, internal, or deprecated contracts in `.nestled-updates/sdk-contract-exceptions.json`.
Follow `/docs/dev/api-contract-lifecycle.md` before removing an operation.

Reusable explicit Prisma selects belong in `*.select.ts` files and must pass
`pnpm verify:selects`. The verifier loads the full Prisma DMMF, recursively checks relation fields,
rejects empty nested selects, and reports constants whose model cannot be resolved. Name constants
and files after their Prisma model when possible; otherwise put `/** @prisma-model ModelName */`
immediately before the affected constant. Run the verifier after `fragment-to-select` and after any
manual select change. A schema-valid select still requires a separate authorization review.

After refreshing `api-schema.graphql`, also run `pnpm verify:select-coverage` and
`pnpm verify:fragments`. Select coverage fails when a reusable select omits a non-nullable Prisma
scalar exposed by its GraphQL return type; declare a deliberate security omission with
`/** @select-omits fieldName */`. Fragment coverage fails when an application SDK fragment requests
a field no named select for that model produces. Mark nested helper constants with
`@fragment-partial` when they need `@prisma-model` for schema validation but do not independently
back a GraphQL operation. Neither coverage tool authorizes widening a select.

## API Server Management

Agents may start, stop, and restart this workspace's local API and web development servers when
needed for implementation, code generation, or end-to-end verification. The standard local ports
are API `3000` and web `4200`.

Before starting a server, check whether its expected port is already in use. Reuse a process only
when it is clearly this workspace's development server; never terminate an unrelated process. Keep
track of processes started during the task and shut them down before handing work back to the user,
unless the user explicitly asks to leave them running.

## Auto-Generated Files and Safe Export Patterns

The following files are overwritten when running `pnpm db-update`:

- `/libs/api/custom/src/index.ts` — Main barrel export file
- `/libs/api/custom/src/lib/default/index.ts` — Default resolvers export

**Safe pattern**: Add exports to `/libs/api/custom/src/lib/plugins/index.ts` (this file is preserved through codegen). The auto-generated `index.ts` always includes `export * from './lib/plugins'`, so anything exported from plugins remains accessible.

## Auth & Security

**Authorization Guards:**

- `GqlAuthAdminGuard` — Super admin only (default for generated CRUD)
- `GqlAuthGuard` — Authenticated user
- Custom guards in `libs/api/utils/src/lib/guards/`

Every GraphQL operation and REST controller route must explicitly declare `@Public()`,
`@Authenticated()`, or `@AdminOnly()` at the method or class level. Protected operations also need
the guard that performs authentication; access-level decorators only declare intent. Add every
intentionally unguarded operation to `.nestled-updates/security/public-operations.json` with a
written reason. `pnpm run nestled-doctor` checks resolvers and `*.controller.ts` files for all three
requirements.

**GraphQL Schema:** Auto-generated at `api-schema.graphql` (do not edit manually). The SDK is
compiled from this schema plus generated admin documents in `libs/shared/sdk/src/__admin/` and
application-owned documents in `libs/shared/sdk/src/graphql/`. Application documents must not call
generated CRUD root fields.

## Billing & Integrations

**Stripe:** Configured via environment variables. See README.md "Billing & Stripe Setup" for webhook setup and product sync instructions. Stripe variables (`STRIPE_SECRET_KEY`, etc.) are optional — billing features are disabled if not set.

**Required environment variables:** `DATABASE_URL`, `JWT_SECRET`. See `.env.example` for all options.

**Secrets** (`libs/api/config/src/lib/secrets.ts`): `JWT_SECRET`, `API_COOKIE_SECRET` and
`TWO_FACTOR_ENCRYPTION_KEY` have no built-in production value. Under `NODE_ENV=development` or
`test` an empty `JWT_SECRET` gets a published development value, so a fresh clone runs. Anywhere
else (a production build always counts) startup stops on a missing `JWT_SECRET` or on a placeholder
value published with the template in any of the three; a value of the installation's own that is
shorter than 32 characters is a startup warning, never a failure. Never add a fallback such as
`?? 'secret'`; a new secret gets a rule in `secrets.ts`. `pnpm prisma:deploy` runs the same check
first (`scripts/secrets-preflight.ts`), so a refused configuration stops a deploy before its
migrations; that preflight always enforces, and is skipped only where `NODE_ENV` is `development`
or `test` and no hosting-platform variable (`RAILWAY_*`, `HOSTING_SIGNALS` in the script) is set.
In `.env.example`, `TWO_FACTOR_ENCRYPTION_KEY` stays a commented-out line: set but empty is not
the same as unset. To change the 2FA key (or `JWT_SECRET` where no 2FA key is set), set
`TWO_FACTOR_PREVIOUS_ENCRYPTION_KEY` to the old value alongside the new one, deploy, run
`pnpm auth:rotate-two-factor-key`, then remove it: the previous key only ever decrypts.

**`.dockerignore` is read by Railway's builds too** (Railpack), not only by `docker build`. Keep
it to secrets and local-only paths; `git ls-files -ci --exclude-from=.dockerignore` must print
nothing (`scripts/dockerignore.spec.mjs`).

## Production Migrations

Committed migrations reach production on their own. The `api` service's Railway pre-deploy
command is `pnpm prisma:deploy` (the secrets preflight, `pnpm secrets:preflight`, then
`prisma migrate deploy`), which runs between build and start —
in the built image, with the service's runtime variables, before the new container serves
traffic. A failing migration aborts the deploy and the previous version keeps running. The `api`
service also carries a Railway health check on `/api/uptime` (300s) so a container that fails to
boot never takes traffic. Neither `build:api` nor `start:api` touches the database, and the
`web` service has no database URL and no pre-deploy. The `web` service's health check is
`/healthz`: it answers 200 `ok` from the web server alone (no API call, no session work, no
layout loader), so a web deploy does not wait on, or fail with, the API.

These are service settings in Railway, not files in the repo. Railway reads nothing from the
repository for them: do not add a `railway.json` (config-as-code is deprecated, is not read for
services that never used it, and stops being read for everyone on 2026-12-01), and there is no
Infrastructure-as-Code file to apply. Set them in the Railway dashboard and check them there.

**Railway deploy checklist:**

1. Deploy from the published Railway template
   [Nestled.js Setup Template](https://railway.com/deploy/nestledjs-setup-template) (template
   code `nestledjs-setup-template`). It creates `api`, `web`, `Postgres` and `Redis`; point `api`
   and `web` at your own repository and deploy branch.
2. `api` service:
   - build command `npm run build:api`, start command `npm run start:api`;
   - pre-deploy command `pnpm prisma:deploy`;
   - health check path `/api/uptime`, health check timeout `300` seconds.
3. `web` service:
   - build command `npm run build:web`, start command `npm run start:web`;
   - public domain on port `3000` (`PORT=3000`);
   - health check path `/healthz` (beside the api's `/api/uptime`);
   - no pre-deploy command and no database URL.
4. `api` variables: `DATABASE_URL` and `REDIS_URL` / `REDIS_PASSWORD` (referenced from the
   `Postgres` and `Redis` services), `JWT_SECRET`, `API_COOKIE_SECRET` and
   `TWO_FACTOR_ENCRYPTION_KEY` (each its own `openssl rand -hex 32`; set the last one before any
   user enrolls in 2FA), `NODE_ENV`, `HOST`, `ALLOWED_ORIGINS`,
   `API_COOKIE_DOMAIN`, `APP_URL`, `SITE_URL`, `APP_NAME`, `APP_EMAIL`, `APP_SUPPORT_EMAIL`,
   `APP_ADMIN_EMAILS`, `EMAIL_PROVIDER`, `VITE_COOKIE_NAME`, `PGBOUNCER_ENABLED`, and the
   query-observability flags `COUNT_PRISMA_QUERIES`, `LOG_PRISMA_QUERIES`,
   `LOG_QUERY_COMPLEXITY`, `LOG_QUERY_COMPLEXITY_THRESHOLD`, `QUERY_COMPLEXITY_LIMIT`,
   `QUERY_COMPLEXITY_VERBOSE_ERRORS`. `.env.example` describes each one and the optional
   integrations (Stripe, OAuth, storage, email provider keys).
5. `web` variables: `PORT`, `VITE_API_URL`, `VITE_COOKIE_NAME` (the same value as on `api`).
   `VITE_*` values are compiled in at build time, so changing one needs a rebuild, not a restart.

**Database and Redis versions.** The Railway template runs **Postgres 18** and **Redis 8.2**.
There is no connection pooler (PgBouncer is gone): `DATABASE_URL` is the database's direct
private-network URL, `DIRECT_URL` stays unset, and `PGBOUNCER_ENABLED` is unset or `false`. The
local and CI Postgres pins follow production: `.dev/docker-compose.yml` (both `postgres` and
`postgres-test`) and the Postgres images in `.github/workflows/ci.yml` are `postgres:18`. Change them together, and only when production
changes. An app whose production database runs another major pins that major instead: read it
from production with `SHOW server_version`, never infer it. Redis is pinned the same way, to
production's major.minor: `redis:8.2-alpine` in `.dev/docker-compose.yml`, the CI services and the
CI pre-pull. An app whose production Redis runs another version pins that one (read it from
production with `INFO server`). `nestled-doctor` fails an unpinned image or a local/CI mismatch,
and, once `production` is recorded in `.nestled-updates/doctor.config.json`, a pin that differs
from it. Moving the local Postgres to another major needs a dump and restore, or a fresh data
folder: the 18 image refuses to start on a data folder another major wrote.

Schema changes are migrations, not pushes: edit the schema, run `pnpm prisma:migrate` against
the local database to create and apply a migration, commit the new folder under
`libs/api/prisma/src/lib/migrations/`, and let the deploy apply it. `pnpm prisma:db-push` is
for throwaway prototyping only; a pushed change never reaches production and leaves the next
migration to fail.

A database that was built with `db push` before migrations existed must be baselined once
before this can run against it: generate the initial migration from the schema
(`prisma migrate diff --from-empty --to-schema libs/api/prisma/src/lib/schemas --script`),
commit it, and mark it applied on that database with `prisma migrate resolve --applied <name>`.
Confirm first that the live database matches the schema
(`prisma migrate diff --from-config-datasource --to-schema ... --exit-code` returns 0).

## Security & Configuration Tips

Do not commit secrets. Start from `.env.example` and keep local values in `.env`. Be careful with database and cleanup commands; prefer documented Prisma scripts such as `pnpm prisma:generate`, `pnpm prisma:migrate`, and `pnpm prisma:seed`.

## SonarQube Quality Expectations

This repository is kept clean under SonarQube. When editing code, proactively avoid common Sonar findings instead of relying on a later cleanup pass. [docs/quality/sonar-rules.md](docs/quality/sonar-rules.md) lists every active rule of the TypeScript quality profile that applies here, grouped (React and accessibility, tests, bugs, vulnerabilities, code smells) and linked to each rule's examples; read the section for what you are changing. It is generated from the committed `docs/quality/sonar-rules.json` by `pnpm sonar:rules-digest` (`--refresh` re-fetches the list from SonarCloud). The findings that come up most often here:

- Keep functions small and focused. If a function starts accumulating nested branches, loops, or mixed responsibilities, extract named helpers before cognitive complexity becomes high.
- Avoid deeply nested control flow. Prefer early returns, guard helpers, and small validation functions.
- Do not use regexes that can backtrack heavily on malformed input. Prefer simple anchored patterns, `RegExp.exec()` loops for repeated matches, or explicit parsers/scanners for non-trivial parsing.
- Do not rely on default object stringification. Before converting unknown values to strings, explicitly handle objects with `JSON.stringify`, domain labels, or selected fields.
- Avoid dead fallback branches such as `typeof value === 'object' ? ... : String(value)` after an object branch already returned; Sonar may still flag these as unclear.
- Keep generated, doctor, script, and test-support code clean too. Do not exclude files from Sonar just because they are internal unless there is a deliberate project decision.
- A new library or app goes in the `include` of one of Sonar's two TypeScript programs, `sonar/tsconfig.api.json` (Jest, CommonJS) or `sonar/tsconfig.web.json` (Vitest, Vite), as well as in `sonar.sources`. Otherwise its files are analysed without type information. `scripts/sonar-tsconfig-coverage.spec.mjs` fails when a `sonar.sources` folder is in neither. Never add a project's own tsconfig to `sonar.typescript.tsconfigPaths`: one program per project is what exhausted the analyser's heap.

Before finishing non-trivial changes, run the relevant local checks:

```bash
pnpm run nestled-doctor
pnpm format:check
pnpm nx test <affected-project>
pnpm nx build <affected-project>
```

## Agent-Specific Instructions

Pipeline agent configuration is kept outside this repository. Use nested `AGENTS.md` files only for contributor and coding guidance that applies to files under that directory.

<!-- nx configuration start-->
<!-- Leave the start & end comments to automatically receive updates. -->

## General Guidelines for working with Nx

- For navigating/exploring the workspace, invoke the `nx-workspace` skill first - it has patterns for querying projects, targets, and dependencies
- When running tasks (for example build, lint, test, e2e, etc.), always prefer running the task through `nx` (i.e. `nx run`, `nx run-many`, `nx affected`) instead of using the underlying tooling directly
- Prefix nx commands with the workspace's package manager (e.g., `pnpm nx build`, `npm exec nx test`) - avoids using globally installed CLI
- You have access to the Nx MCP server and its tools, use them to help the user
- For Nx plugin best practices, check `node_modules/@nx/<plugin>/PLUGIN.md`. Not all plugins have this file - proceed without it if unavailable.
- NEVER guess CLI flags - always check nx_docs or `--help` first when unsure

## Scaffolding & Generators

- For scaffolding tasks (creating apps, libs, project structure, setup), ALWAYS invoke the `nx-generate` skill FIRST before exploring or calling MCP tools

## When to use nx_docs

- USE for: advanced config options, unfamiliar flags, migration guides, plugin configuration, edge cases
- DON'T USE for: basic generator syntax (`nx g @nx/react:app`), standard commands, things you already know
- The `nx-generate` skill handles generator discovery internally - don't call nx_docs just to look up generator syntax

<!-- nx configuration end-->
