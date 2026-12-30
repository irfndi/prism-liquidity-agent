// Generates the Blood parity fixture table for the ops / market-guard integer
// kernels (`native/blood/ops_market_guard_kernels.blood`).
//
// Oracles:
// - `evaluateRisk` gates 2a/3a in `engine/risk-service.ts`
// - `rollingRealizedPnlHaltedFromCloses` / `trailingRealizedPnlSumUsd` in
//   `engine/pnl-halt.ts`
// - `evaluateRwaMarketHoursGate` in `engine/market-hours.ts`
// - `volumeAuthFeeRateCeilingBps` / `volumeAuthFeeRateOutlier` /
//   `DLMMStrategy.checkVolumeAuthenticity` in `engine/strategy-service.ts`
// - `resolveDyadicSaleProbe` in `engine/autonomous/settlement-execution.ts`
// - `retryableJob` / `isTransientSettlementError` in
//   `engine/autonomous/settlement-retry.ts`
// Expected values are the TS oracles' verdicts, so the fixture cannot drift.
//
// Regenerate with: bun run scripts/blood/gen-ops-market-guard-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluateRiskReplay as evaluateRisk,
  type RiskConfig,
} from "../../ops/backtest/replay/risk.js";
import type { RiskContext } from "../../engine/services.js";
import type {
  ActionType,
  AgentDecision,
  PoolState,
  Position,
  SettlementJobRecord,
} from "../../engine/types.js";
import { trailingRealizedPnlSumUsd } from "../../engine/pnl-halt.js";
import {
  replayEvaluateRwaMarketHoursGate as evaluateRwaMarketHoursGate,
  replayResolveDyadicSaleProbe as resolveDyadicSaleProbe,
  replayRollingRealizedPnlHaltedFromCloses as rollingRealizedPnlHaltedFromCloses,
  replaySettlementRetryState,
  replayVolumeAuthFeeRateCeilingBps as volumeAuthFeeRateCeilingBps,
  replayVolumeAuthFeeRateOutlier as volumeAuthFeeRateOutlier,
} from "../../ops/backtest/replay/ops-market-guards.js";
import { DLMMStrategy, volumeAuthFeeRateBandFacts } from "../../engine/strategy-service.js";
import { replayVolumeAuthFeeBand } from "../../ops/backtest/replay/ops-market-guards.js";
import { isTransientSettlementError } from "../../engine/autonomous/settlement-retry.js";
import { outcomeCode, outcomeName, type ProbeOutcomeName } from "./ops-market-guard-projection.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/ops-market-guard-cases.json",
);

const POOL = "OpsMarketGuardPool111111111111111111111111111";
const RWA_MINT = "RwaMint1111111111111111111111111111111111111";
const OTHER_MINT = "OtherMint111111111111111111111111111111111111";

function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function safeInt(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`ops-market-guard fixture ${label} is not a safe integer: ${value}`);
  }
  return value;
}

// ─── Risk-oracle helpers ─────────────────────────────────────────────────────

const RISK_CONFIG: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

function position(id: string, poolAddress: string = POOL): Position {
  return {
    id,
    poolAddress,
    poolName: "ops-market-guard parity",
    lowerBinId: 4990,
    upperBinId: 5010,
    liquidityShares: 0n,
    depositedUsd: 100,
    currentValueUsd: 100,
    unrealizedPnlUsd: 0,
    feesEarnedUsd: 0,
    openedAt: 0,
  };
}

function riskContext(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: POOL,
    ...overrides,
  };
}

function riskDecision(
  action: ActionType,
  poolAddress: string = POOL,
  overrides: Partial<AgentDecision> = {},
): AgentDecision {
  return {
    action,
    poolAddress,
    confidence: 0.9,
    reasoning: "ops-market-guard parity",
    positionSizeUsd: 100,
    ...overrides,
  };
}

function haltBlocksEnterExpect(action: ActionType, halted: boolean): boolean {
  const result = evaluateRisk(
    RISK_CONFIG,
    riskDecision(action),
    riskContext({ rollingRealizedPnlHalted: halted }),
  );
  return result.reason.includes("[rolling-pnl-halt]");
}

function poolCountBlocksEnterExpect(
  action: ActionType,
  poolPresent: boolean,
  openInPool: number,
  maxPerPool: number,
): boolean {
  const positions = Array.from({ length: openInPool }, (_, i) => position(`pos-${i}`));
  const result = evaluateRisk(
    { ...RISK_CONFIG, maxPositionsPerPool: maxPerPool },
    riskDecision(action, poolPresent ? POOL : ""),
    riskContext({ openPositions: positions }),
  );
  return result.reason.includes("Per-pool position cap reached");
}

// ─── Row shapes ──────────────────────────────────────────────────────────────

