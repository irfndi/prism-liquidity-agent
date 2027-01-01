#!/usr/bin/env bun
/**
 * Test-only stand-in for `prism-blood-kernels serve` when the real binary is
 * unavailable (CI test shards carry no Blood toolchain). It answers the
 * Blood-primary families used by tests from their frozen integer laws
 * (`exit-ta-guards` / `ta_enter_blocked`, `policy-guards`, `shortfall`,
 * `volume-auth`, `bin-utilization`, `entry-band`, `runner-guards`, `sol-bid`,
 * `systemone`, `token2022`, `market-gate`, `downtrend-guard`, `wallet-reserve`,
 * `maker-unwind`, `strategy-guards`, `tx-priority`, `version-policy`,
 * `companion-guard`, `cooldown`, `low-yield`, `cooldown-win`, `fee-decay`,
 * `falling-knife`, `ta-profit-floor`, `market-stage`, `pool-score`,
 * `ticket-sizing`) over both single
 * and batch NDJSON lines, and rejects every other family (those stay behind the
 * opt-in worker flag in tests).
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { normalizeConfigLayersDocumentTs } from "../../engine/config-document.js";
import { readLedgerAuditDoc } from "../../scripts/blood/oracle-ledger-audit.js";
import { readForensicsLedgerDoc } from "../../scripts/blood/oracle-forensics-ledger.js";
import { readAuditReplayLedgerDoc } from "../../scripts/blood/oracle-audit-replay-ledger.js";
import { readPaperDriftLedgerDoc } from "../../scripts/blood/oracle-paper-drift-ledger.js";
import { readHarnessLedgerSnapshotDoc } from "../../scripts/blood/oracle-harness-ledger-snapshot.js";
import {
  readReportLatestSnapshotsDoc,
  readReportLedgerDoc,
  readReportSnapshotsDoc,
} from "../../scripts/blood/oracle-report-ledger.js";
import { readJupiterV2EvidenceDoc } from "../../scripts/blood/oracle-jupiter-v2-evidence.js";
import { readCalibrationHoldoutLedgerDoc } from "../../scripts/blood/oracle-calibration-holdout-ledger.js";
import { readPromotionReadinessLedgerDoc } from "../../scripts/blood/oracle-promotion-readiness-ledger.js";
import { readTaxExportLedgerDoc } from "../../scripts/blood/oracle-tax-export-ledger.js";
import type { JsonValue } from "../../engine/types.js";
import { oraclePrimaryKernelOutputText } from "../../scripts/blood/oracle-primary-kernels.js";
import {
  exitLadderWinnerFrozen,
  holdBiasInRangeNonUnderwaterFrozen,
  hotWindowExitCodeFrozen,
  ilDominanceFiresFrozen,
  lossCapBreachedFrozen,
  nextTrailingBreachCountFrozen,
  preCandidateRejectCodeFrozen,
  trailingConfirmFiresFrozen,
  yieldRegressionDecisionFrozen,
} from "../../scripts/blood/oracle-decide-guards.js";
import {
  consecLossOracle,
  confirmLossCapOracle,
  feeStarvedOracle,
  maxPositionAgeBreachedOracle,
  perTokenCapOracle,
  quoteImpactOracle,
  riskRewardOracle,
  severeLossCapOracle,
  singleSidedOorAboveOracle,
  singleSidedOorExitOracle,
  utcSessionWindowContainsOracle,
  watchdogCacheOracle,
  type ConsecLossCase,
  type ConfirmLossCapCase,
  type FeeStarvedCase,
  type MaxAgeCase,
  type PerTokenCapCase,
  type QuoteImpactCase,
  type RiskRewardCase,
  type SessionWindowCase,
  type SevereLossCapCase,
  type SingleSidedOorCase,
  type WatchdogCacheCase,
} from "../../scripts/blood/oracle-small-predicates.js";

interface TaEnterCase {
  name: string;
  enabled: boolean;
  known: boolean;
  extended_top: boolean;
  broken_support: boolean;
}

interface WalletReserveCase {
  name: string;
  portfolio_micro: number;
  loss_micro: number;
  drawdown_ppm: number;
  size_micro: number;
  exposure_micro: number;
  allocation_ppm: number;
  usd_micro: number;
  sol_price_micro: number;
  entry_size_micro: number;
  entry_sol_price_micro: number;
  sol_funded: boolean;
  pool_has_sol_leg: boolean;
  min_entry_lamports: number;
  wrap_lamports: number;
  free_sol_lamports: number;
  floor_micro: number;
  pool_count: number;
  max_per_pool: number;
  total_open: number;
  max_open: number;
  gate_mode: number;
}

interface ShortfallCase {
  name: string;
  spot_fixed: number;
  quoted_fixed: number;
  max_bps: number;
}

interface VolumeAuthCase {
  name: string;
  measured: boolean;
  auth_milli: number;
  floor_milli: number;
}

interface BinUtilizationCase {
  name: string;
  bin_known: boolean;
  active_count: number;
  total_bins: number;
  threshold_bps: number;
}

interface EntryBandCase {
  name: string;
  dip_offset: number;
  half_width: number;
}

interface RunnerProvenanceCase {
  name: string;
  mode_enabled: boolean;
  is_launch: boolean;
  in_launch_scan: boolean;
  runner: boolean;
}

interface SolBidLaneCase {
  name: string;
  enabled: boolean;
  paper: boolean;
}

interface CooldownCase {
  name: string;
  enabled?: boolean;
  density_known?: boolean;
  density_ppm?: number;
  oor_ms?: number;
  min_ms?: number;
  high_ppm?: number;
  low_ppm?: number;
  win_eligible?: boolean;
  win_reentry_cooldown_ms?: number;
  min_reentry_cooldown_ms?: number;
  is_oor?: boolean;
  consecutive_oor_exits?: number;
  repeat_ms?: number;
  max_exits?: number;
  merge_existing_until?: number;
  merge_candidate_until?: number;
  merge_existing_count?: number;
  merge_candidate_count?: number;
}

interface SystemOneFloorCase {
  name: string;
  min_samples: number;
  expected_floor: number;
}

interface SystemOnePromotionCase {
  name: string;
  total: number;
  high: number;
  low: number;
  min_samples: number;
  avg_lift: boolean;
  high_avg_pos: boolean;
  win_rate_nonneg: boolean;
  pf_lift: boolean;
  calibration: boolean;
  brier_beats: boolean;
  single_provider: boolean;
  expected_ready: boolean;
}

interface Token2022EntrySpec {
  kind: number;
  config_unsafe: boolean;
}

interface Token2022EntryCase extends Token2022EntrySpec {
  name: string;
  allow_transfer_fee: boolean;
}

interface Token2022TlvCase {
  name: string;
  entries?: Token2022EntrySpec[];
  allow_transfer_fee: boolean;
}

interface Token2022ScreenCase {
  name: string;
  decodable: boolean;
  entries?: Token2022EntrySpec[];
  allow_transfer_fee: boolean;
}

interface MakerUnwindCase {
  name: string;
  oor_code: number;
  active_bin_id: number;
  bin_step: number;
  has_token_x: boolean;
  is_quote_stable_or_sol_x: boolean;
  position_size_micro: number;
  unrealized_pnl_bps: number;
  recent_drift_bps: number;
  estimated_taker_impact_bps: number;
  base_fee_rate_bps: number;
  relist_gas_cost_micro: number;
  started_known: boolean;
  unwind_started_at_ms: number;
  now_ms: number;
  loss_cap_breached: boolean;
  enabled: boolean;
  width_bins: number;
  min_offset_bins: number;
  max_timeout_ms: number;
  max_loss_bps: number;
  min_expected_save_bps: number;
  max_downtrend_bps: number;
}

interface StrategyGuardCase {
  name: string;
  neg?: boolean;
  mag?: number;
  floor_mag?: number;
  provenance?: string;
  paper?: boolean;
  onchain?: boolean;
  datapi?: boolean;
}

interface TxPriorityCase {
  name: string;
  cu_limit: number;
  max_fee: number;
  requested: number;
}

interface VersionPolicyActionCase {
  name: string;
  action_code: number;
  blocks_enter: boolean;
}

interface VersionPolicyStateCase {
  name: string;
  enabled: boolean;
  override_flag: boolean;
  valid: boolean;
  fresh: boolean;
  verified: boolean;
  in_grace: boolean;
  version_below: boolean;
}

interface CompanionGuardCase {
  name: string;
  chat_allowlisted: boolean;
  command_code: number;
  mutations_enabled: boolean;
  sensitive_key: boolean;
  confirmed: boolean;
  now_ms: number;
  expires_at_ms: number;
  ttl_ms: number;
}

interface ClmmPaperRayCandidateCase {
  name: string;
  is_venue: boolean;
  price_pos: boolean;
  tick_pos: boolean;
  fee_rate_pos: boolean;
  volume_pos: boolean;
  fee_apr_known: boolean;
  age_known: boolean;
  tvl: number;
  fee_apr: number;
  age: number;
  tvl_floor: number;
  fee_apr_floor: number;
  age_floor: number;
}

interface ClmmPaperOrcaCandidateCase extends ClmmPaperRayCandidateCase {
  tick_known: boolean;
  decimals_known: boolean;
  liq_pos: boolean;
  safe: boolean;
}

interface ClmmPaperDlmmProCandidateCase {
  name: string;
  is_venue: boolean;
  price_pos: boolean;
  tick_pos: boolean;
  tick_int: boolean;
  decimals_known: boolean;
  schedule_known: boolean;
  is_active: boolean;
  eligible: boolean;
  activation_known: boolean;
  breaker_clear: boolean;
  actions_clear: boolean;
  safe: boolean;
  tvl_known: boolean;
  volume_pos: boolean;
  fee_apr_known: boolean;
  age_known: boolean;
  sol_quote: boolean;
  sol_quote_only: boolean;
  volume30m_known: boolean;
  fee_tvl30m_known: boolean;
  fee_tvl1h_known: boolean;
  base_fee_known: boolean;
  launchpad_present: boolean;
  require_launchpad: boolean;
  has_fee_scheduler: boolean;
  require_fee_scheduler: boolean;
  tvl_cents: number;
  fee_apr_hundredths: number;
  age_seconds: number;
  volume30m_cents: number;
  fee_tvl30m_ppm: number;
  fee_tvl1h_ppm: number;
  base_fee_ppm: number;
  now_ms: number;
  activation_ms: number;
  min_tvl_cents: number;
  min_fee_apr_hundredths: number;
  min_pool_age_seconds: number;
  max_pool_age_seconds: number;
  min_volume30m_cents: number;
  min_fee_tvl30m_ppm: number;
  min_fee_tvl1h_ppm: number;
  min_base_fee_ppm: number;
}

interface ClmmPaperMaxHoldCase {
  name: string;
  age_ms: number;
  max_hold_ms: number;
}

interface ClmmPaperDoc {
  raydium_candidates?: ClmmPaperRayCandidateCase[];
  orca_candidates?: ClmmPaperOrcaCandidateCase[];
  dlmm_pro_candidates?: ClmmPaperDlmmProCandidateCase[];
  dlmm_pro_max_holds?: ClmmPaperMaxHoldCase[];
}

interface ServeRequest {
  id?: string;
  family?: string;
  args?: string;
  batch?: Array<{ family?: string; args?: string }>;
}

interface ServeResult {
  family: string;
  ok: boolean;
  result?: string;
  error?: { code: string; message: string };
}

function parseArgs<T>(rawArgs: string | undefined): T {
  // SAFETY: test-only serve shim; the caller's request document is the repo's own fixture.
  return JSON.parse(rawArgs ?? "{}") as T;
}

function shortfallRow(c: ShortfallCase) {
  const spot = BigInt(c.spot_fixed);
  const quoted = BigInt(c.quoted_fixed);
  const maxBps = BigInt(c.max_bps);
  return {
    name: c.name,
    blocked: spot !== 0n && quoted < spot && maxBps * spot < (spot - quoted) * 10_000n,
  };
}

interface PolicyGuardArgs {
  cooldown_floor?: Array<{ name: string; trigger_ms: number; min_reentry_ms: number }>;
  depth_cap?: Array<{
    name: string;
    raw_cents: number;
    depth_cents: number;
    cap_bps: number;
  }>;
  entry_range?: Array<{
    name: string;
    mode: number;
    active_bin: number;
    lower_bin: number;
    upper_bin: number;
  }>;
  lane_cap?: Array<{ name: string; open_count: number; lane_cap: number }>;
  supervised_hold?: Array<{
    name: string;
    mode: string;
    approved_applied: boolean;
    action: string;
  }>;
  rebalance_direction?: Array<{ name: string; direction: string; delta_bins: number }>;
  redistribution_due?: Array<{
    name: string;
    active_bin: number;
    anchor_bin: number;
    lower_bin: number;
    upper_bin: number;
    trigger_bins: number;
  }>;
}

function policyGuardRows(args: PolicyGuardArgs): unknown[] {
  const cooldownFloor = (args.cooldown_floor ?? []).map((c) => ({
    family: "cooldown_floor",
    name: c.name,
    ms: Math.max(c.trigger_ms, c.min_reentry_ms),
  }));
  const depthCap = (args.depth_cap ?? []).map((c) => {
    const share =
      c.cap_bps === 0 || c.depth_cents === 0
        ? c.raw_cents
        : Math.floor((c.depth_cents * c.cap_bps) / 10_000);
    return {
      family: "depth_cap",
      name: c.name,
      cents: Math.min(c.raw_cents, share),
    };
  });
  const entryRange = (args.entry_range ?? []).map((c) => ({
    family: "entry_range",
    name: c.name,
    ok:
      c.mode === 1
        ? c.upper_bin < c.active_bin
        : c.mode === 2
          ? c.active_bin < c.lower_bin
          : c.mode === 3
            ? c.lower_bin < c.active_bin
            : c.mode === 4
              ? c.active_bin < c.upper_bin
              : c.lower_bin < c.active_bin && c.active_bin < c.upper_bin,
  }));
  const laneCap = (args.lane_cap ?? []).map((c) => ({
    family: "lane_cap",
    name: c.name,
    allows: c.lane_cap <= 0 || c.open_count < c.lane_cap,
  }));
  const supervisedHold = (args.supervised_hold ?? []).map((c) => ({
    family: "supervised_hold",
    name: c.name,
    holds:
      c.mode === "supervised" &&
      !c.approved_applied &&
      (c.action === "ENTER" || c.action === "REBALANCE"),
  }));
  const rebalanceDirection = (args.rebalance_direction ?? []).map((c) => ({
    family: "rebalance_direction",
    name: c.name,
    ok:
      c.direction === "up" ? c.delta_bins >= 0 : c.direction === "down" ? c.delta_bins <= 0 : true,
  }));
  const redistributionDue = (args.redistribution_due ?? []).map((c) => ({
    family: "redistribution_due",
    name: c.name,
    due:
      c.trigger_bins > 0 &&
      c.lower_bin <= c.active_bin &&
      c.active_bin <= c.upper_bin &&
      Math.abs(c.active_bin - c.anchor_bin) >= c.trigger_bins,
  }));
  return [
    ...cooldownFloor,
    ...depthCap,
    ...laneCap,
    ...supervisedHold,
    ...rebalanceDirection,
    ...redistributionDue,
    ...entryRange,
  ];
}

function policyGuardAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<PolicyGuardArgs>(rawArgs);
  return { family, ok: true, result: JSON.stringify(policyGuardRows(args)) };
}

interface ExitTaGuardArgs {
  exit_order?: Array<{ name: string; tp_hit: boolean; ta_hit: boolean; loss_hit: boolean }>;
  capital_exit?: Array<{ name: string; danger: boolean; confidence_pct: number }>;
  loss_magnitude?: Array<{
    name: string;
    pnl_neg: boolean;
    pnl_mag_cents: number;
    floor_mag_cents: number;
  }>;
  dust_exit?: Array<{ name: string; dust_cents: number; mark_cents: number }>;
  ta_exhausted?: Array<{
    name: string;
    rsi_overbought: boolean;
    above_bb_upper: boolean;
    macd_first_green: boolean;
  }>;
  ta_enter_blocked?: TaEnterCase[];
  ta_income?: Array<{
    name: string;
    mark_c: number;
    fees_c: number;
    rewards_c: number;
    pending_fees_c: number;
    pending_rewards_c: number;
  }>;
  ta_outgo?: Array<{ name: string; deposit_c: number; rebalance_c: number; close_c: number }>;
  ta_pnl?: Array<{
    name: string;
    mark_c: number;
    fees_c: number;
    rewards_c: number;
    pending_fees_c: number;
    pending_rewards_c: number;
    deposit_c: number;
    rebalance_c: number;
    close_c: number;
  }>;
  ta_known?: Array<{
    name: string;
    mark_known: boolean;
    pending_known: boolean;
    overhead_known: boolean;
    net_known: boolean;
  }>;
  ta_label?: Array<{ name: string; loss_c: number; known: boolean }>;
  ta_nonnegative?: Array<{ name: string; known: boolean; loss_c: number }>;
  ta_pnl_gate?: Array<{ name: string; known: boolean; loss_c: number }>;
  ta_hold_ok?: Array<{ name: string; age_ms: number; min_hold_ms: number }>;
  ta_rsi_trips?: Array<{ name: string; rsi: number; threshold: number }>;
  ta_vote?: Array<{
    name: string;
    enabled: boolean;
    hold_ok: boolean;
    confluent: boolean;
    pnl_ok: boolean;
  }>;
  ta_maturity_rt?: Array<{
    name: string;
    accrued_c: number;
    roundtrip_c: number;
    age_h: number;
    fallback_h: number;
  }>;
  ta_maturity_dynamic?: Array<{
    name: string;
    accrued_c: number;
    roundtrip_c: number;
    age_h: number;
    fallback_h: number;
  }>;
  ta_maturity_ge?: Array<{
    name: string;
    covered: boolean;
    accrued_c: number;
    roundtrip_c: number;
    age_h: number;
    fallback_h: number;
    static_h: number;
  }>;
  ta_maturity_h?: Array<{
    name: string;
    floor_on: boolean;
    accrued_c: number;
    roundtrip_c: number;
    age_h: number;
    fallback_h: number;
    static_h: number;
  }>;
  ta_signed_loss?: Array<{ name: string; net_neg: boolean; net_mag_c: number }>;
  ta_pnl_gate_min?: Array<{
    name: string;
    known: boolean;
    net_neg: boolean;
    net_mag_c: number;
    min_buffer_c: number;
  }>;
}

function taRoundDiv(num: number, den: number): number {
  return den === 0 ? 0 : Math.floor((num + Math.floor(den / 2)) / den);
}

function taMaturityRt(
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
): number {
  return roundtripC === 0 ? fallbackH : taRoundDiv(roundtripC * ageH, accruedC);
}

function taMaturityDynamic(
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
): number {
  return ageH === 0 ? fallbackH : taMaturityRt(accruedC, roundtripC, ageH, fallbackH);
}

function taMaturityGe(
  covered: boolean,
  accruedC: number,
  roundtripC: number,
  ageH: number,
  fallbackH: number,
  staticH: number,
): number {
  const dynamicH = taMaturityDynamic(accruedC, roundtripC, ageH, fallbackH);
  return covered ? Math.max(staticH, dynamicH) : Math.max(staticH, fallbackH);
}

function taSignedLoss(netNeg: boolean, netMag: number): number {
  return netNeg && 0 < netMag ? netMag : 0;
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors every exit-ta-guards section.
function taEnterAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<ExitTaGuardArgs>(rawArgs);
  const rows = [
    ...(args.exit_order ?? []).map((c) => ({
      family: "exit_order",
      name: c.name,
      code: c.tp_hit ? 1 : c.ta_hit ? 2 : c.loss_hit ? 3 : 0,
    })),
    ...(args.capital_exit ?? []).map((c) => ({
      family: "capital_exit",
      name: c.name,
      fires: c.danger,
    })),
    ...(args.loss_magnitude ?? []).map((c) => ({
      family: "loss_magnitude",
      name: c.name,
      fires: c.pnl_neg && c.floor_mag_cents <= c.pnl_mag_cents,
    })),
    ...(args.dust_exit ?? []).map((c) => ({
      family: "dust_exit",
      name: c.name,
      fires: 0 < c.dust_cents && c.mark_cents < c.dust_cents,
    })),
    ...(args.ta_exhausted ?? []).map((c) => ({
      family: "ta_exhausted",
      name: c.name,
      fires: c.rsi_overbought && (c.above_bb_upper || c.macd_first_green),
    })),
    ...(args.ta_enter_blocked ?? []).map((c) => ({
      family: "ta_enter_blocked",
      name: c.name,
      blocks: c.enabled && c.known && (c.extended_top || c.broken_support),
    })),
    ...(args.ta_income ?? []).map((c) => ({
      family: "ta_income",
      name: c.name,
      income_c: c.mark_c + c.fees_c + c.rewards_c + (c.pending_fees_c + c.pending_rewards_c),
    })),
    ...(args.ta_outgo ?? []).map((c) => ({
      family: "ta_outgo",
      name: c.name,
      outgo_c: c.deposit_c + (c.rebalance_c + c.close_c),
    })),
    ...(args.ta_pnl ?? []).map((c) => {
      const income = c.mark_c + c.fees_c + c.rewards_c + (c.pending_fees_c + c.pending_rewards_c);
      const outgo = c.deposit_c + (c.rebalance_c + c.close_c);
      return {
        family: "ta_pnl",
        name: c.name,
        gain_c: income > outgo ? income - outgo : 0,
        loss_c: outgo > income ? outgo - income : 0,
      };
    }),
    ...(args.ta_known ?? []).map((c) => ({
      family: "ta_known",
      name: c.name,
      known: c.mark_known && c.pending_known && c.overhead_known && c.net_known,
    })),
    ...(args.ta_label ?? []).map((c) => ({
      family: "ta_label",
      name: c.name,
      label: !c.known ? 0 : c.loss_c === 0 ? 2 : 1,
    })),
    ...(args.ta_nonnegative ?? []).map((c) => ({
      family: "ta_nonnegative",
      name: c.name,
      nonnegative: c.known && c.loss_c === 0,
    })),
    ...(args.ta_pnl_gate ?? []).map((c) => ({
      family: "ta_pnl_gate",
      name: c.name,
      passes: c.known && c.loss_c === 0,
    })),
    ...(args.ta_hold_ok ?? []).map((c) => ({
      family: "ta_hold_ok",
      name: c.name,
      ok: c.min_hold_ms <= c.age_ms,
    })),
    ...(args.ta_rsi_trips ?? []).map((c) => ({
      family: "ta_rsi_trips",
      name: c.name,
      trips: c.threshold < c.rsi,
    })),
    ...(args.ta_vote ?? []).map((c) => ({
      family: "ta_vote",
      name: c.name,
      votes: c.enabled && c.hold_ok && c.confluent && c.pnl_ok,
    })),
    ...(args.ta_maturity_rt ?? []).map((c) => ({
      family: "ta_maturity_rt",
      name: c.name,
      hours: taMaturityRt(c.accrued_c, c.roundtrip_c, c.age_h, c.fallback_h),
    })),
    ...(args.ta_maturity_dynamic ?? []).map((c) => ({
      family: "ta_maturity_dynamic",
      name: c.name,
      hours: taMaturityDynamic(c.accrued_c, c.roundtrip_c, c.age_h, c.fallback_h),
    })),
    ...(args.ta_maturity_ge ?? []).map((c) => ({
      family: "ta_maturity_ge",
      name: c.name,
      hours: taMaturityGe(c.covered, c.accrued_c, c.roundtrip_c, c.age_h, c.fallback_h, c.static_h),
    })),
    ...(args.ta_maturity_h ?? []).map((c) => ({
      family: "ta_maturity_h",
      name: c.name,
      hours: c.floor_on
        ? taMaturityGe(
            c.roundtrip_c <= c.accrued_c,
            c.accrued_c,
            c.roundtrip_c,
            c.age_h,
            c.fallback_h,
            c.static_h,
          )
        : c.static_h,
    })),
    ...(args.ta_signed_loss ?? []).map((c) => ({
      family: "ta_signed_loss",
      name: c.name,
      loss_c: taSignedLoss(c.net_neg, c.net_mag_c),
    })),
    ...(args.ta_pnl_gate_min ?? []).map((c) => ({
      family: "ta_pnl_gate_min",
      name: c.name,
      passes:
        c.known && taSignedLoss(c.net_neg, c.net_mag_c) === 0 && c.min_buffer_c <= c.net_mag_c,
    })),
  ];
  return { family, ok: true, result: JSON.stringify(rows) };
}

const PPM = 1_000_000n;
const LAMPORTS_PER_SOL = 1_000_000_000n;

function shareExceeds(share: bigint, whole: bigint, ppm: bigint): boolean {
  const q = whole / PPM;
  const r = whole % PPM;
  return share > q * ppm + (r * ppm) / PPM;
}

function scaledPctMicro(amount: bigint, ppm: bigint): bigint {
  const q = amount / PPM;
  const r = amount % PPM;
  return q * ppm + (r * ppm) / PPM;
}

function allocHeadroom(cap: bigint, exposure: bigint): bigint {
  return cap > exposure ? cap - exposure : 0n;
}

function usdToLamportsMicro(usd: bigint, sol: bigint): bigint {
  if (usd === 0n || sol === 0n) return 0n;
  const scaled = usd * LAMPORTS_PER_SOL;
  return (scaled + sol - 1n) / sol;
}

function entryLegUsdMicro(size: bigint, flags: number): bigint {
  if ((flags & 1) === 1) return (size * 101n + 50n) / 100n;
  if ((flags & 2) === 2) return (size * 505n + 500n) / 1000n;
  return 0n;
}

function walletReserveRows(cases: WalletReserveCase[]) {
  // oxlint-disable-next-line complexity -- test shim mirrors the wallet-reserve kernel row projection.
  return cases.map((c) => {
    const portfolio = BigInt(c.portfolio_micro);
    const loss = BigInt(c.loss_micro);
    const size = BigInt(c.size_micro);
    const exposure = BigInt(c.exposure_micro);
    const allocationPpm = BigInt(c.allocation_ppm);
    const drawdownPpm = BigInt(c.drawdown_ppm);
    const usd = BigInt(c.usd_micro);
    const sol = BigInt(c.sol_price_micro);
    const entrySize = BigInt(c.entry_size_micro);
    const entrySol = BigInt(c.entry_sol_price_micro);
    const minEntry = BigInt(c.min_entry_lamports);
    const wrap = BigInt(c.wrap_lamports);
    const freeSol = BigInt(c.free_sol_lamports);
    const floor = BigInt(c.floor_micro);
    const flags = (c.sol_funded ? 1 : 0) + (c.pool_has_sol_leg ? 2 : 0);

    const drawdownBlocks =
      portfolio > 0n && loss > 0n && drawdownPpm > 0n && shareExceeds(loss, portfolio, drawdownPpm);
    const withinCap = !shareExceeds(size + exposure, portfolio, allocationPpm);
    const cap = scaledPctMicro(portfolio, allocationPpm);
    const headroom = allocHeadroom(cap, exposure);
    const lamports = usdToLamportsMicro(usd, sol);
    const leg = entryLegUsdMicro(entrySize, flags);
    const entryLamports =
      minEntry + usdToLamportsMicro(leg, entrySol) + ((flags & 2) === 2 ? wrap : 0n);
    const entryFits = entryLamports <= freeSol;
    const finiteOk = c.gate_mode === 1;
    const countRejects = c.max_per_pool <= c.pool_count || c.max_open <= c.total_open;
    const adjustedRaw = size < headroom ? size : headroom;
    const allocOk = !countRejects && finiteOk && adjustedRaw > 0n;
    const allocAdjusted = allocOk ? adjustedRaw : 0n;

    let sizeVerdict = 0;
    if (c.gate_mode === 0) sizeVerdict = 0;
    else if (size === 0n) sizeVerdict = 2;
    else if (size < floor) sizeVerdict = 2;
    else if (c.gate_mode !== 1) sizeVerdict = 2;
    else if (!shareExceeds(size + exposure, portfolio, allocationPpm)) sizeVerdict = 0;
    else if (headroom === 0n || headroom < floor) sizeVerdict = 2;
    else sizeVerdict = 1;
    const sizeAdjusted =
      sizeVerdict === 0
        ? size
        : sizeVerdict === 1
          ? allocHeadroom(scaledPctMicro(portfolio, allocationPpm), exposure)
          : 0n;

    return {
      name: c.name,
      drawdown_blocks: drawdownBlocks,
      within_cap: withinCap,
      cap_micro: Number(cap),
      headroom_micro: Number(headroom),
      lamports: lamports.toString(),
      entry_lamports: entryLamports.toString(),
      entry_fits: entryFits,
      alloc_ok: allocOk,
      alloc_adjusted_micro: Number(allocAdjusted),
      size_verdict: sizeVerdict,
      size_adjusted_micro: Number(sizeAdjusted),
    };
  });
}

function walletReserveAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: WalletReserveCase[] }>(rawArgs);
  return { family, ok: true, result: JSON.stringify(walletReserveRows(args.cases ?? [])) };
}

function shortfallAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: ShortfallCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map(shortfallRow);
  return { family, ok: true, result: JSON.stringify(rows) };
}

function volumeAuthAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: VolumeAuthCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map((c) => ({
    name: c.name,
    passes: c.measured && c.auth_milli >= c.floor_milli,
    fires: c.measured && c.auth_milli < c.floor_milli,
  }));
  return { family, ok: true, result: JSON.stringify(rows) };
}

function binUtilizationAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: BinUtilizationCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map((c) => ({
    name: c.name,
    below:
      c.bin_known && c.total_bins > 0 && c.active_count * 10_000 < c.threshold_bps * c.total_bins,
    above:
      c.bin_known && c.total_bins > 0 && c.active_count * 10_000 > c.threshold_bps * c.total_bins,
  }));
  return { family, ok: true, result: JSON.stringify(rows) };
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen entry-band kernels.
function entryBandAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    cases?: EntryBandCase[];
    funded_bounds?: Array<{
      name: string;
      mode: number;
      forced: boolean;
      lower: number;
      upper: number;
      active: number;
    }>;
    oor_side?: Array<{ name: string; lower: number; upper: number; active: number }>;
  }>(rawArgs);
  const rows: unknown[] = (args.cases ?? []).map((c) => ({
    family: "band",
    name: c.name,
    fits:
      Number.isFinite(c.dip_offset) && Number.isFinite(c.half_width)
        ? -c.dip_offset - Math.floor(c.half_width) >= 2
        : false,
  }));
  for (const c of args.funded_bounds ?? []) {
    let lower = c.lower;
    let upper = c.upper;
    if (c.mode === 2) {
      lower = c.forced
        ? c.lower <= c.active
          ? c.active + 2
          : c.lower
        : Math.max(c.lower, c.active);
    } else if (c.mode === 1) {
      upper = c.forced
        ? c.active <= c.upper
          ? c.active - 2
          : c.upper
        : Math.min(c.upper, c.active);
    }
    const ok = c.lower <= c.upper && lower <= upper;
    rows.push({
      family: "funded_bounds",
      name: c.name,
      ok,
      lower: ok ? lower : null,
      upper: ok ? upper : null,
    });
  }
  for (const c of args.oor_side ?? []) {
    rows.push({
      family: "oor_side",
      name: c.name,
      side: c.active > c.upper ? "above" : c.active < c.lower ? "below" : null,
    });
  }
  return { family, ok: true, result: JSON.stringify(rows) };
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen runner-guard kernels.
function runnerGuardsAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    runner_provenance?: RunnerProvenanceCase[];
    scale_in_band?: Array<{
      name: string;
      lower_bin: number;
      upper_bin: number;
      active_bin: number;
    }>;
    scale_in_topup?: Array<{ name: string; side: number; top_cents: number }>;
    net_bleed_range?: Array<{
      name: string;
      active_bin: number;
      lower_bin: number;
      upper_bin: number;
    }>;
  }>(rawArgs);
  const rows: unknown[] = (args.runner_provenance ?? []).map((c) => ({
    family: "runner_provenance",
    name: c.name,
    provenance:
      c.mode_enabled === true &&
      c.is_launch === true &&
      (c.in_launch_scan === true || c.runner === true),
  }));
  for (const c of args.scale_in_band ?? []) {
    rows.push({
      family: "scale_in_band",
      name: c.name,
      side: c.upper_bin <= c.active_bin ? 0 : c.active_bin < c.lower_bin ? 1 : 2,
    });
  }
  for (const c of args.scale_in_topup ?? []) {
    rows.push({
      family: "scale_in_topup",
      name: c.name,
      x_cents: c.side === 0 ? 0 : c.side === 1 ? c.top_cents : Math.floor(c.top_cents / 2),
      y_cents:
        c.side === 0 ? c.top_cents : c.side === 1 ? 0 : c.top_cents - Math.floor(c.top_cents / 2),
    });
  }
  for (const c of args.net_bleed_range ?? []) {
    rows.push({
      family: "net_bleed_range",
      name: c.name,
      in_range: c.lower_bin <= c.active_bin && c.active_bin <= c.upper_bin,
    });
  }
  return { family, ok: true, result: JSON.stringify(rows) };
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen sol-bid kernels.
function solBidAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    lane?: SolBidLaneCase[];
    width?: Array<{ name: string; required: number; max_width: number }>;
    entry?: Array<{
      name: string;
      research_active: boolean;
      band_ok: boolean;
    }>;
    fill?: Array<{
      name: string;
      in_band: boolean;
      fees_positive: boolean;
      observed: boolean;
    }>;
  }>(rawArgs);
  const rows: unknown[] = (args.lane ?? []).map((c) => ({
    family: "sol_bid_paper_runs",
    name: c.name,
    verdict: c.enabled === true && c.paper === true,
  }));
  for (const c of args.width ?? []) {
    rows.push({
      family: "sol_bid_width",
      name: c.name,
      verdict: c.required > 0 && c.required <= c.max_width,
    });
  }
  for (const c of args.entry ?? []) {
    rows.push({
      family: "sol_bid_entry",
      name: c.name,
      verdict: !c.research_active || c.band_ok,
    });
  }
  for (const c of args.fill ?? []) {
    rows.push({
      family: "sol_bid_fill",
      name: c.name,
      verdict: c.in_band || c.fees_positive || c.observed,
    });
  }
  return { family, ok: true, result: JSON.stringify(rows) };
}

function systemOneAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    floor?: SystemOneFloorCase[];
    promotion?: SystemOnePromotionCase[];
  }>(rawArgs);
  const cohortFloor = (minSamples: number): number =>
    Math.max(10, Math.floor((minSamples + 1) / 2));
  const rows = [
    ...(args.floor ?? []).map((c) => ({
      family: "systemone_floor",
      name: c.name,
      verdict: cohortFloor(c.min_samples),
    })),
    ...(args.promotion ?? []).map((c) => ({
      family: "systemone_promotion",
      name: c.name,
      verdict:
        c.min_samples <= c.total &&
        cohortFloor(c.min_samples) <= c.high &&
        cohortFloor(c.min_samples) <= c.low &&
        c.avg_lift &&
        c.high_avg_pos &&
        c.win_rate_nonneg &&
        c.pf_lift &&
        c.calibration &&
        c.brier_beats &&
        c.single_provider,
    })),
  ];
  return { family, ok: true, result: JSON.stringify(rows) };
}

/* oxlint-disable complexity -- test shim mirrors the clmm-paper admission conjunctions. */
function clmmPaperAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<ClmmPaperDoc>(rawArgs);
  const rayRows = (args.raydium_candidates ?? []).map((c) => ({
    family: "raydium_candidates",
    name: c.name,
    verdict:
      c.is_venue &&
      c.price_pos &&
      c.tick_pos &&
      c.fee_rate_pos &&
      c.volume_pos &&
      c.fee_apr_known &&
      c.age_known &&
      c.tvl_floor <= c.tvl &&
      c.fee_apr_floor <= c.fee_apr &&
      c.age_floor <= c.age,
  }));
  const orcaRows = (args.orca_candidates ?? []).map((c) => ({
    family: "orca_candidates",
    name: c.name,
    verdict:
      c.is_venue &&
      c.price_pos &&
      c.tick_pos &&
      c.fee_rate_pos &&
      c.volume_pos &&
      c.fee_apr_known &&
      c.age_known &&
      c.tick_known &&
      c.decimals_known &&
      c.liq_pos &&
      c.safe &&
      c.tvl_floor <= c.tvl &&
      c.fee_apr_floor <= c.fee_apr &&
      c.age_floor <= c.age,
  }));
  const dlmmRows = (args.dlmm_pro_candidates ?? []).map((c) => ({
    family: "dlmm_pro_candidates",
    name: c.name,
    verdict:
      c.is_venue &&
      c.price_pos &&
      c.tick_pos &&
      c.tick_int &&
      c.decimals_known &&
      c.schedule_known &&
      c.is_active &&
      c.eligible &&
      c.activation_known &&
      c.activation_ms <= c.now_ms &&
      c.breaker_clear &&
      c.actions_clear &&
      c.safe &&
      c.tvl_known &&
      c.volume_pos &&
      c.fee_apr_known &&
      c.age_known &&
      c.min_tvl_cents <= c.tvl_cents &&
      c.min_fee_apr_hundredths <= c.fee_apr_hundredths &&
      c.min_pool_age_seconds <= c.age_seconds &&
      (c.max_pool_age_seconds === 0 || c.age_seconds <= c.max_pool_age_seconds) &&
      (!c.sol_quote_only || c.sol_quote) &&
      (c.min_volume30m_cents === 0 ||
        (c.volume30m_known && c.min_volume30m_cents <= c.volume30m_cents)) &&
      (c.min_fee_tvl30m_ppm === 0 ||
        (c.fee_tvl30m_known && c.min_fee_tvl30m_ppm <= c.fee_tvl30m_ppm)) &&
      (c.min_fee_tvl1h_ppm === 0 ||
        (c.fee_tvl1h_known && c.min_fee_tvl1h_ppm <= c.fee_tvl1h_ppm)) &&
      (c.min_base_fee_ppm === 0 || (c.base_fee_known && c.min_base_fee_ppm <= c.base_fee_ppm)) &&
      (!c.require_launchpad || c.launchpad_present) &&
      (!c.require_fee_scheduler || c.has_fee_scheduler),
  }));
  const maxHoldRows = (args.dlmm_pro_max_holds ?? []).map((c) => ({
    family: "dlmm_pro_max_hold",
    name: c.name,
    verdict: c.max_hold_ms <= c.age_ms,
  }));
  return {
    family,
    ok: true,
    result: JSON.stringify([...rayRows, ...orcaRows, ...dlmmRows, ...maxHoldRows]),
  };
}
/* oxlint-enable complexity */

