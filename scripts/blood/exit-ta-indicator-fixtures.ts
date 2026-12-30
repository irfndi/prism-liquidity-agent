// Fixture builders for the fixed-point TA-indicator decisions appended to
// the `exit-ta-guards` family (TA slice).
//
// Oracles: `engine/ta-signals.ts` (`fibonacciSupportPrice`, `isAtFibSupport`,
// `athProximityOf`, `resolveTaEntryDip`, `isTaProfitLock`) and
// `engine/ta-exhaustion.ts` (`resolveTaExhaustionPolicy`). Expected values are
// computed from the live TS functions over the integer projection.
import {
  TA_ATH_BIDASK_PROXIMITY,
  fibonacciSupportPrice,
  isTaProfitLock,
  resolveTaEntryDip,
  type TaSignal,
} from "../../engine/ta-signals.js";
import { resolveTaExhaustionPolicy } from "../../engine/ta-exhaustion.js";

const MICRO = 1_000_000;

export interface TaFibSupportRow {
  readonly name: string;
  readonly swing_high_micro: number;
  readonly swing_low_micro: number;
  readonly current_micro: number;
  readonly percent_b_nonpositive: boolean;
  readonly expected_support_r_bps: number;
  readonly expected_broken: boolean;
  readonly expected_at_fib: boolean;
  readonly expected_at_support: boolean;
}

export interface TaAthBidaskRow {
  readonly name: string;
  readonly current_micro: number;
  readonly ath_micro: number;
  readonly ath_known: boolean;
  readonly expected_proximity: boolean;
}

export interface TaExhaustionPolicyRow {
  readonly name: string;
  readonly has_enabled: boolean;
  readonly enabled: boolean;
  readonly has_rsi_threshold: boolean;
  readonly rsi_threshold: number;
  readonly has_min_hold_ms: boolean;
  readonly min_hold_ms: number;
  readonly has_min_net_cents: boolean;
  readonly min_net_cents: number;
  readonly has_min_net_bps: boolean;
  readonly min_net_bps: number;
  readonly expected_enabled: boolean;
  readonly expected_rsi_threshold: number;
  readonly expected_min_hold_ms: number;
  readonly expected_min_net_cents: number;
  readonly expected_min_net_bps: number;
}

export interface TaEntryDipRow {
  readonly name: string;
  readonly at_support: boolean;
  readonly has_support_price: boolean;
  readonly current_positive: boolean;
  readonly bin_step_positive: boolean;
  readonly half_width_valid: boolean;
  readonly half_width_bins: number;
  readonly limit_enabled: boolean;
  readonly turnover_known: boolean;
  readonly turnover_ppm: number;
  readonly max_turnover_ppm: number;
  readonly limit_dip_valid: boolean;
  readonly limit_bins_projected: number;
  readonly support_drop_valid: boolean;
  readonly support_half_bins_abs: number;
  readonly expected_kind_code: number;
  readonly expected_dip_offset_bins: number;
  readonly expected_single_sided_y: boolean;
}

export interface TaProfitLockRow {
  readonly name: string;
  readonly signal_present: boolean;
  readonly extended_top: boolean;
  readonly net_pnl_known: boolean;
  readonly net_pnl_positive: boolean;
  readonly expected_lock: boolean;
}

const FIB_BPS = [3820, 5000, 6180, 7860] as const;