interface HaltEnterRow {
  readonly name: string;
  readonly action: ActionType;
  readonly halted: boolean;
  readonly expected_blocks: boolean;
}
interface PoolCountRow {
  readonly name: string;
  readonly action: ActionType;
  readonly pool_present: boolean;
  readonly open_in_pool: number;
  readonly max_per_pool: number;
  readonly expected_blocks: boolean;
}
interface HaltArmedRow {
  readonly name: string;
  readonly rolling_neg: boolean;
  readonly rolling_mag_c: number;
  readonly threshold_mag_c: number;
  readonly expected_halts: boolean;
}
interface FixtureClose {
  readonly realized_pnl_usd: number | null;
  readonly closed_at_ms: number | null;
}
interface HaltArmedSinceRow {
  readonly name: string;
  readonly closes: ReadonlyArray<FixtureClose>;
  readonly window: number;
  readonly threshold_cents: number;
  readonly since_closed_at_ms: number | null;
  readonly has_post: boolean;
  readonly rolling_neg: boolean;
  readonly rolling_mag_c: number;
  readonly threshold_mag_c: number;
  readonly expected_halts: boolean;
}
interface RwaHoursRow {
  readonly name: string;
  readonly now_ms: number;
  readonly enabled: boolean;
  readonly is_rwa: boolean;
  readonly market_open: boolean;
  readonly has_open_position: boolean;
  readonly expected_block_enter: boolean;
  readonly expected_exit: boolean;
}
interface FeeCeilingRow {
  readonly name: string;
  readonly has_config: boolean;
  readonly base_bps: number;
  readonly dynamic_bps: number;
  readonly expected_ceiling_bps: number;
}
interface FeeOutlierRow {
  readonly name: string;
  readonly measured: boolean;
  readonly fee_bps: number;
  readonly has_config: boolean;
  readonly base_bps: number;
  readonly dynamic_bps: number;
  readonly expected_outlier: boolean;
}
interface ProbeEntry {
  readonly chunk: number;
  readonly outcome: number;
}
interface ProbeAuxRow {
  readonly name: string;
  readonly probes: ReadonlyArray<ProbeEntry>;
  readonly floor: number | null;
  readonly expected_chunk: number | null;
}
type JobStatus = SettlementJobRecord["status"];
interface RetryStateRow {
  readonly name: string;
  readonly job_status: JobStatus;
  readonly has_signature: boolean;
  readonly prepared_no_sig: boolean;
  readonly transient: boolean;
  readonly expired: boolean;
  readonly blockhash_expired_confirmed: boolean;
  readonly expected_state: number;
}

const haltEnter: HaltEnterRow[] = [];
const poolCount: PoolCountRow[] = [];
const haltArmed: HaltArmedRow[] = [];
const haltArmedSince: HaltArmedSinceRow[] = [];
const rwaHours: RwaHoursRow[] = [];
const feeCeiling: FeeCeilingRow[] = [];
const feeOutlier: FeeOutlierRow[] = [];
const probeAux: ProbeAuxRow[] = [];
const retryState: RetryStateRow[] = [];

// ─── halt_blocks_enter / pool_count_blocks_enter ─────────────────────────────

function buildHaltEnter(): void {
  const actions: ReadonlyArray<ActionType> = ["ENTER", "HOLD", "REBALANCE", "EXIT"];
  for (const action of actions) {
    for (const halted of [false, true]) {
      const expected = haltBlocksEnterExpect(action, halted);
      if (expected !== (action === "ENTER" && halted)) {
        throw new Error(`halt_blocks_enter TS drift at ${action}/${halted}`);
      }
      haltEnter.push({
        name: `action-${action}-halted-${String(halted)}`,
        action,
        halted,
        expected_blocks: expected,
      });
    }
  }
}

function buildPoolCount(): void {
  const actions: ReadonlyArray<ActionType> = ["ENTER", "HOLD", "REBALANCE", "EXIT"];
  const counts = [0, 1, 2, 3];
  const caps = [0, 1, 2, 3, 5];
  for (const action of actions) {
    for (const poolPresent of [false, true]) {
      for (const open of counts) {
        for (const cap of caps) {
          const expected = poolCountBlocksEnterExpect(action, poolPresent, open, cap);
          const rational = action === "ENTER" && poolPresent && cap <= open;
          if (expected !== rational) {
            throw new Error(
              `pool_count_blocks_enter TS drift at ${action}/${poolPresent}/${open}/${cap}`,
            );
          }
          poolCount.push({
            name: `action-${action}-present-${String(poolPresent)}-open-${open}-cap-${cap}`,
            action,
            pool_present: poolPresent,
            open_in_pool: open,
            max_per_pool: cap,
            expected_blocks: expected,
          });
        }
      }
    }
  }
}

// ─── halt_armed / halt_armed_since ───────────────────────────────────────────

function closeEntry(realizedPnlUsd: number | null, closedAt: number | null): FixtureClose {
  return { realized_pnl_usd: realizedPnlUsd, closed_at_ms: closedAt };
}

function directHaltExpect(neg: boolean, magC: number, thresholdMagC: number): boolean {
  const sumUsd = (neg ? -magC : magC) / 100;
  const ts = rollingRealizedPnlHaltedFromCloses(
    [{ realizedPnlUsd: sumUsd, closedAt: null }],
    1,
    -thresholdMagC / 100,
  );
  const rational = neg && thresholdMagC < magC;
  if (ts !== rational) {
    throw new Error(`halt_armed TS drift at neg=${String(neg)} mag=${magC} thr=${thresholdMagC}`);
  }
  return ts;
}

