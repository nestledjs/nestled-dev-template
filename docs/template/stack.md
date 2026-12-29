# The Nestled stack

Every app built from this template runs the same versions of the same libraries. Nx keeps its own
plugins in line through `nx migrate`; the Nestled stack does the same for everything else, and the
upgrade feed carries it, so one `npx @nestledjs/upgrades apply` brings a project's whole dependency
stack into line, not only the packages an upgrade note names.

## The stack file

[`.nestled-updates/stack.yaml`](../../.nestled-updates/stack.yaml) lists one exact version per
package:

```yaml
schemaVersion: 1
packages:
  react: 19.3.0
  react-dom: 19.3.0
  nx: 24.1.1
```

- **Exact versions.** Aligning means the same installed version, so the file has no `^` or `~`
  ranges. Later template releases raise the versions, the same way Nx raises its own pins.
- **Every direct dependency of the template** is listed, and the template's own package.json files
  pin each one to exactly the listed version.
- **Packages the template does not install** but several Nestled apps do are listed too (the last
  group in the file). They exist so apps that use them stay on one version.
- **The Nestled libraries published from the template** (`@nestledjs/data-browser`,
  `@nestledjs/shared-components`, `@nestledjs/access-control`, `@nestledjs/mcp`) are listed at their
  published versions.
- **Left out:** Expo-managed packages (`expo`, `expo-*`, `react-native`, `react-native-*`,
  `@expo/*`, `babel-preset-expo`), which `npx expo install` keeps matched to the Expo SDK, and
  `workspace:` dependencies.

## Align-if-present

A stack package is aligned in every package.json that already declares it, and ignored where it is
absent. Nothing is ever added to a project that does not use it. A project with no maps, for
example, never gets `maplibre-gl`; a project that has it gets the stack's version.

`npx @nestledjs/upgrades apply` (0.5.0 or later) runs the stack sync after it applies pending notes,
using the stack of the newest release it applied (or, when the project is already up to date, the
newest release on its channel). For the root package.json and each one in `apps/*`, `libs/*` and
`packages/*`, it sets every `dependencies`, `devDependencies` and `peerDependencies` entry the stack
lists to the stack version. It leaves `workspace:`, `link:` and `file:` specifiers alone. From 0.6.0
it also sets a root override (`pnpm.overrides`, `overrides`, `resolutions`, or `overrides:` in
`pnpm-workspace.yaml`) of a stack package to the stack version when the override holds an exact
version; it never adds one, and leaves selector keys, ranges, aliases and packages with a
`stackExceptions` entry alone. It then writes the release's stack to `.nestled/stack.yaml`. When
anything changed it runs `pnpm install` and the project's verification,
and records what it changed under `stack:` in `.nestled/upgrade-log.yaml`. It stays on the current
branch and never overwrites an outcome you recorded.

`npx @nestledjs/upgrades status` shows the drift: each stack package whose declared specifier or
installed version differs from the stack, and the exceptions in force.

## Exceptions

A project that has to keep another version records an exception in its
`.nestled/upgrade-log.yaml`:

```yaml
stackExceptions:
  react:
    version: 19.1.0 # what this project keeps
    paths: [apps/mobile] # optional; omit it to cover the whole project
    reason: Expo SDK 54 pins React 19.1 until the Expo 58 upgrade.
```

- `reason` is required. Say what holds the package back and what would end the exception.
- `paths` is optional. With it, the exception covers only the package.json files under those
  folders, and the rest of the project still aligns. Without it, it covers the whole project.
- `version` is the version the project keeps. The stack sync leaves covered entries alone, and
  `pnpm template:check-stack` holds them to this version instead of the stack's.

Remove the exception once the reason no longer holds; the next `apply` aligns the package.

## Stripe: the SDK and the API version move together

Most stack packages can be raised on their own. `stripe` cannot: each Stripe Node SDK release pins a
default Stripe API version, and its TypeScript types describe that version only. An app that
installs one SDK and pins another `apiVersion` gets objects whose shape the types do not match. An
app that pins none sends the SDK's default, which changes silently, breaking changes included,
whenever the SDK is raised.

So the template pins both, and they always agree:

- `stripe` is listed in the stack at an exact version, like any other package.
- `libs/api/integrations/src/lib/stripe/stripe.service.ts` exports `STRIPE_API_VERSION`, passed as
  `apiVersion` to the client. It is the default API version of the installed SDK
  (`Stripe.API_VERSION`). The SDK types `apiVersion` as that exact string, so a mismatch fails the
  typecheck, and `stripe.service.spec.ts` checks it at runtime too.

Webhooks are separate. A webhook payload has the shape of the **webhook endpoint's** API version,
set on the endpoint in the Stripe dashboard, not of the SDK's `apiVersion`. Webhook handlers read
fields that moved between API versions from both the old and the new location (see
`libs/api/custom/src/lib/plugins/billing/webhook.service.ts`), so the endpoint version can be raised
after the code, at any time, without dropping events.

To raise them later (template maintainers):

1. Pick the SDK version and read its default: `npm view stripe@<version>` and the
   `apiVersion.js` in the package, or the "pinned API version" line in the SDK's CHANGELOG.
2. Read Stripe's API changelog (docs.stripe.com/changelog) for every version between the current
   pin and the new one, and the SDK's CHANGELOG for its own breaking changes. Stripe ships breaking
   API changes only in the first version of each named release (basil, clover, dahlia, ...).
3. Set `stripe` in package.json and `.nestled-updates/stack.yaml`, set `STRIPE_API_VERSION`, run
   `pnpm install`, then the typecheck, the billing tests and `pnpm template:check-stack`.
4. Write an upgrade note listing the breaking changes and what apps must check in their own billing
   code, and tell app agents to report, not change, their dashboard webhook endpoint version.

## The check

`pnpm template:check-stack` (scripts/check-stack.ts) runs in CI next to the upgrade-note validator.

In the template it fails when a stack version is not exact, when any package.json declares a stack
package with another specifier, when a direct dependency is missing from the stack, when a bare-name
`pnpm.overrides` entry holds another version than the stack, or when a library this repository
publishes has another version than its stack entry. A published library's `dependencies` and
`peerDependencies` keep ranges, since they state what the library supports for its consumers.

It reads the stack from `.nestled-updates/stack.yaml` when that file exists, and otherwise from
`.nestled/stack.yaml`, the copy of the release's stack (same format) that `npx @nestledjs/upgrades
apply` writes into a project cloned from the template.

In a project cloned from the template (one with `.nestled/upgrade-log.yaml`, or one whose stack
comes from `.nestled/stack.yaml`) it checks only that the packages the project declares match the
stack file or the project's exceptions; packages of the project's own are allowed. Without either
stack file it has nothing to check and passes with a one-line notice until `apply` writes
`.nestled/stack.yaml`. In the template a missing stack file fails the check.

## Changing the stack (template maintainers)

To add a dependency to the template, or raise one, put the exact version in both the package.json
and `.nestled-updates/stack.yaml`, run `pnpm install`, and run `pnpm template:check-stack`. When a
published library's version changes, raise its stack entry with it.
