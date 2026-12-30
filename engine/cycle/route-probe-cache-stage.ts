/**
 * Route-probe result cache stages over an explicit narrow interface (#889).
 * Behaviour matches the former startup-and-hydration closures.
 */
import { setBoundedMap } from "../bounded-collections.js";

interface RouteProbeCacheEntry {
  readonly available: boolean;
  readonly expiresAt: number;
}

export interface RouteProbeCacheState {
  readonly routeProbeResults: Map<string, RouteProbeCacheEntry>;
  readonly routeProbeCacheTtlMs: number;
  readonly routeProbeNegativeTtlMs: number;
}

export function readRouteProbeCache(state: RouteProbeCacheState, key: string): boolean | null {
  const entry = state.routeProbeResults.get(key);
  if (entry === undefined) return null;
  if (entry.expiresAt > Date.now()) return entry.available;
  state.routeProbeResults.delete(key);
  return null;
}

export function pruneRouteProbeCache(state: RouteProbeCacheState): void {
  // Discovery keeps finding new mints; without a sweep, expired entries for
  // old mints would accumulate for the process lifetime.
  const now = Date.now();
  for (const [key, entry] of state.routeProbeResults) {
    if (entry.expiresAt <= now) state.routeProbeResults.delete(key);
  }
}

export function writeRouteProbeCache(
  state: RouteProbeCacheState,
  key: string,
  available: boolean,
): void {
  // Positive routes cache for the full scan TTL; negative results cache for
  // the shorter bounded negative TTL. Callers only write definitive verdicts
  // here — transient quote failures skip the cache so healthy mints recover
  // on the very next cycle.
  const ttlMs = available ? state.routeProbeCacheTtlMs : state.routeProbeNegativeTtlMs;
  setBoundedMap(state.routeProbeResults, key, { available, expiresAt: Date.now() + ttlMs }, 5000);
}