function addHaltArmed(name: string, neg: boolean, magC: number, thresholdMagC: number): void {
  const mag = safeInt(magC, `${name}.rolling_mag_c`);
  const thr = safeInt(thresholdMagC, `${name}.threshold_mag_c`);
  const expected = directHaltExpect(neg, mag, thr);
  haltArmed.push({
    name,
    rolling_neg: neg,
    rolling_mag_c: mag,
    threshold_mag_c: thr,
    expected_halts: expected,
  });
}

function buildHaltArmed(): void {
  // Lean law vectors (`halt_armed_*`): 488c loss vs 350c threshold.
  addHaltArmed("lean-arms-on-real-loss", true, 488, 350);
  addHaltArmed("lean-quiet-at-threshold", true, 350, 350);
  addHaltArmed("lean-quiet-on-profit", false, 488, 350);
  addHaltArmed("lean-zero-zero", false, 0, 0);
  const mags = [0, 1, 100, 350, 351, 488, 1_000, 100_000];
  const thr = [0, 1, 100, 350, 351, 488, 1_000];
  for (const neg of [false, true]) {
    for (const m of mags) {
      for (const t of thr) {
        addHaltArmed(`boundary-neg${String(neg)}-m${m}-t${t}`, neg, m, t);
      }
    }
  }
  const rand = seeded(0xa9ed);
  for (let i = 0; i < 60; i += 1) {
    const neg = Math.floor(rand() * 2) === 1;
    const t = Math.floor(rand() * 50_000);
    const m = Math.floor(rand() * 50_000);
    addHaltArmed(`seeded-${i}`, neg, m, t);
  }
}

interface HaltSinceInput {
  readonly closes: ReadonlyArray<FixtureClose>;
  readonly window: number;
  readonly threshold_cents: number;
  readonly since_closed_at_ms: number | null;
}

interface HaltSinceExpectation {
  readonly sum: number | null;
  readonly hasPost: boolean;
  readonly neg: boolean;
  readonly magC: number;
  readonly thresholdMagC: number;
  readonly halts: boolean;
}

function haltArmedSinceExpect(row: HaltSinceInput): HaltSinceExpectation {
  const entries = row.closes.map((c) => ({
    realizedPnlUsd: c.realized_pnl_usd,
    closedAt: c.closed_at_ms,
  }));
  const options =
    row.since_closed_at_ms === null ? undefined : { sinceClosedAtMs: row.since_closed_at_ms };
  const sum = trailingRealizedPnlSumUsd(entries, row.window, options);
  const halts = rollingRealizedPnlHaltedFromCloses(
    entries,
    row.window,
    row.threshold_cents / 100,
    options,
  );
  const hasPost = sum !== null;
  const neg = sum !== null && sum < 0;
  const magC = sum === null ? 0 : Math.round(Math.abs(sum) * 100);
  const thresholdMagC = Math.round(Math.abs(row.threshold_cents));
  const rational = hasPost && neg && thresholdMagC < magC;
  if (halts !== rational) {
    throw new Error(`halt_armed_since TS drift: sum=${String(sum)} thr=${row.threshold_cents}`);
  }
  return { sum, hasPost, neg, magC, thresholdMagC, halts };
}

function addHaltArmedSince(
  name: string,
  closes: ReadonlyArray<FixtureClose>,
  window: number,
  thresholdCents: number,
  sinceClosedAtMs: number | null,
): void {
  const w = safeInt(window, `${name}.window`);
  const thr = safeInt(thresholdCents, `${name}.threshold_cents`);
  if (thr > 0) throw new Error(`${name}: threshold_cents must be <= 0`);
  const since = sinceClosedAtMs === null ? null : safeInt(sinceClosedAtMs, `${name}.since`);
  const row = { closes, window: w, threshold_cents: thr, since_closed_at_ms: since };
  const expected = haltArmedSinceExpect(row);
  haltArmedSince.push({
    name,
    closes,
    window: w,
    threshold_cents: thr,
    since_closed_at_ms: since,
    has_post: expected.hasPost,
    rolling_neg: expected.neg,
    rolling_mag_c: expected.magC,
    threshold_mag_c: expected.thresholdMagC,
    expected_halts: expected.halts,
  });
}

