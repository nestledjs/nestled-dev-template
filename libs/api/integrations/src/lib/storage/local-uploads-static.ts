import * as path from 'node:path'
import { STORAGE_INLINE_IMAGE_EXTENSIONS } from './file-types'

/**
 * Response headers for a file served from local storage.
 *
 * Uploaded bytes are served from the API's own origin, so nothing in them may ever run there:
 * - `X-Content-Type-Options: nosniff` keeps the browser to the declared type.
 * - The route's own Content-Security-Policy replaces the API-wide one. `sandbox` gives the
 *   response a unique origin with scripts off, and `default-src 'none'` stops it loading anything.
 * - Everything except a known raster image is a download (`Content-Disposition: attachment`), so
 *   an HTML or SVG file that is already on disk is saved, never rendered.
 */
export const LOCAL_UPLOADS_CONTENT_SECURITY_POLICY = "default-src 'none'; sandbox"

interface HeaderSink {
  setHeader(name: string, value: string): unknown
}

export function setLocalUploadHeaders(res: HeaderSink, filePath: string): void {
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Content-Security-Policy', LOCAL_UPLOADS_CONTENT_SECURITY_POLICY)

  const extension = path.extname(filePath).slice(1).toLowerCase()
  if (!STORAGE_INLINE_IMAGE_EXTENSIONS.has(extension)) {
    res.setHeader('Content-Disposition', 'attachment')
  }
}

/**
 * Options for the `express.static` (serve-static) route that serves local uploads. No directory
 * index and no directory redirect: the route serves stored files and nothing else.
 */
export function localUploadsStaticOptions() {
  return {
    index: false as const,
    redirect: false,
    dotfiles: 'ignore' as const,
    setHeaders: setLocalUploadHeaders,
  }
}
