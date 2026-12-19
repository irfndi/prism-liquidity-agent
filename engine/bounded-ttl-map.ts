/**
 * Bounded TTL + LRU map for expensive-but-reconstructable values.
 *
 * DLMM clients (~0.6 MB each) and immutable pool metadata are the primary
 * users: the engine scans many pools but must not retain every instance for a
 * TTL, so entries beyond `maxEntries` are DELETED (oldest-touched first), and
 * an entry older than `ttlMs` is deleted on read. `get` refreshes recency;
 * `peek` does not.
 */
export interface BoundedTtlMapOptions {
  readonly maxEntries: number;
  readonly ttlMs: number;
  /** Injectable clock for deterministic tests. */
  readonly now?: () => number;
}

interface BoundedTtlEntry<V> {
  readonly value: V;
  readonly fetchedAt: number;
}

export class BoundedTtlMap<K, V> {
  private readonly entries = new Map<K, BoundedTtlEntry<V>>();
  private readonly maxEntries: number;
  private readonly ttlMs: number;
  private readonly now: () => number;

  constructor(options: BoundedTtlMapOptions) {
    if (!Number.isFinite(options.maxEntries) || options.maxEntries < 0) {
      throw new Error(`maxEntries must be a non-negative finite number, got ${options.maxEntries}`);
    }
    if (!Number.isFinite(options.ttlMs) || options.ttlMs < 0) {
      throw new Error(`ttlMs must be a non-negative finite number, got ${options.ttlMs}`);
    }
    this.maxEntries = Math.floor(options.maxEntries);
    this.ttlMs = options.ttlMs;
    this.now = options.now ?? Date.now;
  }

  get size(): number {
    return this.entries.size;
  }

  /** Fresh value + LRU touch, or null after deleting an expired entry. */
  get(key: K): V | null {
    const entry = this.entries.get(key);
    if (entry === undefined) return null;
    if (this.now() - entry.fetchedAt > this.ttlMs) {
      this.entries.delete(key);
      return null;
    }
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry.value;
  }

  /** True when a fresh entry exists; does not touch recency. */
  hasFresh(key: K): boolean {
    const entry = this.entries.get(key);
    if (entry === undefined) return false;
    if (this.now() - entry.fetchedAt > this.ttlMs) {
      this.entries.delete(key);
      return false;
    }
    return true;
  }

  /** Insert/replace and touch; evicts the oldest entries beyond the bound. */
  set(key: K, value: V): void {
    if (this.maxEntries === 0) return;
    this.entries.delete(key);
    this.entries.set(key, { value, fetchedAt: this.now() });
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next();
      if (oldest.done === true) break;
      this.entries.delete(oldest.value);
    }
  }

  delete(key: K): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }
}