function buildHaltArmedSince(): void {
  // Bench parity vectors (incl. override baseline and null filtering).
  addHaltArmedSince("bench-single-loss-arms", [closeEntry(-1.2, 200)], 3, -100, null);
  addHaltArmedSince(
    "bench-null-skipped",
    [closeEntry(-2.0, 300), closeEntry(null, 250)],
    3,
    -100,
    null,
  );
  addHaltArmedSince(
    "bench-baseline-filters-prebaseline",
    [closeEntry(-5, 300), closeEntry(-5, 100)],
    3,
    -100,
    200,
  );
  addHaltArmedSince(
    "bench-all-closes-prebaseline-empty-window",
    [closeEntry(-5, 100)],
    3,
    -100,
    200,
  );
  addHaltArmedSince("bench-empty-ledger", [], 3, -100, null);
  addHaltArmedSince(
    "bench-window-slice-newest-only-passes",
    [closeEntry(-0.5, 300), closeEntry(-0.5, 200)],
    1,
    -75,
    null,
  );
  addHaltArmedSince(
    "bench-window-slice-newest-only-arms",
    [closeEntry(-0.8, 300), closeEntry(-0.5, 200)],
    1,
    -75,
    null,
  );
  // Strict boundary at the threshold and one cent deeper.
  addHaltArmedSince("exact-threshold-quiet", [closeEntry(-1.0, 10)], 3, -100, null);
  addHaltArmedSince("one-cent-below-threshold-arms", [closeEntry(-1.01, 10)], 3, -100, null);
  addHaltArmedSince("zero-threshold-any-loss-arms", [closeEntry(-0.01, 10)], 3, 0, null);
  addHaltArmedSince("profit-window-quiet", [closeEntry(0.5, 10)], 3, -100, null);
  addHaltArmedSince("flat-zero-window-quiet", [closeEntry(0, 10)], 3, -100, null);
  addHaltArmedSince(
    "all-null-window-empty",
    [closeEntry(null, 10), closeEntry(null, 20)],
    3,
    -100,
    null,
  );

  const thresholds = [-1, -25, -100, -1_000, 0];
  const rand = seeded(0xba5e);
  for (let i = 0; i < 60; i += 1) {
    const count = Math.floor(rand() * 5);
    const closes: FixtureClose[] = [];
    let ts = 100;
    for (let j = 0; j < count; j += 1) {
      ts += 50;
      const roll = rand();
      if (roll < 0.2) {
        closes.push(closeEntry(null, ts));
      } else {
        const sign = rand() < 0.7 ? -1 : 1;
        const cents = Math.floor(rand() * 500);
        closes.push(closeEntry((sign * cents) / 100, ts));
      }
    }
    const window = 1 + Math.floor(rand() * 4);
    const threshold = thresholds[Math.floor(rand() * thresholds.length)] ?? -100;
    const since = i % 3 === 0 ? 100 + Math.floor(rand() * 150) : null;
    addHaltArmedSince(`seeded-${i}`, closes, window, threshold, since);
  }
}

// ─── rwa_market_hours ────────────────────────────────────────────────────────

interface RwaProbeResult {
  readonly marketOpen: boolean;
  readonly blockEnter: boolean;
  readonly exit: boolean;
}

function rwaProbe(
  nowMs: number,
  enabled: boolean,
  isRwa: boolean,
  hasOpen: boolean,
): RwaProbeResult {
  const gate = evaluateRwaMarketHoursGate({
    nowMs,
    tokenXMint: isRwa ? RWA_MINT : OTHER_MINT,
    tokenYMint: OTHER_MINT,
    rwaMints: new Set([RWA_MINT]),
    enabled,
    preCloseBufferMinutes: 15,
    hasOpenPosition: hasOpen,
  });
  const probe = evaluateRwaMarketHoursGate({
    nowMs,
    tokenXMint: RWA_MINT,
    tokenYMint: OTHER_MINT,
    rwaMints: new Set([RWA_MINT]),
    enabled: true,
    preCloseBufferMinutes: 15,
    hasOpenPosition: false,
  });
  const marketOpen = !probe.blockEnter;
  if (gate.blockEnter !== (enabled && isRwa && !marketOpen)) {
    throw new Error(`rwa_market_hours ENTER TS drift at ${nowMs}/${enabled}/${isRwa}`);
  }
  if (gate.recommendExit !== (gate.blockEnter && hasOpen)) {
    throw new Error(`rwa_market_hours EXIT TS drift at ${nowMs}/${hasOpen}`);
  }
  return { marketOpen, blockEnter: gate.blockEnter, exit: gate.recommendExit };
}