// oxlint-disable-next-line complexity -- fixture row assembly with TS oracle guards.
function fibSupportRow(
  name: string,
  highMicro: number,
  lowMicro: number,
  currentMicro: number,
  percentBNonpositive: boolean,
): TaFibSupportRow {
  const high = highMicro / MICRO;
  const low = lowMicro / MICRO;
  const current = currentMicro / MICRO;
  const valid = high > low && low > 0 && Number.isFinite(high) && Number.isFinite(low);
  const support = valid ? fibonacciSupportPrice(high, low, current) : null;
  const deepest = high - (high - low) * 0.786;
  const broken = valid && current < deepest;
  const atFib = valid && support !== null && current >= support && current / support - 1 <= 0.02;
  const atSupport = valid && !broken && (atFib || percentBNonpositive);
  const supportBps =
    support === null
      ? 0
      : (FIB_BPS.find((r) => Math.abs(high - (high - low) * (r / 10_000) - support) < 1e-6) ?? 0);
  // Fixed-point parity guard: the rational model must agree with TS here.
  if (support !== null && supportBps === 0) {
    throw new Error(`ta_fib_support ${name}: support level did not match a Fib ratio`);
  }
  return {
    name,
    swing_high_micro: highMicro,
    swing_low_micro: lowMicro,
    current_micro: currentMicro,
    percent_b_nonpositive: percentBNonpositive,
    expected_support_r_bps: supportBps,
    expected_broken: broken,
    expected_at_fib: atFib,
    expected_at_support: atSupport,
  };
}

export function buildTaFibSupport(): TaFibSupportRow[] {
  const rows: TaFibSupportRow[] = [];
  const lows = [0, 1, 1_000_000, 10_000_000, 12_345_678];
  const highs = [1, 2, 20_000_000, 25_000_000];
  const currents = [0, 1, 1_000_000, 10_000_000, 12_000_000, 15_000_000, 24_000_000, 30_000_000];
  for (const low of lows) {
    for (const high of highs) {
      for (const current of currents) {
        for (const pct of [false, true]) {
          const name = `low${low}-high${high}-cur${current}-pct${Number(pct)}`;
          rows.push(fibSupportRow(name, high, low, current, pct));
        }
      }
    }
  }
  return rows;
}

export function buildTaAthBidask(): TaAthBidaskRow[] {
  const rows: TaAthBidaskRow[] = [];
  const aths = [0, 100_000_000, 250_000_000];
  const currents = [
    0, 50_000_000, 94_999_999, 95_000_000, 95_000_001, 100_000_000, 250_000_000, 300_000_000,
  ];
  for (const ath of aths) {
    for (const current of currents) {
      for (const known of [false, true]) {
        const proximity = known && ath > 0 ? Math.min(1, current / ath) : null;
        rows.push({
          name: `ath${ath}-cur${current}-known${Number(known)}`,
          current_micro: current,
          ath_micro: ath,
          ath_known: known,
          expected_proximity: proximity !== null && proximity >= TA_ATH_BIDASK_PROXIMITY,
        });
      }
    }
  }
  return rows;
}

function policyRow(
  name: string,
  input: {
    readonly enabled?: boolean;
    readonly rsi?: number;
    readonly holdMs?: number;
    readonly netCents?: number;
    readonly netBps?: number;
  },
): TaExhaustionPolicyRow {
  const resolved = resolveTaExhaustionPolicy({
    enabled: input.enabled,
    rsiThreshold: input.rsi,
    minHoldMs: input.holdMs,
    minNetUsd: input.netCents === undefined ? undefined : input.netCents / 100,
    minNetPct: input.netBps === undefined ? undefined : input.netBps / 10_000,
  });
  return {
    name,
    has_enabled: input.enabled !== undefined,
    enabled: input.enabled ?? true,
    has_rsi_threshold: input.rsi !== undefined,
    rsi_threshold: input.rsi ?? 90,
    has_min_hold_ms: input.holdMs !== undefined,
    min_hold_ms: input.holdMs ?? 0,
    has_min_net_cents: input.netCents !== undefined,
    min_net_cents: input.netCents ?? 0,
    has_min_net_bps: input.netBps !== undefined,
    min_net_bps: input.netBps ?? 100,
    expected_enabled: resolved.enabled,
    expected_rsi_threshold: resolved.rsiThreshold,
    expected_min_hold_ms: resolved.minHoldMs,
    expected_min_net_cents: Math.round(resolved.minNetUsd * 100),
    expected_min_net_bps: Math.round(resolved.minNetPct * 10_000),
  };
}

