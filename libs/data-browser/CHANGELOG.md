# Changelog

All notable changes to `@nestledjs/data-browser`, from 1.0.30 on.

## 1.0.30

### Changed

- The `@nestledjs/forms` and `@nestledjs/forms-core` peer ranges are now `^0.9.0 || ^0.10.0`, so a
  project can move to forms 0.10 (which accepts zod 4) without a peer conflict. No source change:
  the package uses no zod API and nothing removed in forms 0.10 (`FormThemeSchema` as a zod
  object, `@hookform/resolvers`).