interface OpsMarketGuardShimDoc {
  halt_blocks_enter?: Array<{ name: string; action: string; halted: boolean }>;
  pool_count_blocks_enter?: Array<{
    name: string;
    action: string;
    pool_present: boolean;
    open_in_pool: number;
    max_per_pool: number;
  }>;
  halt_armed?: Array<{
    name: string;
    rolling_neg: boolean;
    rolling_mag_c: number;
    threshold_mag_c: number;
  }>;
  halt_armed_since?: Array<{
    name: string;
    has_post: boolean;
    rolling_neg: boolean;
    rolling_mag_c: number;
    threshold_mag_c: number;
  }>;
  rwa_market_hours?: Array<{
    name: string;
    enabled: boolean;
    is_rwa: boolean;
    market_open: boolean;
    has_open_position: boolean;
  }>;
  volume_auth_fee_ceiling?: Array<{
    name: string;
    has_config: boolean;
    base_bps: number;
    dynamic_bps: number;
  }>;
  volume_auth_fee_outlier?: Array<{
    name: string;
    measured: boolean;
    fee_bps: number;
    has_config: boolean;
    base_bps: number;
    dynamic_bps: number;
  }>;
  resolve_probe_aux?: Array<{
    name: string;
    probes: Array<{ chunk: number; outcome: number }>;
    floor: number | null;
  }>;
  settlement_retry_state?: Array<{
    name: string;
    prepared_no_sig: boolean;
    transient: boolean;
    expired: boolean;
    blockhash_expired_confirmed?: boolean;
  }>;
}