function buildRwaMarketHours(): void {
  const times = [
    // Thu 2026-01-15 (EST): before open, open, pre-close buffer edges, after close.
    Date.UTC(2026, 0, 15, 14, 29),
    Date.UTC(2026, 0, 15, 14, 30),
    Date.UTC(2026, 0, 15, 14, 31),
    Date.UTC(2026, 0, 15, 15, 0),
    Date.UTC(2026, 0, 15, 20, 44),
    Date.UTC(2026, 0, 15, 20, 45),
    Date.UTC(2026, 0, 15, 20, 46),
    Date.UTC(2026, 0, 15, 21, 0),
    // Weekend closed.
    Date.UTC(2026, 0, 17, 15, 0),
    Date.UTC(2026, 0, 18, 15, 0),
    // NYSE holidays closed.
    Date.UTC(2026, 0, 1, 15, 0), // New Year's Day
    Date.UTC(2026, 5, 19, 15, 0), // Juneteenth
    Date.UTC(2026, 6, 3, 15, 0), // Independence Day observed
    Date.UTC(2026, 10, 26, 15, 0), // Thanksgiving
    Date.UTC(2026, 11, 25, 15, 0), // Christmas
    // Early close (day after Thanksgiving): 13:00 ET = 18:00 UTC.
    Date.UTC(2026, 10, 27, 17, 0),
    Date.UTC(2026, 10, 27, 18, 0),
    Date.UTC(2026, 10, 27, 18, 30),
    // Summer EDT (UTC-4): 09:30 = 13:30 UTC, pre-close 15:45 = 19:45 UTC.
    Date.UTC(2026, 5, 15, 13, 29),
    Date.UTC(2026, 5, 15, 13, 30),
    Date.UTC(2026, 5, 15, 19, 44),
    Date.UTC(2026, 5, 15, 19, 45),
    Date.UTC(2026, 5, 15, 19, 46),
  ];
  for (const nowMs of times) {
    for (const enabled of [false, true]) {
      for (const isRwa of [false, true]) {
        for (const hasOpen of [false, true]) {
          const probe = rwaProbe(nowMs, enabled, isRwa, hasOpen);
          rwaHours.push({
            name: `t${nowMs}-en${String(enabled)}-rwa${String(isRwa)}-open${String(hasOpen)}`,
            now_ms: safeInt(nowMs, "now_ms"),
            enabled,
            is_rwa: isRwa,
            market_open: probe.marketOpen,
            has_open_position: hasOpen,
            expected_block_enter: probe.blockEnter,
            expected_exit: probe.exit,
          });
        }
      }
    }
  }
}

// ─── volume_auth_fee_rate_ceiling_bps / outlier ──────────────────────────────

function volumeAuthPool(
  feeBps: number,
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): PoolState {
  const pool = {
    tvlUsd: 1_000_000,
    volume24hUsd: 10_000,
    fees24hUsd: feeBps,
    baseFeeRate: hasConfig ? baseBps / 10_000 : null,
    dynamicFeePct: hasConfig && dynamicBps > 0 ? dynamicBps / 100 : null,
  };
  // SAFETY: checkVolumeAuthenticity reads only these PoolState scalars; the
  // partial object mirrors bench/lean-parity.test.ts and the gold harness.
  return pool as PoolState;
}

function volumeAuthTsOutlier(
  measured: boolean,
  feeBps: number,
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): boolean {
  const pure = volumeAuthFeeRateOutlier(measured, feeBps, hasConfig, baseBps, dynamicBps);
  const bandPool = volumeAuthPool(feeBps, hasConfig, baseBps, dynamicBps);
  const poolOutlier = DLMMStrategy.checkVolumeAuthenticity(
    bandPool,
    measured,
    replayVolumeAuthFeeBand(measured, volumeAuthFeeRateBandFacts(bandPool)),
  ).flags.some((f) => f.includes("outlier"));
  if (pure !== poolOutlier) {
    throw new Error(
      `volume_auth_fee_rate_outlier pure/production drift at ${JSON.stringify({ measured, feeBps, hasConfig, baseBps, dynamicBps })}`,
    );
  }
  return pure;
}

function addFeeCeiling(
  name: string,
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): void {
  const base = safeInt(baseBps, `${name}.base_bps`);
  const dynamic = safeInt(dynamicBps, `${name}.dynamic_bps`);
  if (hasConfig && base <= 0) throw new Error(`${name}: configured pool needs base_bps > 0`);
  const expected = volumeAuthFeeRateCeilingBps(hasConfig, base, dynamic);
  const rational = hasConfig ? Math.max(200, base + dynamic + 100) : 200;
  if (expected !== rational) throw new Error(`fee ceiling TS drift for ${name}`);
  feeCeiling.push({
    name,
    has_config: hasConfig,
    base_bps: base,
    dynamic_bps: dynamic,
    expected_ceiling_bps: expected,
  });
}

function buildFeeCeiling(): void {
  // Lean `volume_auth_fee_ceiling_*` law vectors.
  addFeeCeiling("lean-default-ceiling", false, 200, 169);
  addFeeCeiling("lean-configured-bin100", true, 200, 169);
  addFeeCeiling("lean-floor-200", true, 25, 0);
  const bases = [1, 25, 100, 200, 500];
  const dynamics = [0, 1, 50, 100, 169, 500, 1_000];
  for (const hasConfig of [false, true]) {
    for (const base of hasConfig ? bases : [0]) {
      for (const dynamic of hasConfig ? dynamics : [0, 169, 500]) {
        addFeeCeiling(
          `boundary-cfg${String(hasConfig)}-b${base}-d${dynamic}`,
          hasConfig,
          base,
          dynamic,
        );
      }
    }
  }
  const rand = seeded(0xce11);
  for (let i = 0; i < 60; i += 1) {
    const hasConfig = Math.floor(rand() * 2) === 1;
    const base = hasConfig ? 1 + Math.floor(rand() * 1_000) : 0;
    const dynamic = hasConfig && Math.floor(rand() * 2) === 1 ? Math.floor(rand() * 1_000) : 0;
    addFeeCeiling(`seeded-${i}`, hasConfig, base, dynamic);
  }
}

