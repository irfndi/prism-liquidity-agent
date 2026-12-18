import { datapiStatsFromDiscovered } from "./meteora-datapi-service.js";
import type { DiscoveredPool, MeteoraPoolStats } from "./services.js";

/**
 * Age-bounded per-pool stats cache built from discovery LIST rows (BR7/BR22).
 *
 * Market-universe and launch-radar refreshes both return the Data API's pool
 * list object — the same shape as the per-pool detail endpoint. Positionless
 * pools can reuse that fresh row instead of paying a detail GET every scan
 * cycle. Each refresh owns one source namespace with its own staleness window
 * (market refresh interval vs the tighter launch refresh interval), and a
 * pool present in both simply takes the most recent row's freshness bound.
 */
export type DiscoveredStatsSource = "market" | "launch";

export interface DiscoveredStatsEntry {
  readonly stats: MeteoraPoolStats;
  readonly fetchedAtMs: number;
  readonly maxAgeMs: number;
  readonly source: DiscoveredStatsSource;
}

export class DiscoveredStatsCache {
  private readonly byAddress = new Map<string, DiscoveredStatsEntry>();

  /** Snapshot one refresh print for `source`, replacing that source's rows. */
  replaceSource(
    source: DiscoveredStatsSource,
    rows: ReadonlyArray<DiscoveredPool>,
    nowMs: number,
    maxAgeMs: number,
  ): void {
    for (const [address, entry] of this.byAddress) {
      if (entry.source === source) this.byAddress.delete(address);
    }
    if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) return;
    for (const row of rows) {
      this.byAddress.set(row.address, {
        stats: datapiStatsFromDiscovered(row),
        fetchedAtMs: nowMs,
        maxAgeMs,
        source,
      });
    }
    this.prune(nowMs);
  }

  /** Fresh entry for `poolAddress`, or undefined once past its staleness bound. */
  getFresh(poolAddress: string, nowMs: number): DiscoveredStatsEntry | undefined {
    const entry = this.byAddress.get(poolAddress);
    if (entry === undefined) return undefined;
    if (nowMs - entry.fetchedAtMs >= entry.maxAgeMs) {
      this.byAddress.delete(poolAddress);
      return undefined;
    }
    return entry;
  }

  private prune(nowMs: number): void {
    for (const [address, entry] of this.byAddress) {
      if (nowMs - entry.fetchedAtMs >= entry.maxAgeMs) this.byAddress.delete(address);
    }
  }
}