function opsFeeCeiling(hasConfig: boolean, baseBps: number, dynamicBps: number): number {
  if (!hasConfig) return 200;
  return Math.max(200, baseBps + dynamicBps + 100);
}

// oxlint-disable-next-line complexity -- test-only shim mirrors every ops-market-guards row shape.
function opsMarketGuardAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<OpsMarketGuardShimDoc>(rawArgs);
  const rows: unknown[] = [];
  for (const c of args.halt_blocks_enter ?? []) {
    rows.push({
      family: "halt_blocks_enter",
      name: c.name,
      blocks: c.action === "ENTER" && c.halted,
    });
  }
  for (const c of args.pool_count_blocks_enter ?? []) {
    rows.push({
      family: "pool_count_blocks_enter",
      name: c.name,
      blocks: c.action === "ENTER" && c.pool_present && c.max_per_pool <= c.open_in_pool,
    });
  }
  for (const c of args.halt_armed ?? []) {
    rows.push({
      family: "halt_armed",
      name: c.name,
      halts: c.rolling_neg && c.threshold_mag_c < c.rolling_mag_c,
    });
  }
  for (const c of args.halt_armed_since ?? []) {
    rows.push({
      family: "halt_armed_since",
      name: c.name,
      halts: c.has_post && c.rolling_neg && c.threshold_mag_c < c.rolling_mag_c,
    });
  }
  for (const c of args.rwa_market_hours ?? []) {
    const blockEnter = c.enabled && c.is_rwa && !c.market_open;
    rows.push({
      family: "rwa_market_hours",
      name: c.name,
      block_enter: blockEnter,
      exit: blockEnter && c.has_open_position,
    });
  }
  for (const c of args.volume_auth_fee_ceiling ?? []) {
    rows.push({
      family: "volume_auth_fee_ceiling",
      name: c.name,
      ceiling_bps: opsFeeCeiling(c.has_config, c.base_bps, c.dynamic_bps),
    });
  }
  for (const c of args.volume_auth_fee_outlier ?? []) {
    const ceiling = opsFeeCeiling(c.has_config, c.base_bps, c.dynamic_bps);
    rows.push({
      family: "volume_auth_fee_outlier",
      name: c.name,
      outlier: c.measured && (c.fee_bps < 2 || ceiling < c.fee_bps),
    });
  }
  for (const c of args.resolve_probe_aux ?? []) {
    let chosen = c.floor;
    for (const probe of c.probes) {
      if (probe.outcome === 2) {
        chosen = probe.chunk;
        break;
      }
      if (probe.outcome === 1) chosen = probe.chunk;
    }
    rows.push({ family: "resolve_probe_aux", name: c.name, chunk: chosen });
  }
  for (const c of args.settlement_retry_state ?? []) {
    const state = c.expired
      ? 0
      : c.prepared_no_sig
        ? 2
        : c.blockhash_expired_confirmed
          ? 3
          : c.transient
            ? 1
            : 0;
    rows.push({ family: "settlement_retry_state", name: c.name, state });
  }
  return { family, ok: true, result: JSON.stringify(rows) };
}

