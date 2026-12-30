/**
 * Per-pool active-bin history stage over an explicit narrow interface (#889).
 * Behaviour matches the former startup-and-hydration closure.
 */
import { setBoundedMap } from "../bounded-collections.js";
import { MAX_TRACKED_POOL_STATE } from "./cycle-support.js";

export interface BinHistoryState {
  readonly config: { readonly scanIntervalMs?: number | undefined };
  readonly binHistory: Map<string, number[]>;
  readonly binHistoryLastPushAt: Map<string, number>;
  readonly binHistoryCap: number;
}

export function pushBinHistory(
  state: BinHistoryState,
  poolAddress: string,
  activeBinId: number,
): void {
  const now = Date.now();
  const arr = state.binHistory.get(poolAddress) ?? [];
  // A long gap between successful pool-state reads (RPC 429 outage) must
  // not splice stale pre-outage bins into a fresh sigma window — reset the
  // ring so the next observation is a cold start instead of false volatility.
  const maxGapMs = Math.max(15 * 60_000, (state.config.scanIntervalMs ?? 600_000) * 3);
  const lastPushAt = state.binHistoryLastPushAt.get(poolAddress);
  if (lastPushAt !== undefined && now - lastPushAt > maxGapMs) arr.length = 0;
  arr.push(activeBinId);
  while (arr.length > state.binHistoryCap) arr.shift();
  setBoundedMap(state.binHistory, poolAddress, arr, MAX_TRACKED_POOL_STATE);
  setBoundedMap(state.binHistoryLastPushAt, poolAddress, now, MAX_TRACKED_POOL_STATE);
}
