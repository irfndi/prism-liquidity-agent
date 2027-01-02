/**
 * Backtest data sources: the synthetic stress generator and the replay
 * snapshot loader. Both produce `HistoryTick` strips for the simulator.
 */
import { existsSync } from "node:fs";
import * as Effect from "effect/Effect";
import { DbLive } from "../../engine/db-service.js";
import { createLogger } from "../../engine/logger.js";
import { DbService } from "../../engine/services.js";
import { SOL_MINT, USDC_MINT } from "../../engine/constants.js";
import type { BinArray, PoolSnapshot, PoolState } from "../../engine/types.js";
import { usdToMicroUsdField } from "../../engine/fixed-usd.js";
import type { HistoryTick } from "./types.js";

const log = createLogger("Backtest");

/** Small deterministic PRNG for repeatable synthetic research runs. */
export function createSeededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Synthetic history is a STRESS TEST, not a realistic market:
 * - TVL changes by roughly ±1% per tick, so it is time-varying but still
 *   quasi-constant; TVL-dependent gates see almost no sustained drain.
 * - Every bin's liquiditySupply is random BigInt (all >0), so binUtil is always
 *   1.0; the binUtil pre-filter can never reject synthetic ticks. Together these
 *   make reported win rates / Sharpe a lower-bound stress-test only.
 * - Callers pass a seed to `createSeededRandom`, so repeated synthetic runs
 *   with the same seed are reproducible.
 */
export function generateMockHistory(
  poolAddress: string,
  days: number,
  startTvl: number,
  random: () => number = Math.random,
  endMs: number = Date.now(),
): HistoryTick[] {
  const history: HistoryTick[] = [];
  const intervalMs = 10 * 60 * 1000; // 10 min
  const ticks = (days * 24 * 60 * 60 * 1000) / intervalMs;

  let tvl = startTvl;
  let price = 100;
  let activeBin = 5000;
  let trend = 0;
  let volatility = 0.015;

  for (let i = 0; i < ticks; i++) {
    const timestamp = endMs - (ticks - i) * intervalMs;

    if (i % 720 === 0) {
      volatility = 0.005 + random() * 0.025;
      trend = (random() - 0.5) * 0.004;
    }

    if (random() < 0.02) {
      const jump = (random() - 0.5) * 0.08;
      price *= 1 + jump;
      activeBin += Math.floor(jump * 200);
    }

    const shock = (random() - 0.5) * volatility * 2;
    tvl *= 1 + (random() - 0.49) * 0.02;
    price *= 1 + trend + shock;
    activeBin += Math.floor(trend * 200 + shock * 100 + (random() - 0.5) * 10);

    const pool: PoolState = {
      address: poolAddress,
      tokenX: SOL_MINT,
      tokenY: USDC_MINT,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      tvlUsd: Math.max(tvl, 1000),
      volume24hUsd: tvl * (0.3 + random() * 0.5),
      fees24hUsd: tvl * 0.003 * (0.5 + random() * 0.5),
      apr: 40 + random() * 80,
      activeBinId: activeBin,
      binStep: 10,
      currentPrice: price,
      timestamp,
      // Synthetic ticks simulate a datapi-MEASURED world for gate parity:
      // tagging them heuristic would exempt every synthetic position from the
      // candidate/confidence gates live enforces (kernel parity PR2), making
      // synthetic sweeps measure a strategy live cannot run. The generated
      // fee/volume values are still modeled numbers (banner disclaims) —
      // provenance here marks which GATE TRUST MODEL applies, not data truth.
      statsSource: "datapi",
    };

    const bins = Array.from({ length: 40 }, (_, j) => ({
      binId: activeBin - 20 + j,
      price: price * (1 + (j - 20) * 0.001),
      reserveX: BigInt(Math.floor(random() * 1e9)),
      reserveY: BigInt(Math.floor(random() * 1e9)),
      liquiditySupply: BigInt(Math.floor(random() * 1e12)),
    }));

    const binArray: BinArray = {
      lowerBinId: activeBin - 20,
      upperBinId: activeBin + 20,
      bins,
      activeBinId: activeBin,
    };

    history.push({ pool, binArray });
  }

  return history;
}

// ─── Snapshot loading (replay source) ─────────────────────────────────────────

/**
 * Snapshot read outcome. A replay pool with no rows in the window is a
 * DIFFERENT fact from a failed read / missing DB: the survivorship disclosure
 * in `prism backtest --json` must name which one happened instead of letting
 * both collapse into an empty result.
 */
