# File Storage

Uploads (avatars and any file sent through the storage plugin) go to the provider named by
`STORAGE_PROVIDER` on the API service. The providers live in
`libs/api/integrations/src/lib/storage/providers/`. The API refuses to start when the chosen
provider's required variables are missing.

| `STORAGE_PROVIDER` | Required                                                                               | Optional                                                                                              |
| ------------------ | -------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `local` (default)  | none                                                                                   | `LOCAL_STORAGE_PATH` (default `./uploads`)                                                            |
| `s3`               | `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_S3_BUCKET`                          | `AWS_S3_REGION` (default `us-east-1`), `AWS_S3_ENDPOINT`, `AWS_S3_FORCE_PATH_STYLE`, `AWS_S3_CDN_URL` |
| `gcs`              | `GCS_PROJECT_ID`, `GCS_BUCKET`, and `GCS_KEY_FILE` or `GOOGLE_APPLICATION_CREDENTIALS` | `GCS_CDN_URL`                                                                                         |
| `cloudinary`       | `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET`                 | none                                                                                                  |
| `imagekit`         | `IMAGEKIT_PUBLIC_KEY`, `IMAGEKIT_PRIVATE_KEY`, `IMAGEKIT_URL_ENDPOINT`                 | none                                                                                                  |

`.env.example` sets `STORAGE_PROVIDER=local` and lists the other variables, commented out.

## What an upload may be, and where it lands

These rules hold for every provider. They are enforced in `StorageService`
(`libs/api/custom/src/lib/plugins/storage/storage.service.ts`), before a provider is called.

**Type.** A file's type is decided from its content (its leading bytes), never from the file name
or the MIME type the client declares. The stored extension and MIME type come from the detected
type. A file whose content is not on the allowlist is refused with a 400.

- Avatars and organization logos: PNG, JPEG, GIF, WebP or AVIF, always.
- The `uploadFile` mutation: the types in `STORAGE_ALLOWED_UPLOAD_TYPES`, a comma-separated list
  of `png`, `jpeg`, `gif`, `webp`, `avif`, `pdf`, `zip`, `docx`, `xlsx`, `pptx`, `mp3`, `wav`,
  `mp4`, `txt`, `csv`, `json`. Unset means images only (`png,jpeg,gif,webp,avif`). The API
  refuses to start on a name that is not in that list.
- SVG, HTML and XML are not types the plugin knows, so they cannot be allowed. To accept another
  type, add its signature to `libs/api/integrations/src/lib/storage/file-types.ts`.
- Server-side code that calls `StorageService.uploadFile` directly can pass its own
  `allowedTypes` for that call.

**Location.** The client never chooses where a file lands.

- `uploadFile(file, folder)` stores under `user_files/<the caller's user id>`. The optional
  `folder` argument only names a sub-folder below that: up to four segments of letters, digits,
  underscores and hyphens, separated by `/`. Anything else (`..`, a leading slash, a backslash, a
  dot, a space) is refused with a 400.
- Server-side callers of `StorageService.uploadFile` pass a folder built from server-side values.
  It is held to the same character rules (up to eight segments, 200 characters).
- The stored file name is rebuilt: the original name's stem reduced to letters, digits,
  underscores and hyphens, a random suffix, and the detected type's extension. The original name
  is kept only as the `originalName` label.
- The `local` provider also resolves every path it writes, reads, deletes or links and refuses
  one that is outside `LOCAL_STORAGE_PATH`.

Files stored before these rules existed are not touched and stay readable: reading, linking and
deleting check only that the file is inside the storage root, not the upload rules.

## `local` is for development only

`local` writes files to the API container's own disk and serves them from `/uploads`. On Railway
(and any host that rebuilds the container on deploy) that disk is thrown away on every redeploy and
restart, so every uploaded file is lost, while the database still points at it. The API logs a
warning at startup when `local` is active. Pick one of the other providers for any deployed
environment.

Files under `/uploads` are served with `X-Content-Type-Options: nosniff` and their own
`Content-Security-Policy` (`default-src 'none'; sandbox`). PNG, JPEG, GIF, WebP and AVIF files are
served inline, so an `<img>` shows them; every other file is a download
(`Content-Disposition: attachment`). The route has no access check: anyone with a file's URL can
fetch it, including a file that was not uploaded as public.

## S3 and S3-compatible storage

`s3` works with AWS S3 and with S3-compatible services (MinIO, Cloudflare R2, DigitalOcean Spaces,
Railway Storage Buckets). For anything other than AWS, set `AWS_S3_ENDPOINT` to the service's S3
endpoint. Set `AWS_S3_FORCE_PATH_STYLE=true` only for a service that needs path-style URLs
(`https://host/bucket/key`), such as MinIO; leave it `false` for virtual-hosted ones
(`https://bucket.host/key`). `AWS_S3_CDN_URL`, when set, is used as the base of returned file URLs.

### Railway Storage Buckets

A Railway bucket is S3-compatible. Create one in the project, then set these on the API service,
using references to the bucket's own variables (shown on its Credentials tab) so a credential
reset reaches the API on its next deploy. `<bucket>` is the bucket's name in the project:

```bash
STORAGE_PROVIDER=s3
AWS_S3_ENDPOINT=${{<bucket>.ENDPOINT}}
AWS_S3_BUCKET=${{<bucket>.BUCKET}}
AWS_ACCESS_KEY_ID=${{<bucket>.ACCESS_KEY_ID}}
AWS_SECRET_ACCESS_KEY=${{<bucket>.SECRET_ACCESS_KEY}}
AWS_S3_REGION=${{<bucket>.REGION}}
AWS_S3_FORCE_PATH_STYLE=false
```

Railway buckets use virtual-hosted URLs, so path style stays off. A bucket created before Railway
switched to virtual-hosted URLs may need path style; its Credentials tab says which.

**Railway buckets are private-only.** There is no public read access: an object uploaded with
`isPublic: true` (avatars are; the provider sends a `public-read` ACL) still cannot be fetched by a
browser, and the URL the API stores for it (`<endpoint>/<bucket>/<key>`) answers with an access
error. Test an upload against the bucket before relying on it. The template currently assumes
uploads it marks public have a public URL that the web app can put straight in an `<img>`. Before
using a private bucket for files the browser displays, change how they are served, either:

- **Presigned URLs:** `StorageService.getSignedUrl` (the `getSignedUrl(uploadId, expiresIn)`
  GraphQL query) returns a time-limited URL for a file the user may read (`expiresIn` in seconds, clamped to 60 seconds through 24 hours, default 1 hour). The web app requests
  one when it renders the file, instead of using the stored `url`, and requests a new one when it
  expires. For `s3` this needs the provider to sign a download (`GetObjectCommand`); before
  upgrade note `2026-12-08-s3-signed-url-download` it signed an upload, and the URL refused a GET.
- **An API route:** an authenticated API endpoint that checks access, reads the object from the
  bucket and streams it, or redirects to a fresh presigned URL. The browser then only ever sees an
  API URL.

Until that is done, use a provider with public read for public files (AWS S3 or R2 with a public
bucket or CDN, Cloudinary, ImageKit, GCS).
