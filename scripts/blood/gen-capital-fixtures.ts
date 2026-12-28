// Generates the Blood parity fixture table for the capital-protection exit kernels
// (`native/blood/capital_kernels.blood`): the position stop-loss (F2) and the equity
// trailing drawdown (F3), docs/money-float-audit.md.
//
// Oracle: `engine/capital-exit-guards.ts` — `stopLossBreached` / `trailingDrawdownBreached`
// (integer-exact BigInt guards over USD in 1e-12 units) plus the quantized-leg helpers the
// production guards compare. The kernel takes those quantized legs as u64 integers, so the
// fixture stores the production-quantized legs and the production verdict for each case.
//
// Regenerate with: bun run scripts/blood/gen-capital-fixtures.ts

import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  pctToBps,
  stopLossFixedLegs,
  trailingDrawdownFixedLegs,
  usdFixed,
} from "../../engine/capital-exit-guards.js";
import {
  replayStopLossBreached as stopLossBreached,
  replayTrailingDrawdownBreached as trailingDrawdownBreached,
} from "../../ops/backtest/replay/capital-exit.js";

const FIXTURE_PATH = join(
  fileURLToPath(new URL(".", import.meta.url)),
  "../../native/blood/fixtures/capital-exit-cases.json",
);

const MAX_SAFE_FIXED = 9_007_199_254_740_991;
const PEAKS = [1, 10, 25, 100, 1_234.56789, 3_776.05, 8_000] as const;
const DEPOSITS = [1, 10, 31.82, 100, 1_000, 8_000] as const;
const CAPS = [0, 0.01, 0.05, 0.1, 0.15, 0.25, 0.5, 1] as const;

interface CaseSpec {
  readonly name: string;
  readonly depositedUsd: number;
  readonly currentUsd: number;
  readonly highestUsd: number | null;
  readonly stopLossPct: number;
  readonly trailingStopPct: number;
}

/** Fixed integer USD -> a JS double (split so 1e-12 units stay representable). */
function fixedToUsd(fixed: bigint): number {
  const negative = fixed < 0n;
  const abs = negative ? -fixed : fixed;
  const whole = abs / 1_000_000_000_000n;
  const fraction = abs % 1_000_000_000_000n;
  const value = Number(whole) + Number(fraction) / 1e12;
  return negative ? -value : value;
}

function boundaryFixed(wholeFixed: bigint, pct: number): bigint {
  const bps = pctToBps(pct)!;
  return (wholeFixed * (10_000n - bps)) / 10_000n;
}

function stopBoundaryCases(out: CaseSpec[]): void {
  for (const stopLossPct of CAPS) {
    for (const depositedUsd of DEPOSITS) {
      const boundary = boundaryFixed(usdFixed(depositedUsd)!, stopLossPct);
      for (const delta of [-1n, 0n, 1n]) {
        if (boundary + delta < 0n) continue;
        out.push({
          name: `stop-${stopLossPct}-deposit-${depositedUsd}-delta-${delta}`,
          depositedUsd,
          currentUsd: fixedToUsd(boundary + delta),
          highestUsd: depositedUsd,
          stopLossPct,
          trailingStopPct: 0.1,
        });
      }
    }
  }
}

function trailingBoundaryCases(out: CaseSpec[]): void {
  for (const trailingStopPct of CAPS) {
    for (const highestUsd of PEAKS) {
      const boundary = boundaryFixed(usdFixed(highestUsd)!, trailingStopPct);
      for (const delta of [-1n, 0n, 1n]) {
        if (boundary + delta < 0n) continue;
        out.push({
          name: `trail-${trailingStopPct}-peak-${highestUsd}-delta-${delta}`,
          depositedUsd: highestUsd,
          currentUsd: fixedToUsd(boundary + delta),
          highestUsd,
          stopLossPct: 0.15,
          trailingStopPct,
        });
      }
    }
  }
}

