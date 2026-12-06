/**
 * True for a request cancelled on purpose. Apollo Client 4 rejects the promise from `refetch`,
 * `fetchMore` and `reobserve` with a DOMException named `AbortError` ("The operation was
 * aborted.") when the operation is superseded by a newer one or torn down because its component
 * unmounted. Some runtimes use a plain Error with that name instead of a DOMException.
 */
export function isAbortError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'AbortError'
  )
}