interface NormalBidAskShimCase {
  name: string;
  enabled: boolean;
  is_major: boolean;
  active_bin_id: number;
  bin_step_milli: number;
  dip_offset_pct_micros: number;
  half_width_bins: number;
  max_bins: number;
  min_band_bins: number;
  empty_margin_bins: number;
  dip_offset_bins: number;
}

function normalBidAskAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: NormalBidAskShimCase[] }>(rawArgs);
  // oxlint-disable-next-line complexity -- test-only shim mirrors the integer kernel laws.
  const rows = (args.cases ?? []).map((c) => {
    const eligible =
      c.enabled &&
      !c.is_major &&
      0 < c.bin_step_milli &&
      0 < c.half_width_bins &&
      2 <= c.max_bins &&
      1 <= c.min_band_bins &&
      c.dip_offset_pct_micros < 1_000_000 &&
      1 <= c.empty_margin_bins &&
      1 <= c.dip_offset_bins;
    if (!eligible) {
      return {
        name: c.name,
        eligible: false,
        lower_bin_id: null,
        upper_bin_id: null,
        band_bins: null,
        strategy_bidask: false,
        force_single_sided_y: false,
      };
    }
    const maxBand = c.max_bins > 0 ? c.max_bins - 1 : 0;
    const floor = Math.min(Math.max(1, c.min_band_bins), maxBand);
    const fullSpan = 2 * c.half_width_bins + 1;
    const dipTotal = c.empty_margin_bins + c.dip_offset_bins;
    const target = fullSpan > dipTotal ? fullSpan - dipTotal : 0;
    const band = Math.min(Math.max(target, floor), maxBand);
    const upper = c.active_bin_id - c.empty_margin_bins - c.dip_offset_bins;
    const lower = upper - band + 1;
    return {
      name: c.name,
      eligible: true,
      lower_bin_id: lower,
      upper_bin_id: upper,
      band_bins: band,
      strategy_bidask: true,
      force_single_sided_y: true,
    };
  });
  return { family, ok: true, result: JSON.stringify(rows) };
}