function specialCases(out: CaseSpec[]): void {
  out.push({
    name: "trail-no-peak-fallback-at-threshold",
    depositedUsd: 100,
    currentUsd: 90,
    highestUsd: null,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "trail-no-peak-fallback-one-unit-below",
    depositedUsd: 100,
    currentUsd: 89.999999999999,
    highestUsd: null,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "trail-no-peak-fallback-gain",
    depositedUsd: 100,
    currentUsd: 120,
    highestUsd: null,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "trail-zero-peak",
    depositedUsd: 100,
    currentUsd: 0,
    highestUsd: 0,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "trail-negative-peak",
    depositedUsd: 100,
    currentUsd: 0,
    highestUsd: -5,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "trail-above-peak",
    depositedUsd: 100,
    currentUsd: 115,
    highestUsd: 110,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "trail-zero-value-half-cap",
    depositedUsd: 100,
    currentUsd: 0,
    highestUsd: 100,
    stopLossPct: 0.15,
    trailingStopPct: 0.5,
  });
  out.push({
    name: "trail-zero-value-full-cap",
    depositedUsd: 100,
    currentUsd: 0,
    highestUsd: 100,
    stopLossPct: 0.15,
    trailingStopPct: 1,
  });
  out.push({
    name: "stop-zero-deposit",
    depositedUsd: 0,
    currentUsd: 100,
    highestUsd: null,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "stop-negative-deposit",
    depositedUsd: -5,
    currentUsd: 100,
    highestUsd: null,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "stop-zero-cap-gain-is-loss",
    depositedUsd: 100,
    currentUsd: 99.99,
    highestUsd: 100,
    stopLossPct: 0,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "stop-zero-cap-flat",
    depositedUsd: 100,
    currentUsd: 100,
    highestUsd: 100,
    stopLossPct: 0,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "stop-full-cap-zero-value",
    depositedUsd: 100,
    currentUsd: 0,
    highestUsd: 100,
    stopLossPct: 1,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "stop-field-31.82-exact",
    depositedUsd: 31.82,
    currentUsd: 27.047,
    highestUsd: 31.82,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
  out.push({
    name: "stop-field-31.82-beyond",
    depositedUsd: 31.82,
    currentUsd: 27.046999999999,
    highestUsd: 31.82,
    stopLossPct: 0.15,
    trailingStopPct: 0.1,
  });
}

// Fractional-boundary rows: the fixed whole leaves a nonzero remainder mod
// 10000, so threshold equality sits inside the split-multiply remainder.
function fractionBoundaryCases(out: CaseSpec[]): void {
  for (const [name, stopLossPct] of [
    ["stop-fraction-boundary-exact", 0.15],
    ["stop-fraction-boundary-zero-cap", 0],
    ["stop-fraction-boundary-quarter", 0.25],
  ] as const) {
    const depositedUsd = 100.000000001;
    const boundary = boundaryFixed(usdFixed(depositedUsd)!, stopLossPct);
    for (const [suffix, value] of [
      ["", boundary],
      ["-beyond", boundary - 1n],
    ] as const) {
      out.push({
        name: `${name}${suffix}`,
        depositedUsd,
        currentUsd: fixedToUsd(value),
        highestUsd: depositedUsd,
        stopLossPct,
        trailingStopPct: 0.1,
      });
    }
  }
  for (const [name, trailingStopPct] of [
    ["trail-fraction-boundary-exact", 0.1],
    ["trail-fraction-boundary-quarter", 0.25],
  ] as const) {
    const highestUsd = 100.000000001;
    const boundary = boundaryFixed(usdFixed(highestUsd)!, trailingStopPct);
    for (const [suffix, value] of [
      ["", boundary],
      ["-beyond", boundary - 1n],
    ] as const) {
      out.push({
        name: `${name}${suffix}`,
        depositedUsd: highestUsd,
        currentUsd: fixedToUsd(value),
        highestUsd,
        stopLossPct: 0.15,
        trailingStopPct,
      });
    }
  }
}

function cases(): CaseSpec[] {
  const out: CaseSpec[] = [];
  stopBoundaryCases(out);
  trailingBoundaryCases(out);
  specialCases(out);
  fractionBoundaryCases(out);
  return out;
}

function toSafeNumber(value: bigint | null, label: string): number | null {
  if (value === null) return null;
  const abs = value < 0n ? -value : value;
  if (abs > BigInt(MAX_SAFE_FIXED)) {
    throw new Error(`${label} exceeds JSON safe-integer range: ${value.toString()}`);
  }
  return Number(value);
}

function positiveFixed(value: bigint | null, label: string): number {
  const safe = toSafeNumber(value, label);
  return safe !== null && safe > 0 ? safe : 0;
}

function assertKernelDomain(c: CaseSpec): void {
  const negativeMark = c.currentUsd < 0;
  const positiveDeposit = c.depositedUsd > 0;
  const shownPeak = c.highestUsd !== null && c.highestUsd >= 0;
  if (negativeMark && (positiveDeposit || shownPeak)) {
    throw new Error(`${c.name}: negative USD marks are outside the u64 kernel domain`);
  }
}

function fixtureRow(c: CaseSpec) {
  assertKernelDomain(c);
  const stopLegs = stopLossFixedLegs({
    currentValueUsd: c.currentUsd,
    depositedUsd: c.depositedUsd,
    stopLossPct: c.stopLossPct,
  });
  const trailLegs = trailingDrawdownFixedLegs({
    currentValueUsd: c.currentUsd,
    highestValueUsd: c.highestUsd,
    depositedUsd: c.depositedUsd,
    trailingStopPct: c.trailingStopPct,
  });
  return {
    name: c.name,
    deposited_usd: c.depositedUsd,
    current_usd: c.currentUsd,
    highest_usd: c.highestUsd,
    stop_loss_pct: c.stopLossPct,
    trailing_stop_pct: c.trailingStopPct,
    stop_deposited_fixed: positiveFixed(stopLegs.depositedFixed, `${c.name}.stopDepositedFixed`),
    stop_current_fixed: positiveFixed(stopLegs.currentFixed, `${c.name}.stopCurrentFixed`),
    stop_bps: stopLegs.stopBps !== null ? Number(stopLegs.stopBps) : 0,
    trailing_highest_fixed: positiveFixed(trailLegs.highestFixed, `${c.name}.trailingHighestFixed`),
    trailing_value_fixed: positiveFixed(trailLegs.valueFixed, `${c.name}.trailingValueFixed`),
    trailing_bps: trailLegs.thresholdBps !== null ? Number(trailLegs.thresholdBps) : 0,
    expected_stop_fires: stopLossBreached({
      currentValueUsd: c.currentUsd,
      depositedUsd: c.depositedUsd,
      stopLossPct: c.stopLossPct,
    }),
    expected_trailing_fires: trailingDrawdownBreached({
      currentValueUsd: c.currentUsd,
      highestValueUsd: c.highestUsd,
      depositedUsd: c.depositedUsd,
      trailingStopPct: c.trailingStopPct,
    }),
  };
}

export function buildFixture() {
  return cases().map(fixtureRow);
}

if (import.meta.main) {
  const rows = buildFixture();
  writeFileSync(FIXTURE_PATH, `${JSON.stringify({ cases: rows }, null, 2)}\n`);
  process.stdout.write(`wrote ${rows.length} cases to ${FIXTURE_PATH}\n`);
}