function addFeeOutlier(
  name: string,
  measured: boolean,
  feeBps: number,
  hasConfig: boolean,
  baseBps: number,
  dynamicBps: number,
): void {
  const fee = safeInt(feeBps, `${name}.fee_bps`);
  const base = safeInt(baseBps, `${name}.base_bps`);
  const dynamic = safeInt(dynamicBps, `${name}.dynamic_bps`);
  if (hasConfig && base <= 0) throw new Error(`${name}: configured pool needs base_bps > 0`);
  const expected = volumeAuthTsOutlier(measured, fee, hasConfig, base, dynamic);
  const rational =
    measured && (fee < 2 || (hasConfig ? Math.max(200, base + dynamic + 100) : 200) < fee);
  if (expected !== rational) throw new Error(`fee outlier TS drift for ${name}`);
  feeOutlier.push({
    name,
    measured,
    fee_bps: fee,
    has_config: hasConfig,
    base_bps: base,
    dynamic_bps: dynamic,
    expected_outlier: expected,
  });
}

function buildFeeOutlier(): void {
  // Lean and bench vectors (`volume_auth_fee_*`).
  addFeeOutlier("lean-solc-within-band", true, 319, true, 200, 169);
  addFeeOutlier("lean-above-configured-band", true, 470, true, 200, 169);
  addFeeOutlier("lean-below-floor", true, 1, false, 0, 0);
  addFeeOutlier("lean-default-ceiling-outlier", true, 201, false, 0, 0);
  addFeeOutlier("lean-unmeasured-never-outlier", false, 1_000, true, 200, 169);
  addFeeOutlier("bench-at-ceiling-not-outlier", true, 469, true, 200, 169);
  addFeeOutlier("bench-at-lower-floor-not-outlier", true, 2, false, 0, 0);
  addFeeOutlier("bench-ceiling-plus-one", true, 470, true, 200, 169);

  const configs: ReadonlyArray<readonly [boolean, number, number]> = [
    [false, 0, 0],
    [true, 25, 0],
    [true, 100, 0],
    [true, 200, 0],
    [true, 200, 169],
    [true, 500, 100],
  ];
  for (const [hasConfig, base, dynamic] of configs) {
    const ceiling = hasConfig ? Math.max(200, base + dynamic + 100) : 200;
    const fees = [0, 1, 2, 3, 199, 200, ceiling - 1, ceiling, ceiling + 1, ceiling + 2, 1_000];
    for (const measured of [false, true]) {
      for (const fee of fees) {
        if (fee < 0) continue;
        addFeeOutlier(
          `boundary-m${String(measured)}-cfg${String(hasConfig)}-b${base}-d${dynamic}-fee${fee}`,
          measured,
          fee,
          hasConfig,
          base,
          dynamic,
        );
      }
    }
  }
  const rand = seeded(0x0a71);
  for (let i = 0; i < 60; i += 1) {
    const hasConfig = Math.floor(rand() * 2) === 1;
    const base = hasConfig ? 1 + Math.floor(rand() * 500) : 0;
    const dynamic = hasConfig ? Math.floor(rand() * 500) : 0;
    const fee = Math.floor(rand() * 1_200);
    addFeeOutlier(`seeded-${i}`, Math.floor(rand() * 2) === 1, fee, hasConfig, base, dynamic);
  }
}

// ─── resolve_probe_aux ───────────────────────────────────────────────────────

function probeAuxExpect(probes: ReadonlyArray<ProbeEntry>, floor: number | null): number | null {
  const attempts = probes.map((p) => {
    const outcome = outcomeName(p.outcome);
    if (outcome === null) throw new Error(`bad probe outcome ${p.outcome}`);
    return {
      chunkAtomic: BigInt(p.chunk),
      outcome,
      value: outcome === "failed" ? null : BigInt(p.chunk),
    };
  });
  const chosen = resolveDyadicSaleProbe(attempts, floor === null ? null : BigInt(floor));
  return chosen === null ? null : Number(chosen);
}

function addProbeAux(
  name: string,
  probes: ReadonlyArray<readonly [number, ProbeOutcomeName]>,
  floor: number | null,
): void {
  const entries = probes.map(([chunk, outcome]) => ({
    chunk: safeInt(chunk, `${name}.chunk`),
    outcome: outcomeCode(outcome),
  }));
  const floorValue = floor === null ? null : safeInt(floor, `${name}.floor`);
  const expected = probeAuxExpect(entries, floorValue);
  probeAux.push({
    name,
    probes: entries,
    floor: floorValue,
    expected_chunk: expected,
  });
}