/** Frozen copy of the retired Token-2022 per-entry reject law. */
function token2022EntryRejects(kind: number, configUnsafe: boolean, allow: boolean): boolean {
  if (kind === 1) return configUnsafe && !allow;
  if (kind === 6 || kind === 26) return configUnsafe;
  if (kind === 9 || kind === 12 || kind === 14) return true;
  if (kind === 18 || kind === 19) return false;
  return true;
}

function token2022TlvRejects(entries: Token2022EntrySpec[], allow: boolean): boolean {
  return entries.some((entry) => token2022EntryRejects(entry.kind, entry.config_unsafe, allow));
}

function token2022Answer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    entries?: Token2022EntryCase[];
    tlv?: Token2022TlvCase[];
    screen?: Token2022ScreenCase[];
  }>(rawArgs);
  const entryRows = (args.entries ?? []).map((c) => ({
    family: "entry",
    name: c.name,
    verdict: token2022EntryRejects(c.kind, c.config_unsafe, c.allow_transfer_fee),
  }));
  const tlvRows = (args.tlv ?? []).map((c) => ({
    family: "tlv",
    name: c.name,
    verdict: token2022TlvRejects(c.entries ?? [], c.allow_transfer_fee),
  }));
  const screenRows = (args.screen ?? []).map((c) => ({
    family: "screen",
    name: c.name,
    verdict: c.decodable && !token2022TlvRejects(c.entries ?? [], c.allow_transfer_fee),
  }));
  return { family, ok: true, result: JSON.stringify([...entryRows, ...tlvRows, ...screenRows]) };
}

function makerUnwindForce(c: MakerUnwindCase, reason: number) {
  return {
    family: "verdict",
    name: c.name,
    action: 0,
    reason,
    lowerBinId: 0,
    upperBinId: 0,
    edgeBps: 0,
    timeoutAtMs: 0,
    remainingMs: 0,
  };
}

function makerUnwindConfigValid(c: MakerUnwindCase): boolean {
  return !(
    c.width_bins < 1 ||
    c.min_offset_bins < 1 ||
    c.max_timeout_ms < 1 ||
    c.min_expected_save_bps < 0
  );
}

function makerUnwindInputValid(c: MakerUnwindCase): boolean {
  return (
    c.oor_code >= 0 &&
    c.oor_code <= 3 &&
    c.bin_step >= 1 &&
    c.position_size_micro >= 1 &&
    (!c.started_known || c.unwind_started_at_ms <= c.now_ms)
  );
}

