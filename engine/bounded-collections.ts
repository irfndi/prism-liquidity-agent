/**
 * Small insertion-ordered bounds for process-lifetime Maps/Sets.
 *
 * Long-running daemons touch rotating pool universes and token mints; without
 * a cap those caches/sets grow monotonically and eventually push RSS past a
 * small host's MemoryHigh. Eviction is oldest-first (Map/Set insertion order),
 * matching the existing adapter cache precedent.
 */
export function trimOldestMapEntries<Key, Value>(map: Map<Key, Value>, maxEntries: number): void {
  while (map.size > maxEntries) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

export function trimOldestSetEntries<Value>(set: Set<Value>, maxEntries: number): void {
  while (set.size > maxEntries) {
    const oldest = set.values().next().value;
    if (oldest === undefined) return;
    set.delete(oldest);
  }
}

/** Set + refresh insertion order (LRU-ish) + enforce the cap. */
export function setBoundedMap<Key, Value>(
  map: Map<Key, Value>,
  key: Key,
  value: Value,
  maxEntries: number,
): void {
  map.delete(key);
  map.set(key, value);
  trimOldestMapEntries(map, maxEntries);
}

/** Add + refresh insertion order (LRU-ish) + enforce the cap. */
export function addBoundedSet<Value>(set: Set<Value>, value: Value, maxEntries: number): void {
  set.delete(value);
  set.add(value);
  trimOldestSetEntries(set, maxEntries);
}