function buildProbeAux(): void {
  // Lean `resolve_probe_*` laws.
  addProbeAux(
    "lean-within-cap-wins",
    [
      [500, "breaching"],
      [250, "withinCap"],
      [125, "breaching"],
    ],
    null,
  );
  addProbeAux(
    "lean-dust-floor-smallest-breaching",
    [
      [500, "breaching"],
      [250, "breaching"],
      [125, "breaching"],
    ],
    null,
  );
  addProbeAux(
    "lean-failed-probe-skipped",
    [
      [500, "failed"],
      [250, "withinCap"],
    ],
    null,
  );
  addProbeAux(
    "lean-all-failed-strands",
    [
      [500, "failed"],
      [250, "failed"],
      [125, "failed"],
    ],
    null,
  );
  addProbeAux(
    "lean-carried-floor-survives-failure",
    [
      [500, "breaching"],
      [250, "failed"],
      [125, "failed"],
    ],
    null,
  );
  // Carried floor + non-empty probes.
  addProbeAux("empty-keeps-carried-floor", [], 300);
  addProbeAux("empty-no-floor-stays-none", [], null);
  addProbeAux("all-failed-keeps-carried-floor", [[500, "failed"]], 300);
  addProbeAux("within-cap-beats-carried-floor", [[250, "withinCap"]], 400);
  addProbeAux("breaching-overwrites-carried-floor", [[250, "breaching"]], 400);
  addProbeAux(
    "later-breaching-overwrites-earlier",
    [
      [500, "breaching"],
      [250, "breaching"],
    ],
    900,
  );
  addProbeAux(
    "within-cap-after-breaching-wins",
    [
      [500, "breaching"],
      [250, "withinCap"],
      [125, "failed"],
    ],
    900,
  );

  const names: ReadonlyArray<ProbeOutcomeName> = ["failed", "breaching", "withinCap"];
  const chunks = [500, 250, 125];
  for (const a of names) {
    for (const b of names) {
      for (const c of names) {
        addProbeAux(
          `matrix-${a}-${b}-${c}-nofloor`,
          [
            [500, a],
            [250, b],
            [125, c],
          ],
          null,
        );
        addProbeAux(
          `matrix-${a}-${b}-${c}-floor`,
          [
            [500, a],
            [250, b],
            [125, c],
          ],
          1_000,
        );
      }
    }
  }
  const rand = seeded(0x9a0b);
  for (let i = 0; i < 60; i += 1) {
    const n = 1 + Math.floor(rand() * 3);
    const probes: Array<readonly [number, ProbeOutcomeName]> = [];
    for (let j = 0; j < n; j += 1) {
      const chunk = chunks[j] ?? 125;
      const outcome = names[Math.floor(rand() * names.length)] ?? "failed";
      probes.push([chunk, outcome]);
    }
    const floor = rand() < 0.5 ? null : Math.floor(rand() * 1_000);
    addProbeAux(`seeded-${i}`, probes, floor);
  }
}

// ─── settlement_retry_state ──────────────────────────────────────────────────

function retryStateExpect(
  jobStatus: JobStatus,
  hasSignature: boolean,
  transient: boolean,
  expired: boolean,
  blockhashExpiredConfirmed: boolean,
): number {
  const EXPIRES_AT = 1_000_000;
  const now = expired ? EXPIRES_AT : EXPIRES_AT - 1;
  const error = transient
    ? new Error("HTTP 429 too many requests")
    : new Error("insufficient funds for swap");
  if (isTransientSettlementError(error) !== transient) {
    throw new Error("transient error classification drifted");
  }
  const job: SettlementJobRecord = {
    id: "parity-job",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: "mint-1",
    amountAtomic: "1000",
    destinationAsset: "SOL",
    status: jobStatus,
    attempts: 1,
    nextRetryAt: null,
    txSignature: hasSignature ? "sig-1" : null,
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: EXPIRES_AT,
    error: null,
    createdAt: 0,
    updatedAt: 0,
  };
  const preparedNoSig = jobStatus === "prepared" && !hasSignature;
  const state = replaySettlementRetryState(
    preparedNoSig,
    transient,
    expired,
    blockhashExpiredConfirmed,
  );
  if (now >= job.expiresAt && state !== 0) {
    throw new Error("retry state expired drift");
  }
  return state;
}

function addRetryState(
  name: string,
  jobStatus: JobStatus,
  hasSignature: boolean,
  transient: boolean,
  expired: boolean,
  blockhashExpiredConfirmed: boolean,
): void {
  const preparedNoSig = jobStatus === "prepared" && !hasSignature;
  const expected = retryStateExpect(
    jobStatus,
    hasSignature,
    transient,
    expired,
    blockhashExpiredConfirmed,
  );
  const rational = expired
    ? 0
    : preparedNoSig
      ? 2
      : blockhashExpiredConfirmed
        ? 3
        : transient
          ? 1
          : 0;
  if (expected !== rational) throw new Error(`settlement_retry_state TS drift for ${name}`);
  retryState.push({
    name,
    job_status: jobStatus,
    has_signature: hasSignature,
    prepared_no_sig: preparedNoSig,
    transient,
    expired,
    blockhash_expired_confirmed: blockhashExpiredConfirmed,
    expected_state: expected,
  });
}

