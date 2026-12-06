# Changelog

All notable changes to `@nestledjs/data-browser`, from 1.0.30 on.

## 1.0.32

### Fixed

- A relation picker searched `name` and `title` whatever the related model was, so on a model
  without `title` (an Organization, say) every search failed with Prisma's "Unknown argument
  `title`". It now searches only fields the related model has as single String scalars: the
  configured or display fields that qualify, else the model's own string fields, else a String id,
  else none (the API then ignores the term). The list page's relation filter no longer picks a
  Boolean to search either.
- Saving an edit logged about a dozen uncaught "The operation was aborted." errors. The page rebuilt
  its form fields on every render, so each relation picker saw new options, ran its search again
  and cancelled the one before it; Apollo Client 4 rejects a cancelled search's promise, and the
  forms search select does not catch it. Picker options now keep their identity while their
  contents are unchanged, `AdminDataProvider` wraps the app's search adapter so a deliberate abort
  is dropped (any other failure still rejects), and the reload after a save ignores an abort. The
  edit page also keeps the form on screen while it reloads the saved record, and a reload that
  fails (rejecting, or resolving with an error under `errorPolicy: 'all'`) is reported in the
  banner with the last loaded record kept on screen, instead of replacing the form with an error
  page.
- An edit page kept the last record's status banner after navigating to another record, since the
  router reuses the page. The page now starts fresh per record, and a new save clears a failed
  delete's banner as well as the last save's.
- Creating a record of a model with a required, default-less field marked `/// @crudReadOnly` (an
  invite's `token`, say) always failed with a raw Prisma error, since the generated create input
  leaves that field out. The create page now says the model can't be created here and names the
  fields. A create refused for a missing argument the form never had (a `/// @graphqlOmit` field)
  says so too, with Prisma's message kept.

### Changed

- `package.json` `repository.url` points at nestled-dev-template.

## 1.0.31

### Fixed

- The edit page read a `/// @dateOnly` DateTime as a local date-time. West of UTC it showed the day
  before the stored day, and saving the record, even unchanged, stored that earlier day. The edit
  page now treats an annotated field as a calendar day, as the create page and the list already
  did. Un-annotated DateTime fields are unchanged.

## 1.0.30

### Changed

- The `@nestledjs/forms` and `@nestledjs/forms-core` peer ranges are now `^0.9.0 || ^0.10.0`, so a
  project can move to forms 0.10 (which accepts zod 4) without a peer conflict. No source change:
  the package uses no zod API and nothing removed in forms 0.10 (`FormThemeSchema` as a zod
  object, `@hookform/resolvers`).
