-- The local /uploads route looks a public file up by its path as it reads it back from a request:
-- `a//b` and `./a/b` arrive as `a/b`. Older rows can hold such a spelling, so they are rewritten
-- to it once. The file on disk is the same, and `url` is left alone: its address still works.
UPDATE "StoredFile"
SET "providerFileId" = ltrim(
  regexp_replace(regexp_replace("providerFileId", '/{2,}', '/', 'g'), '(^|/)(\./)+', '\1', 'g'),
  '/'
)
WHERE "provider" = 'LOCAL'
  AND ("providerFileId" ~ '//' OR "providerFileId" ~ '(^|/)\./' OR "providerFileId" LIKE '/%');