function buildSettlementRetryState(): void {
  // Exhaustive 2^4 combinations over the kernel inputs (job shape realizes
  // prepared_no_sig as status=prepared & no signature).
  for (const preparedNoSig of [false, true]) {
    for (const transient of [false, true]) {
      for (const expired of [false, true]) {
        for (const blockhashExpiredConfirmed of [false, true]) {
          addRetryState(
            `combo-prepared${String(preparedNoSig)}-transient${String(transient)}-expired${String(expired)}-expiry${String(blockhashExpiredConfirmed)}`,
            preparedNoSig ? "prepared" : "retryable",
            false,
            transient,
            expired,
            blockhashExpiredConfirmed,
          );
        }
      }
    }
  }
  // Prepared WITH a signature is NOT the ambiguous prepared-no-signature branch.
  for (const transient of [false, true]) {
    for (const expired of [false, true]) {
      for (const blockhashExpiredConfirmed of [false, true]) {
        addRetryState(
          `prepared-with-signature-transient${String(transient)}-expired${String(expired)}-expiry${String(blockhashExpiredConfirmed)}`,
          "prepared",
          true,
          transient,
          expired,
          blockhashExpiredConfirmed,
        );
      }
    }
  }
  // Pending job without signature is also retryable on transient, not prepared.
  for (const transient of [false, true]) {
    addRetryState(
      `pending-no-sig-transient${String(transient)}`,
      "pending",
      false,
      transient,
      false,
      false,
    );
  }
}

buildHaltEnter();
buildPoolCount();
buildHaltArmed();
buildHaltArmedSince();
buildRwaMarketHours();
buildFeeCeiling();
buildFeeOutlier();
buildProbeAux();
buildSettlementRetryState();

/** Drops rows whose behavior signature (inputs read on the executed branch plus verdicts) repeats. */
function dedupeBy<T>(rows: T[], signature: (row: T) => string): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = signature(row);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const halt_blocks_enter = dedupeBy(haltEnter, (r) =>
  JSON.stringify([r.action, r.halted, r.expected_blocks]),
);
const pool_count_blocks_enter = dedupeBy(poolCount, (r) =>
  r.action === "ENTER"
    ? JSON.stringify([r.action, r.pool_present, r.open_in_pool, r.max_per_pool, r.expected_blocks])
    : JSON.stringify([r.action, r.expected_blocks]),
);
const halt_armedRows = dedupeBy(haltArmed, (r) =>
  JSON.stringify([r.rolling_neg, r.rolling_mag_c, r.threshold_mag_c, r.expected_halts]),
);
const halt_armed_since = dedupeBy(haltArmedSince, (r) =>
  JSON.stringify([r.closes, r.window, r.threshold_cents, r.since_closed_at_ms, r.expected_halts]),
);
const rwa_market_hours = dedupeBy(rwaHours, (r) =>
  JSON.stringify([
    r.market_open,
    r.enabled,
    r.is_rwa,
    r.has_open_position,
    r.expected_block_enter,
    r.expected_exit,
  ]),
);
const volume_auth_fee_ceiling = dedupeBy(feeCeiling, (r) =>
  JSON.stringify([r.has_config, r.base_bps, r.dynamic_bps, r.expected_ceiling_bps]),
);
const volume_auth_fee_outlier = dedupeBy(feeOutlier, (r) =>
  r.measured
    ? JSON.stringify([true, r.fee_bps, r.has_config, r.base_bps, r.dynamic_bps, r.expected_outlier])
    : JSON.stringify([false, r.expected_outlier]),
);
const resolve_probe_aux = dedupeBy(probeAux, (r) =>
  JSON.stringify([r.probes, r.floor, r.expected_chunk]),
);
const settlement_retry_state = dedupeBy(retryState, (r) =>
  JSON.stringify([
    r.prepared_no_sig,
    r.transient,
    r.expired,
    r.blockhash_expired_confirmed,
    r.expected_state,
  ]),
);

const fixture = {
  halt_blocks_enter,
  pool_count_blocks_enter,
  halt_armed: halt_armedRows,
  halt_armed_since,
  rwa_market_hours,
  volume_auth_fee_ceiling,
  volume_auth_fee_outlier,
  resolve_probe_aux,
  settlement_retry_state,
};

writeFileSync(FIXTURE_PATH, `${JSON.stringify(fixture, null, 2)}\n`);
const total =
  halt_blocks_enter.length +
  pool_count_blocks_enter.length +
  halt_armedRows.length +
  halt_armed_since.length +
  rwa_market_hours.length +
  volume_auth_fee_ceiling.length +
  volume_auth_fee_outlier.length +
  resolve_probe_aux.length +
  settlement_retry_state.length;
process.stdout.write(
  `ops-market-guards fixture: ${total} rows (halt-enter=${halt_blocks_enter.length}, pool-count=${pool_count_blocks_enter.length}, halt-armed=${halt_armedRows.length}, halt-since=${halt_armed_since.length}, rwa=${rwa_market_hours.length}, fee-ceiling=${volume_auth_fee_ceiling.length}, fee-outlier=${volume_auth_fee_outlier.length}, probe-aux=${resolve_probe_aux.length}, retry-state=${settlement_retry_state.length})\n`,
);