function makerUnwindValidationReason(c: MakerUnwindCase): number | null {
  const lossCap = c.loss_cap_breached || c.unrealized_pnl_bps <= c.max_loss_bps;
  if (lossCap) return 1;
  if (!makerUnwindConfigValid(c) || !makerUnwindInputValid(c)) return 9;
  return null;
}

function makerUnwindSafetyReason(c: MakerUnwindCase): number | null {
  if (c.started_known && c.now_ms - c.unwind_started_at_ms >= c.max_timeout_ms) return 2;
  if (!c.enabled) return 8;
  if (c.is_quote_stable_or_sol_x) return 4;
  if (!c.has_token_x) return 5;
  if (c.recent_drift_bps <= c.max_downtrend_bps) return 3;
  return null;
}

function makerUnwindPreReason(c: MakerUnwindCase): number | null {
  return makerUnwindValidationReason(c) ?? makerUnwindSafetyReason(c);
}

function makerUnwindHold(c: MakerUnwindCase) {
  return {
    family: "verdict",
    name: c.name,
    action: 2,
    reason: 0,
    lowerBinId: 0,
    upperBinId: 0,
    edgeBps: 0,
    timeoutAtMs: 0,
    remainingMs: c.max_timeout_ms - (c.now_ms - c.unwind_started_at_ms),
  };
}

function makerUnwindPlacement(c: MakerUnwindCase) {
  if (c.oor_code !== 0) return makerUnwindForce(c, 6);
  const size = BigInt(c.position_size_micro);
  const gasMicro = BigInt(c.relist_gas_cost_micro);
  const gasBps = gasMicro === 0n ? 0n : (gasMicro * 10_000n + size - 1n) / size;
  const edge = BigInt(c.estimated_taker_impact_bps) + BigInt(c.base_fee_rate_bps) - gasBps;
  if (edge < 0n || edge < BigInt(c.min_expected_save_bps)) return makerUnwindForce(c, 7);
  const lowerBinId = c.active_bin_id + c.min_offset_bins;
  const upperBinId = lowerBinId + c.width_bins - 1;
  const timeoutAtMs = c.now_ms + c.max_timeout_ms;
  if (lowerBinId <= c.active_bin_id || upperBinId < lowerBinId) return makerUnwindForce(c, 9);
  return {
    family: "verdict",
    name: c.name,
    action: 1,
    reason: 0,
    lowerBinId,
    upperBinId,
    edgeBps: Number(edge),
    timeoutAtMs,
    remainingMs: 0,
  };
}

function makerUnwindVerdict(c: MakerUnwindCase) {
  const forced = makerUnwindPreReason(c);
  if (forced !== null) return makerUnwindForce(c, forced);
  if (c.started_known) return makerUnwindHold(c);
  return makerUnwindPlacement(c);
}

function makerUnwindAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: MakerUnwindCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map(makerUnwindVerdict);
  return { family, ok: true, result: JSON.stringify(rows) };
}

function strategyGuardAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    drift?: StrategyGuardCase[];
    fee_known?: StrategyGuardCase[];
    accrual?: StrategyGuardCase[];
  }>(rawArgs);
  const rows = [
    ...(args.drift ?? []).map((c) => ({
      family: "drift_rejects",
      name: c.name,
      verdict: Boolean(c.neg) && (c.floor_mag ?? 0) < (c.mag ?? 0),
    })),
    ...(args.fee_known ?? []).map((c) => ({
      family: "fee_known",
      name: c.name,
      verdict: c.provenance === "datapi",
    })),
    ...(args.accrual ?? []).map((c) => ({
      family: "accrual_allowed",
      name: c.name,
      verdict: c.paper === true && c.onchain !== true && c.datapi === true,
    })),
  ];
  return { family, ok: true, result: JSON.stringify(rows) };
}

function txPriorityAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: TxPriorityCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map((c) => {
    const cu = BigInt(c.cu_limit);
    const maxFee = BigInt(c.max_fee);
    const requested = BigInt(c.requested);
    const allowed = cu === 0n ? 0n : (maxFee * 1_000_000n) / cu;
    const micro = cu === 0n ? 0n : requested < allowed ? requested : allowed;
    const lamports = cu === 0n ? 0n : (cu * micro) / 1_000_000n;
    return { name: c.name, micro_lamports: Number(micro), lamports: Number(lamports) };
  });
  return { family, ok: true, result: JSON.stringify(rows) };
}

function versionPolicyAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{
    blocks_action?: VersionPolicyActionCase[];
    blocks_enter?: VersionPolicyStateCase[];
  }>(rawArgs);
  const rows = [
    ...(args.blocks_action ?? []).map((c) => ({
      family: "blocks_action",
      name: c.name,
      verdict: c.action_code === 1 && c.blocks_enter,
    })),
    ...(args.blocks_enter ?? []).map((c) => ({
      family: "blocks_enter",
      name: c.name,
      verdict:
        c.enabled &&
        !c.override_flag &&
        c.valid &&
        c.fresh &&
        c.verified &&
        !c.in_grace &&
        c.version_below,
    })),
  ];
  return { family, ok: true, result: JSON.stringify(rows) };
}

/** Frozen copy of the retired companion command-guard decision table. */
// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen decision table.
function companionGuardVerdict(c: CompanionGuardCase): number {
  if (!c.chat_allowlisted) return 3;
  if (c.command_code >= 1 && c.command_code <= 8) return 0;
  if (!(c.command_code >= 9 && c.command_code <= 15)) return 7;
  if (!c.mutations_enabled) return 4;
  if (c.command_code === 15 && c.sensitive_key) return 5;
  if (c.command_code === 10 || c.command_code === 11 || c.command_code === 12) {
    if (c.ttl_ms <= 0 || c.now_ms > c.expires_at_ms) return 6;
    if (!c.confirmed) return 2;
  }
  return 1;
}

function companionGuardAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: CompanionGuardCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map((c) => ({
    name: c.name,
    verdict: companionGuardVerdict(c),
  }));
  return { family, ok: true, result: JSON.stringify(rows) };
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen kernel families.

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen low-yield interpolation.
function lowYieldRow(c: CooldownCase) {
  const oorMs = c.oor_ms ?? 0;
  const minMs = c.min_ms ?? 0;
  const lowPpm = c.low_ppm ?? 0;
  const highPpm = c.high_ppm ?? 0;
  const density = c.density_ppm ?? 0;
  let cooldownMs: number;
  if (!c.enabled || !c.density_known || highPpm <= lowPpm || oorMs <= minMs) {
    cooldownMs = oorMs;
  } else if (highPpm <= density) {
    cooldownMs = minMs;
  } else if (density <= lowPpm) {
    cooldownMs = oorMs;
  } else {
    const reduction = BigInt(density - lowPpm) * BigInt(oorMs - minMs);
    cooldownMs = oorMs - Number(reduction / BigInt(highPpm - lowPpm));
  }
  return { name: c.name, cooldownMs };
}

function cooldownWinRow(c: CooldownCase) {
  const winMs = c.win_reentry_cooldown_ms ?? 0;
  const minMs = c.min_reentry_cooldown_ms ?? 0;
  return {
    name: c.name,
    winReentryMs: c.win_eligible === true ? Math.min(winMs, minMs) : minMs,
  };
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen cooldown kernels.
function riskRow(c: CooldownCase) {
  const consecutive = c.consecutive_oor_exits ?? 0;
  const oorMs = c.oor_ms ?? 0;
  const repeatMs = c.repeat_ms ?? 0;
  const maxExits = c.max_exits ?? 0;
  const existingUntil = c.merge_existing_until ?? 0;
  const candidateUntil = c.merge_candidate_until ?? 0;
  const existingCount = c.merge_existing_count ?? 0;
  const candidateCount = c.merge_candidate_count ?? 0;
  return {
    name: c.name,
    cooldownMs: maxExits <= consecutive + 1 ? repeatMs : oorMs,
    nextOorExitCount: c.is_oor === true ? consecutive + 1 : consecutive,
    mergeUntil: Math.max(existingUntil, candidateUntil),
    mergeOorCount: Math.max(existingCount, candidateCount),
    mergeKeepsExistingReason: candidateUntil <= existingUntil,
    streak: 0,
    trips: false,
  };
}

function lowYieldAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: CooldownCase[] }>(rawArgs);
  return { family, ok: true, result: JSON.stringify((args.cases ?? []).map(lowYieldRow)) };
}

function cooldownWinAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: CooldownCase[] }>(rawArgs);
  return { family, ok: true, result: JSON.stringify((args.cases ?? []).map(cooldownWinRow)) };
}

function cooldownAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: CooldownCase[] }>(rawArgs);
  return { family, ok: true, result: JSON.stringify((args.cases ?? []).map(riskRow)) };
}