export function buildTaExhaustionPolicy(): TaExhaustionPolicyRow[] {
  const rows: TaExhaustionPolicyRow[] = [];
  rows.push(policyRow("all-absent", {}));
  rows.push(policyRow("disable", { enabled: false }));
  rows.push(policyRow("rsi-85", { rsi: 85 }));
  rows.push(policyRow("hold-5000", { holdMs: 5_000 }));
  rows.push(policyRow("hold-negative", { holdMs: -100 }));
  rows.push(policyRow("net-250c", { netCents: 250 }));
  rows.push(policyRow("net-negative", { netCents: -250 }));
  rows.push(policyRow("pct-negative", { netBps: -50 }));
  rows.push(policyRow("pct-zero", { netBps: 0 }));
  rows.push(policyRow("pct-200", { netBps: 200 }));
  rows.push(policyRow("pct-over-cap", { netBps: 9_000 }));
  rows.push(policyRow("pct-cap-exact", { netBps: 5_000 }));
  rows.push(policyRow("all-set", { enabled: false, rsi: 80, holdMs: 1, netCents: 3, netBps: 250 }));
  return rows;
}

function binsForPriceDropProjected(binStep: number, fraction: number): number {
  if (!(binStep > 0) || !(fraction > 0 && fraction < 1)) return 0;
  const step = 1 + binStep / 10_000;
  const value = Math.round(Math.log(1 - fraction) / Math.log(step));
  return Number.isFinite(value) ? value : 0;
}

// oxlint-disable-next-line complexity -- host projections + TS oracle plan mapping.
function entryDipRow(
  name: string,
  args: {
    readonly atSupport: boolean;
    readonly hasSupportPrice: boolean;
    readonly currentPositive: boolean;
    readonly binStepPositive: boolean;
    readonly halfWidthValid: boolean;
    readonly halfWidthBins: number;
    readonly limitEnabled: boolean;
    readonly turnoverKnown: boolean;
    readonly turnoverPpm: number;
    readonly maxTurnoverPpm: number;
    readonly limitDipValid: boolean;
    readonly limitDipPct: number;
    readonly supportDropValid: boolean;
  },
): TaEntryDipRow {
  const currentPrice = args.currentPositive ? 1.5 : 0;
  const binStep = args.binStepPositive ? 50 : 0;
  const halfWidthBins = args.halfWidthValid ? args.halfWidthBins : 0;
  const supportPrice = args.hasSupportPrice ? (args.supportDropValid ? 1.2 : 1.5) : null;
  const limitDipPct = args.limitDipValid ? args.limitDipPct : 0;
  const signal: TaSignal = {
    percentB: 0.2,
    supertrendDirection: "down",
    supportPrice,
    brokenSupport: false,
    atSupport: args.atSupport,
    athProximity: null,
    extendedTop: false,
  };
  const dropFrac = supportPrice === null || currentPrice <= 0 ? 0 : 1 - supportPrice / currentPrice;
  const supportDropValid =
    args.supportDropValid && Number.isFinite(dropFrac) && dropFrac > 0 && dropFrac < 1;
  const limitBinsProjected = args.limitDipValid
    ? binsForPriceDropProjected(binStep, args.limitDipPct)
    : 0;
  const supportRawBins = supportDropValid ? binsForPriceDropProjected(binStep, dropFrac) : 0;
  const supportHalfBinsAbs = Math.abs(Math.round(supportRawBins / 2));
  const plan = resolveTaEntryDip({
    signal,
    currentPrice,
    turnover: args.turnoverKnown ? args.turnoverPpm / 1_000_000 : null,
    binStep,
    halfWidthBins,
    config: {
      limitProxyEnabled: args.limitEnabled,
      limitDipPct,
      maxTurnover: args.maxTurnoverPpm / 1_000_000,
    },
  });
  return {
    name,
    at_support: args.atSupport,
    has_support_price: args.hasSupportPrice,
    current_positive: args.currentPositive,
    bin_step_positive: args.binStepPositive,
    half_width_valid: args.halfWidthValid,
    half_width_bins: args.halfWidthBins,
    limit_enabled: args.limitEnabled,
    turnover_known: args.turnoverKnown,
    turnover_ppm: args.turnoverPpm,
    max_turnover_ppm: args.maxTurnoverPpm,
    limit_dip_valid: args.limitDipValid,
    limit_bins_projected: limitBinsProjected,
    support_drop_valid: supportDropValid,
    support_half_bins_abs: supportHalfBinsAbs,
    expected_kind_code: plan === null ? 0 : plan.kind === "limit-proxy" ? 1 : 2,
    expected_dip_offset_bins: plan?.dipOffsetBins ?? 0,
    expected_single_sided_y: plan?.singleSided === "y",
  };
}

