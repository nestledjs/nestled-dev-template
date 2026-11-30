import { createHash } from 'node:crypto'

/**
 * Where the authorization server keeps a short-lived, single-use record: an authorization code
 * waiting for /token, or an /authorize request waiting for the consent page.
 *
 * Every API instance must see the same records (the consent page, the decision and the token
 * exchange can each reach a different instance), so a multi-instance app backs this with a
 * database table. {@link InMemoryMcpOAuthRecordStore} is enough for one instance and for tests.
 *
 * `key` is always a SHA-256 hex digest of the secret that names the record ({@link mcpOAuthKey}):
 * the store never sees the code or the request id itself, so a leaked table hands out nothing.
 */
export interface McpOAuthRecordStore<T extends { expiresAt: Date }> {
  /** Store `record` under `key`. Keys are random; a collision may throw. */
  create(key: string, record: T): Promise<void>
  /** The record under `key` without using it up, or null when there is none or it has expired. */
  find(key: string, now: Date): Promise<T | null>
  /**
   * Remove the record under `key` and return it when it has not expired. Must be atomic: of any
   * number of concurrent calls for one key (on any instance), at most one gets the record. An
   * expired record is removed too, and null returned.
   */
  take(key: string, now: Date): Promise<T | null>
  /**
   * Delete records that expired at or before `expiredBefore`, then the oldest beyond the newest
   * `keepNewest`. Returns how many were deleted.
   */
  prune(criteria: { expiredBefore: Date; keepNewest: number }): Promise<number>
}

/** The store key for a secret (an authorization code or a pending request id): its SHA-256, hex. */
export function mcpOAuthKey(secret: string): string {
  return createHash('sha256').update(secret).digest('hex')
}

/**
 * A process-local {@link McpOAuthRecordStore}. Correct only while one API instance serves every
 * OAuth request (a single instance, or tests); records are lost on restart.
 */
export class InMemoryMcpOAuthRecordStore<
  T extends { expiresAt: Date },
> implements McpOAuthRecordStore<T> {
  // A Map iterates in insertion order, which is creation order: the oldest come first.
  private readonly records = new Map<string, T>()

  async create(key: string, record: T): Promise<void> {
    if (this.records.has(key)) throw new Error('Duplicate MCP OAuth record key')
    this.records.set(key, { ...record })
  }

  async find(key: string, now: Date): Promise<T | null> {
    const record = this.records.get(key)
    if (!record) return null
    if (record.expiresAt.getTime() <= now.getTime()) {
      this.records.delete(key)
      return null
    }
    return { ...record }
  }

  async take(key: string, now: Date): Promise<T | null> {
    const record = this.records.get(key)
    if (!record) return null
    this.records.delete(key)
    return record.expiresAt.getTime() > now.getTime() ? record : null
  }

  async prune(criteria: { expiredBefore: Date; keepNewest: number }): Promise<number> {
    let deleted = 0
    for (const [key, record] of this.records) {
      if (record.expiresAt.getTime() <= criteria.expiredBefore.getTime()) {
        this.records.delete(key)
        deleted++
      }
    }
    for (const key of this.records.keys()) {
      if (this.records.size <= criteria.keepNewest) break
      this.records.delete(key)
      deleted++
    }
    return deleted
  }

  /** How many records are held (expired ones included until a prune or lookup removes them). */
  get size(): number {
    return this.records.size
  }
}