interface SmallPredicatesArgs {
  readonly max_age?: ReadonlyArray<MaxAgeCase>;
  readonly fee_starved?: ReadonlyArray<FeeStarvedCase>;
  readonly single_sided_oor?: ReadonlyArray<SingleSidedOorCase>;
  readonly per_token_cap?: ReadonlyArray<PerTokenCapCase>;
  readonly session_window?: ReadonlyArray<SessionWindowCase>;
  readonly consec_loss?: ReadonlyArray<ConsecLossCase>;
  readonly risk_reward?: ReadonlyArray<RiskRewardCase>;
  readonly severe_loss_cap?: ReadonlyArray<SevereLossCapCase>;
  readonly confirm_loss_cap?: ReadonlyArray<ConfirmLossCapCase>;
  readonly watchdog_cache?: ReadonlyArray<WatchdogCacheCase>;
  readonly quote_impact?: ReadonlyArray<QuoteImpactCase>;
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen kernel groups.
function smallPredicatesAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<SmallPredicatesArgs>(rawArgs);
  const rows: Array<Record<string, string | number | boolean | ReadonlyArray<number>>> = [];
  for (const c of args.max_age ?? []) {
    rows.push({ family: "max_age", name: c.name, breached: maxPositionAgeBreachedOracle(c) });
  }
  for (const c of args.fee_starved ?? []) {
    rows.push({ family: "fee_starved", name: c.name, starved: feeStarvedOracle(c) });
  }
  for (const c of args.single_sided_oor ?? []) {
    rows.push({
      family: "single_sided_oor",
      name: c.name,
      above: singleSidedOorAboveOracle(c),
      exit: singleSidedOorExitOracle(c),
    });
  }
  for (const c of args.per_token_cap ?? []) {
    const v = perTokenCapOracle(c);
    rows.push({
      family: "per_token_cap",
      name: c.name,
      allowed: v.allowed,
      blocked_id: v.blockedId,
      open_count: v.openCount,
    });
  }
  for (const c of args.session_window ?? []) {
    rows.push({
      family: "session_window",
      name: c.name,
      in_window: utcSessionWindowContainsOracle(c),
    });
  }
  for (const c of args.consec_loss ?? []) {
    const v = consecLossOracle(c);
    rows.push({
      family: "consec_loss",
      name: c.name,
      streak: v.streak,
      trip: v.trip,
      counted_indices: v.countedIndices,
      sum_loss_micro: v.sumLossMicro,
      latest_loss_closed_at_ms: v.latestLossClosedAtMs,
    });
  }
  for (const c of args.risk_reward ?? []) {
    const v = riskRewardOracle(c);
    rows.push({
      family: "risk_reward",
      name: c.name,
      blocked: v.blocked,
      stop_risk_micro: v.stopRiskMicro,
      required_net_micro: v.requiredNetMicro,
    });
  }
  for (const c of args.severe_loss_cap ?? []) {
    rows.push({ family: "severe_loss_cap", name: c.name, severe: severeLossCapOracle(c) });
  }
  for (const c of args.confirm_loss_cap ?? []) {
    const v = confirmLossCapOracle(c);
    rows.push({
      family: "confirm_loss_cap",
      name: c.name,
      fire: v.fire,
      streak: v.streak,
      pending: v.pending,
      next_known: v.nextKnown,
      next_last_counted_ms: v.nextLastCountedMs,
    });
  }
  for (const c of args.watchdog_cache ?? []) {
    rows.push({ family: "watchdog_cache", name: c.name, bypass: watchdogCacheOracle(c) });
  }
  for (const c of args.quote_impact ?? []) {
    const v = quoteImpactOracle(c);
    rows.push({
      family: "quote_impact",
      name: c.name,
      base_cap_bps: v.baseCapBps,
      exit_cap_bps: v.exitCapBps,
      rejects: v.rejects,
      exit_rejects: v.exitRejects,
    });
  }
  return { family, ok: true, result: JSON.stringify(rows) };
}

interface TicketSizingCase {
  name: string;
  size_micro: number;
  floor_micro: number;
  static_min_micro: number;
  static_max_micro: number;
  lane_static_micro: number;
  equity_micro: number;
  min_pct_ppm: number;
  max_pct_ppm: number;
  lane_pct_ppm: number;
}

function ticketSizingRoundPct(equity: bigint, pct: bigint): bigint {
  const whole = equity / 1_000_000n;
  const rem = equity % 1_000_000n;
  return whole * pct + (rem * pct + 500_000n) / 1_000_000n;
}

function ticketSizingBelowFixed(size: bigint, floor: bigint): boolean {
  return size > 0n && floor > 0n && size < floor;
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen ticket-sizing kernel.
function ticketSizingRow(c: TicketSizingCase) {
  const size = BigInt(c.size_micro);
  const equity = BigInt(c.equity_micro);
  const maxPct = BigInt(c.max_pct_ppm);
  const lanePct = BigInt(c.lane_pct_ppm);
  const below_fixed =
    ticketSizingBelowFixed(size, BigInt(c.floor_micro)) ||
    ticketSizingBelowFixed(size, BigInt(c.static_min_micro));
  const pctBelow =
    size > 0n &&
    BigInt(c.min_pct_ppm) > 0n &&
    equity > 0n &&
    equity * BigInt(c.min_pct_ppm) > size * 1_000_000n;
  const scaledMax = maxPct === 0n || equity === 0n ? null : ticketSizingRoundPct(equity, maxPct);
  const capped = scaledMax === null ? size : scaledMax < size ? scaledMax : size;
  const staticMax = BigInt(c.static_max_micro);
  const maxCap = scaledMax === null ? staticMax : scaledMax < staticMax ? scaledMax : staticMax;
  const laneScaled = lanePct === 0n || equity === 0n ? null : ticketSizingRoundPct(equity, lanePct);
  const laneStatic = BigInt(c.lane_static_micro);
  const laneCap =
    laneScaled === null ? laneStatic : laneScaled < laneStatic ? laneScaled : laneStatic;
  return {
    name: c.name,
    below_fixed,
    below_min_ticket: below_fixed || pctBelow,
    capped_micro: Number(capped),
    clamped: capped < size,
    max_cap_micro: Number(maxCap),
    lane_cap_micro: Number(laneCap),
  };
}

function ticketSizingAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<{ cases?: TicketSizingCase[] }>(rawArgs);
  const rows = (args.cases ?? []).map(ticketSizingRow);
  return { family, ok: true, result: JSON.stringify(rows) };
}

interface DecideGuardsArgs {
  readonly hold_bias?: ReadonlyArray<{
    name: string;
    enabled: boolean;
    out_of_range: boolean;
    known: boolean;
    current_micro: number;
    deposited_micro: number;
  }>;
  readonly yield_regression?: ReadonlyArray<{
    name: string;
    mature: boolean;
    is_launch: boolean;
    datapi: boolean;
    current_apr_bps: number;
    entry_apr_bps: number;
    regression_ppm: number;
    hold_bias_enabled: boolean;
    out_of_range: boolean;
    hold_bias_known: boolean;
    current_micro: number;
    deposited_micro: number;
  }>;
  readonly trailing_breach_next?: ReadonlyArray<{
    name: string;
    is_launch: boolean;
    breached: boolean;
    previous: number;
  }>;
  readonly trailing_confirm_fires?: ReadonlyArray<{
    name: string;
    is_launch: boolean;
    breached: boolean;
    breach_count: number;
    required_cycles: number;
  }>;
  readonly hot_window?: ReadonlyArray<{
    name: string;
    mode_hot: boolean;
    halted: boolean;
    out_of_range: boolean;
    age_known: boolean;
    age_ms: number;
    hold_max_known: boolean;
    hold_max_ms: number;
  }>;
  readonly loss_cap?: ReadonlyArray<{
    name: string;
    valid: boolean;
    deposited_micro: number;
    current_micro: number;
    fees_micro: number;
    rewards_micro: number;
    floor_bps: number;
  }>;
  readonly il_dominance?: ReadonlyArray<{
    name: string;
    enabled: boolean;
    out_of_range: boolean;
    known: boolean;
    hodl_micro: number;
    current_micro: number;
    fees_micro: number;
    factor_ppm: number;
    min_micro: number;
  }>;
  readonly exit_ladder?: ReadonlyArray<{
    name: string;
    loss_cap: boolean;
    ta: boolean;
    il_dominance: boolean;
    yield_regression: boolean;
    fee_decay: boolean;
    fee_il: boolean;
    volume_auth: boolean;
    trailing: boolean;
  }>;
  readonly pre_candidate_reject?: ReadonlyArray<{
    name: string;
    ta_blocked: boolean;
    drift_rejected: boolean;
    fee_il_floor_rejected: boolean;
  }>;
}