export function buildTaEntryDip(): TaEntryDipRow[] {
  const rows: TaEntryDipRow[] = [];
  const base = {
    atSupport: true,
    hasSupportPrice: true,
    currentPositive: true,
    binStepPositive: true,
    halfWidthValid: true,
    halfWidthBins: 5,
    limitEnabled: true,
    turnoverKnown: true,
    turnoverPpm: 100_000,
    maxTurnoverPpm: 500_000,
    limitDipValid: true,
    limitDipPct: 0.03,
    supportDropValid: true,
  } as const;
  rows.push(entryDipRow("limit-proxy-basic", base));
  rows.push(entryDipRow("limit-proxy-disabled-falls-to-support", { ...base, limitEnabled: false }));
  rows.push(entryDipRow("limit-high-turnover-falls-to-support", { ...base, turnoverPpm: 600_000 }));
  rows.push(
    entryDipRow("limit-turnover-equal-falls-to-support", { ...base, turnoverPpm: 500_000 }),
  );
  rows.push(entryDipRow("limit-unknown-turnover", { ...base, turnoverKnown: false }));
  rows.push(entryDipRow("limit-invalid-dip", { ...base, limitDipValid: false }));
  rows.push(entryDipRow("halfwidth-1-limit-floor", { ...base, halfWidthBins: 1 }));
  rows.push(
    entryDipRow("halfwidth-2-support-zero", { ...base, limitEnabled: false, halfWidthBins: 2 }),
  );
  rows.push(
    entryDipRow("halfwidth-3-support-one", { ...base, limitEnabled: false, halfWidthBins: 3 }),
  );
  rows.push(
    entryDipRow("support-drop-invalid", { ...base, limitEnabled: false, supportDropValid: false }),
  );
  rows.push(entryDipRow("not-at-support", { ...base, atSupport: false }));
  rows.push(entryDipRow("no-support-price", { ...base, hasSupportPrice: false }));
  rows.push(entryDipRow("zero-current", { ...base, currentPositive: false }));
  rows.push(entryDipRow("zero-bin-step", { ...base, binStepPositive: false }));
  rows.push(entryDipRow("invalid-half-width", { ...base, halfWidthValid: false }));
  rows.push(entryDipRow("limit-tiny-dip", { ...base, limitDipPct: 0.0001 }));
  rows.push(entryDipRow("limit-large-dip", { ...base, limitDipPct: 0.2 }));
  rows.push(entryDipRow("support-deep-shift", { ...base, limitEnabled: false }));
  return rows;
}

export function buildTaProfitLock(): TaProfitLockRow[] {
  const rows: TaProfitLockRow[] = [];
  for (const signalPresent of [false, true]) {
    for (const extendedTop of [false, true]) {
      for (const netPnlKnown of [false, true]) {
        for (const netPnlPositive of [false, true]) {
          const signal = signalPresent
            ? {
                percentB: 1.1,
                supertrendDirection: "down" as const,
                supportPrice: null,
                brokenSupport: false,
                atSupport: false,
                athProximity: null,
                extendedTop,
              }
            : null;
          const netPnlUsd = !netPnlKnown ? Number.NaN : netPnlPositive ? 1 : -1;
          rows.push({
            name: `sig${Number(signalPresent)}-top${Number(extendedTop)}-known${Number(netPnlKnown)}-pos${Number(netPnlPositive)}`,
            signal_present: signalPresent,
            extended_top: extendedTop,
            net_pnl_known: netPnlKnown,
            net_pnl_positive: netPnlPositive,
            expected_lock: isTaProfitLock(signal, netPnlUsd),
          });
        }
      }
    }
  }
  return rows;
}