export interface SnapshotHistory {
  readonly snapshots: ReadonlyArray<PoolSnapshot>;
  /** True when the ledger file itself does not exist (never created as a side effect). */
  readonly dbMissing: boolean;
  /** Read failure message, or null on a successful (possibly empty) read. */
  readonly readError: string | null;
}

/**
 * Read one pool's snapshot window, distinguishing a missing ledger and a read
 * failure from a genuinely empty window. Opening a nonexistent path would
 * CREATE an empty ledger as a side effect, so existence is checked first.
 */
export async function loadSnapshotHistory(
  dbPath: string,
  pool: string,
  endMs: number,
  days: number,
): Promise<SnapshotHistory> {
  if (!existsSync(dbPath)) return { snapshots: [], dbMissing: true, readError: null };
  const layer = DbLive(dbPath);
  const startMs = endMs - days * 24 * 60 * 60 * 1000;
  const effect = Effect.gen(function* () {
    const db = yield* DbService;
    return yield* db.getSnapshots(pool, startMs, endMs);
  });
  try {
    const snapshots = await Effect.runPromise(Effect.provide(effect, layer));
    return { snapshots, dbMissing: false, readError: null };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log.error("Failed to load snapshots", { pool, dbPath, err: message });
    return { snapshots: [], dbMissing: false, readError: message };
  }
}

/** Fee-window map from a v30 snapshot; null when no window was captured
 *  (consumers keep their unassessable fallback, never a fabricated zero).
 *  ALL windows the Data API supplies (30m/1h/2h/4h/12h/24h) — stable-fee
 *  assessment takes the min across every usable window, so persisting a
 *  subset would change replay gate outcomes vs live. */
function snapshotFeeYieldWindows(s: PoolSnapshot) {
  const windows: Record<string, number> = {};
  if (s.feeTvlRatio30m != null) windows["30m"] = s.feeTvlRatio30m;
  if (s.feeTvlRatio1h != null) windows["1h"] = s.feeTvlRatio1h;
  if (s.feeTvlRatio2h != null) windows["2h"] = s.feeTvlRatio2h;
  if (s.feeTvlRatio4h != null) windows["4h"] = s.feeTvlRatio4h;
  if (s.feeTvlRatio12h != null) windows["12h"] = s.feeTvlRatio12h;
  if (s.feeTvlRatio24h != null) windows["24h"] = s.feeTvlRatio24h;
  return Object.keys(windows).length > 0 ? windows : undefined;
}

/** Tick bin array with the v30 capture scalars restored (routine snapshots
 *  store bins:[] — without this, replay utilization derives 0-known and
 *  misclassifies pools live admitted). */
function snapshotBinArray(s: PoolSnapshot): BinArray {
  const binArray: BinArray = { ...s.binArray };
  if (s.binUtilization != null) binArray.binUtilizationOverride = s.binUtilization;
  if (s.reservesKnown != null) binArray.reservesKnown = s.reservesKnown;
  return binArray;
}

export function snapshotsToTicks(snaps: ReadonlyArray<PoolSnapshot>): HistoryTick[] {
  return snaps.map((s) => {
    const feeYieldWindows = snapshotFeeYieldWindows(s);
    const pool: PoolState = {
      address: s.poolAddress,
      tokenX: s.tokenXMint ?? "",
      tokenY: s.tokenYMint ?? "",
      tokenXSymbol: s.tokenXSymbol,
      tokenYSymbol: s.tokenYSymbol,
      tvlUsd: s.tvlUsd,
      tvlUsdMicro: usdToMicroUsdField(s.tvlUsd),
      volume24hUsd: s.volume24hUsd,
      fees24hUsd: s.fees24hUsd,
      apr: s.apr,
      activeBinId: s.activeBinId,
      binStep: s.binStep,
      currentPrice: s.currentPrice,
      timestamp: s.timestamp,
      // Restore the persisted provenance so replay keeps the live trust model: a
      // datapi snapshot replays gate-on, a source-less legacy row replays as the
      // conservative "heuristic" (gate off). Never leave the tick undefined.
      statsSource: s.statsSource ?? "heuristic",
      // The producer behind the tag (v53 snapshots only). Replay must see the
      // SAME comparability live does: a DexScreener->GeckoTerminal switch is
      // not a TVL move, and a pre-v53 row records no producer at all — that
      // stays undefined rather than being guessed from the tag.
      statsProvider: s.statsProvider,
      hasFarm: s.hasFarm ?? null,
      farmAprPct: s.farmAprPct ?? null,
      baseFeePct: s.baseFeePct ?? null,
      feeYieldWindows,
    };
    return { pool, binArray: snapshotBinArray(s) };
  });
}