// oxlint-disable-next-line complexity -- test-only serve shim mirrors the frozen kernel groups.
function decideGuardsAnswer(family: string, rawArgs: string | undefined): ServeResult {
  const args = parseArgs<DecideGuardsArgs>(rawArgs);
  const rows: Array<Record<string, string | number | boolean>> = [];
  for (const c of args.hold_bias ?? []) {
    rows.push({
      family: "hold_bias",
      name: c.name,
      suppressed: holdBiasInRangeNonUnderwaterFrozen({
        enabled: c.enabled,
        outOfRange: c.out_of_range,
        known: c.known,
        currentMicro: BigInt(c.current_micro),
        depositedMicro: BigInt(c.deposited_micro),
      }),
    });
  }
  for (const c of args.yield_regression ?? []) {
    const decision = yieldRegressionDecisionFrozen({
      mature: c.mature,
      isLaunch: c.is_launch,
      datapi: c.datapi,
      currentAprBps: c.current_apr_bps,
      entryAprBps: c.entry_apr_bps,
      regressionPpm: c.regression_ppm,
      holdBias: {
        enabled: c.hold_bias_enabled,
        outOfRange: c.out_of_range,
        known: c.hold_bias_known,
        currentMicro: BigInt(c.current_micro),
        depositedMicro: BigInt(c.deposited_micro),
      },
    });
    rows.push({
      family: "yield_regression",
      name: c.name,
      fires: decision.fires,
      suppressed: decision.suppressedByHoldBias,
    });
  }
  for (const c of args.trailing_breach_next ?? []) {
    rows.push({
      family: "trailing_breach_next",
      name: c.name,
      next: nextTrailingBreachCountFrozen(c.is_launch, c.breached, c.previous),
    });
  }
  for (const c of args.trailing_confirm_fires ?? []) {
    rows.push({
      family: "trailing_confirm_fires",
      name: c.name,
      fires: trailingConfirmFiresFrozen(c.is_launch, c.breached, c.breach_count, c.required_cycles),
    });
  }
  for (const c of args.hot_window ?? []) {
    rows.push({
      family: "hot_window",
      name: c.name,
      code: hotWindowExitCodeFrozen({
        modeHot: c.mode_hot,
        halted: c.halted,
        outOfRange: c.out_of_range,
        ageKnown: c.age_known,
        ageMs: c.age_ms,
        holdMaxKnown: c.hold_max_known,
        holdMaxMs: c.hold_max_ms,
      }),
    });
  }
  for (const c of args.loss_cap ?? []) {
    rows.push({
      family: "loss_cap",
      name: c.name,
      breached: lossCapBreachedFrozen({
        valid: c.valid,
        depositedMicro: BigInt(c.deposited_micro),
        currentMicro: BigInt(c.current_micro),
        feesMicro: BigInt(c.fees_micro),
        rewardsMicro: BigInt(c.rewards_micro),
        floorBps: c.floor_bps,
      }),
    });
  }
  for (const c of args.il_dominance ?? []) {
    rows.push({
      family: "il_dominance",
      name: c.name,
      fires: ilDominanceFiresFrozen({
        enabled: c.enabled,
        outOfRange: c.out_of_range,
        known: c.known,
        hodlMicro: BigInt(c.hodl_micro),
        currentMicro: BigInt(c.current_micro),
        feesMicro: BigInt(c.fees_micro),
        factorPpm: c.factor_ppm,
        minMicro: BigInt(c.min_micro),
      }),
    });
  }
  for (const c of args.exit_ladder ?? []) {
    const winner = exitLadderWinnerFrozen({
      lossCap: c.loss_cap,
      ta: c.ta,
      ilDominance: c.il_dominance,
      yieldRegression: c.yield_regression,
      feeDecay: c.fee_decay,
      feeIl: c.fee_il,
      volumeAuth: c.volume_auth,
      trailing: c.trailing,
    });
    rows.push({
      family: "exit_ladder",
      name: c.name,
      code: winner.code,
      confidence_ppm: winner.confidencePpm,
    });
  }
  for (const c of args.pre_candidate_reject ?? []) {
    rows.push({
      family: "pre_candidate_reject",
      name: c.name,
      code: preCandidateRejectCodeFrozen(c.ta_blocked, c.drift_rejected, c.fee_il_floor_rejected),
    });
  }
  return { family, ok: true, result: JSON.stringify(rows) };
}

// oxlint-disable-next-line complexity -- test-only serve shim dispatches each frozen family.
function answer(family: string, rawArgs: string | undefined): ServeResult {
  switch (family) {
    case "exit-ta-guards":
      return taEnterAnswer(family, rawArgs);
    case "policy-guards":
      return policyGuardAnswer(family, rawArgs);
    case "shortfall":
      return shortfallAnswer(family, rawArgs);
    case "volume-auth":
      return volumeAuthAnswer(family, rawArgs);
    case "bin-utilization":
      return binUtilizationAnswer(family, rawArgs);
    case "entry-band":
      return entryBandAnswer(family, rawArgs);
    case "runner-guards":
      return runnerGuardsAnswer(family, rawArgs);
    case "sol-bid":
      return solBidAnswer(family, rawArgs);
    case "ticket-sizing":
      return ticketSizingAnswer(family, rawArgs);
    case "systemone":
      return systemOneAnswer(family, rawArgs);
    case "token2022":
      return token2022Answer(family, rawArgs);
    case "wallet-reserve":
      return walletReserveAnswer(family, rawArgs);
    case "maker-unwind":
      return makerUnwindAnswer(family, rawArgs);
    case "strategy-guards":
      return strategyGuardAnswer(family, rawArgs);
    case "tx-priority":
      return txPriorityAnswer(family, rawArgs);
    case "version-policy":
      return versionPolicyAnswer(family, rawArgs);
    case "companion-guard":
      return companionGuardAnswer(family, rawArgs);
    case "low-yield":
      return lowYieldAnswer(family, rawArgs);
    case "cooldown-win":
      return cooldownWinAnswer(family, rawArgs);
    case "cooldown":
      return cooldownAnswer(family, rawArgs);
    case "clmm-paper":
      return clmmPaperAnswer(family, rawArgs);
    case "ops-market-guards":
      return opsMarketGuardAnswer(family, rawArgs);
    case "normal-bidask":
      return normalBidAskAnswer(family, rawArgs);
    case "small-predicates":
      return smallPredicatesAnswer(family, rawArgs);
    case "decide-guards":
      return decideGuardsAnswer(family, rawArgs);
    default: {
      const primaryText = oraclePrimaryKernelOutputText(family, parseArgs<JsonValue>(rawArgs));
      if (primaryText !== null) return { family, ok: true, result: primaryText };
      return {
        family,
        ok: false,
        error: { code: "unknown_family", message: "shim covers Blood-primary test families only" },
      };
    }
  }
}

interface ShimConfigLayersCase {
  name: string;
  config_toml: string | null;
  dotenv: string | null;
  env: Array<{ key: string; value: string }>;
}

if (process.argv[2] === "ledger-audit") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the audit query runs through the TS oracle over the
  // same database the Blood binary would open reader-only.
  writeFileSync(outputPath, JSON.stringify(readLedgerAuditDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "forensics-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the forensics reads run through the TS oracle over
  // the same database the Blood binary would open reader-only.
  writeFileSync(outputPath, JSON.stringify(readForensicsLedgerDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "audit-replay-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the audit-replay closed-position read runs through
  // the TS oracle over the same database the Blood binary opens reader-only.
  writeFileSync(outputPath, JSON.stringify(readAuditReplayLedgerDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "paper-drift-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the paper-drift ledger read runs through the TS
  // oracle over the same database the Blood binary opens reader-only.
  writeFileSync(outputPath, JSON.stringify(readPaperDriftLedgerDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "harness-ledger-snapshot") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the harness position-ledger snapshot runs through
  // the TS oracle over the same database the Blood binary opens reader-only.
  writeFileSync(outputPath, JSON.stringify(readHarnessLedgerSnapshotDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "report-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  const extra = process.argv.slice(5);
  // SAFETY: test-only shim; the report ledger queries run through the TS oracle
  // over the same database the Blood binary would open reader-only.
  const doc =
    extra[0] === "snapshots"
      ? readReportSnapshotsDoc(dbPath, extra.slice(3), Number(extra[1]), Number(extra[2]))
      : extra[0] === "latest"
        ? readReportLatestSnapshotsDoc(dbPath, extra.slice(1))
        : readReportLedgerDoc(dbPath, extra[0] ?? "", extra[1] ?? "primary");
  writeFileSync(outputPath, JSON.stringify(doc));
  process.exit(0);
}

if (process.argv[2] === "jupiter-v2-evidence") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  const key = process.argv[5] ?? "";
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the metadata read runs through the TS oracle over
  // the same database the Blood binary opens reader-only.
  const doc = readJupiterV2EvidenceDoc(dbPath, key);
  if (doc === null) process.exit(1);
  writeFileSync(outputPath, JSON.stringify(doc));
  process.exit(0);
}

if (process.argv[2] === "calibration-holdout-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the holdout reads run through the TS oracle over
  // the same database the Blood binary opens reader-only.
  writeFileSync(outputPath, JSON.stringify(readCalibrationHoldoutLedgerDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "promotion-readiness-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the probe/meta reads run through the TS oracle over
  // the same database the Blood binary opens reader-only.
  writeFileSync(outputPath, JSON.stringify(readPromotionReadinessLedgerDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "tax-export-ledger") {
  const dbPath = process.argv[3];
  const outputPath = process.argv[4];
  if (dbPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: test-only shim; the tax-export reads run through the TS oracle over
  // the same database the Blood binary opens reader-only.
  writeFileSync(outputPath, JSON.stringify(readTaxExportLedgerDoc(dbPath)));
  process.exit(0);
}

if (process.argv[2] === "config-layers") {
  const inputPath = process.argv[3];
  const outputPath = process.argv[4];
  if (inputPath === undefined || outputPath === undefined) process.exit(1);
  // SAFETY: the kernel client writes a case file matching the config-layers
  // fixture shape; each produced document is the TS oracle result.
  const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as {
    cases: ShimConfigLayersCase[];
  };
  const docs = parsed.cases.map((c) => normalizeConfigLayersDocumentTs(c));
  writeFileSync(outputPath, JSON.stringify({ cases: docs }));
  process.exit(0);
}

const rl = createInterface({ input: process.stdin });
// oxlint-disable-next-line complexity -- test-only serve shim mirrors the NDJSON protocol branches.
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (trimmed.length === 0) return;
  let request: ServeRequest;
  try {
    // SAFETY: test-only serve shim; fields are defaulted below and validated per family.
    request = JSON.parse(trimmed) as ServeRequest;
  } catch {
    process.stdout.write(`${JSON.stringify({ id: null, family: "", ok: false })}\n`);
    return;
  }
  const id = request.id ?? null;
  const requestLog = process.env.PRISM_BLOOD_SHIM_REQUEST_LOG;
  if (requestLog !== undefined && requestLog !== "") {
    try {
      appendFileSync(requestLog, `${Array.isArray(request.batch) ? "batch" : "single"}\n`);
    } catch {
      // Test-only request counter: a removed temp directory must not break serving.
    }
  }
  if (Array.isArray(request.batch)) {
    const results = request.batch.map((item) => answer(item.family ?? "", item.args));
    process.stdout.write(`${JSON.stringify({ id, ok: true, count: results.length, results })}\n`);
    return;
  }
  const family = request.family ?? "";
  const outcome = answer(family, request.args);
  if (outcome.ok) {
    process.stdout.write(`${JSON.stringify({ id, family, ok: true, result: outcome.result })}\n`);
  } else {
    process.stdout.write(`${JSON.stringify({ id, family, ok: false, error: outcome.error })}\n`);
  }
});
