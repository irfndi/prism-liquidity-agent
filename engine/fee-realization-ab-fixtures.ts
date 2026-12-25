/**
 * Fixed replay fixtures for the fee-realization A/B (#594).
 *
 * Six deterministic positions across the three managed lanes (normal, runner,
 * hot). Each snapshot is a fixed measured input (pool fee APR, LP mark factor,
 * in-range flag, mark-known flag) — no network, no clock, no wallet. The
 * fixtures intentionally cover positive-yield pools (compounding can pay),
 * decaying pools (compounding must settle to SOL via the derived gate), OOR
 * periods, stale marks, and short hot-window holds.
 */

import type { FeeRealizationFixture, FeeRealizationSnapshot } from "./fee-realization-ab.js";

function snap(
  offsetMs: number,
  feeAprPct: number,
  markPct: number,
  inRange = true,
  valueMarkKnown = true,
): FeeRealizationSnapshot {
  return { offsetMs, feeAprPct, markPct, inRange, valueMarkKnown };
}

const MINUTE = 60_000;

/** Normal lane: steady positive drift, high enough fees to claim/compound. */
const NORMAL_STEADY: FeeRealizationFixture = {
  id: "normal-steady",
  lane: "normal",
  poolAddress: "NormalSteadyPool111111111111111111111111111111",
  tokenXSymbol: "TOKEN",
  tokenYSymbol: "SOL",
  harvestedFeesMajorOnly: false,
  solPriceUsd: 150,
  portfolioValueUsd: 10_000,
  sizeUsd: 500,
  snapshots: [
    snap(0, 180, 1),
    snap(30 * MINUTE, 180, 1.00125),
    snap(60 * MINUTE, 180, 1.0025),
    snap(90 * MINUTE, 180, 1.00375),
    snap(120 * MINUTE, 180, 1.005),
    snap(150 * MINUTE, 180, 1.00625),
    snap(180 * MINUTE, 180, 1.0075),
    snap(210 * MINUTE, 180, 1.00875),
    snap(240 * MINUTE, 180, 1.01),
  ],
};

/** Normal lane: fee APR cannot pay for a -4% mark drift (yield gate negative). */
const NORMAL_DRIFT: FeeRealizationFixture = {
  id: "normal-drift",
  lane: "normal",
  poolAddress: "NormalDriftPool1111111111111111111111111111111",
  tokenXSymbol: "TOKEN",
  tokenYSymbol: "SOL",
  harvestedFeesMajorOnly: false,
  solPriceUsd: 150,
  portfolioValueUsd: 10_000,
  sizeUsd: 500,
  snapshots: [
    snap(0, 240, 1),
    snap(30 * MINUTE, 240, 0.995),
    snap(60 * MINUTE, 240, 0.99),
    snap(90 * MINUTE, 240, 0.985),
    snap(120 * MINUTE, 240, 0.98),
    snap(150 * MINUTE, 240, 0.975),
    snap(180 * MINUTE, 240, 0.97),
    snap(210 * MINUTE, 240, 0.965),
    snap(240 * MINUTE, 240, 0.96),
  ],
};

/** Runner lane: high fees, decaying mark and an OOR tail. */
const RUNNER_DECAY: FeeRealizationFixture = {
  id: "runner-decay",
  lane: "runner",
  poolAddress: "RunnerDecayPool1111111111111111111111111111111",
  tokenXSymbol: "MEME",
  tokenYSymbol: "SOL",
  harvestedFeesMajorOnly: false,
  solPriceUsd: 150,
  portfolioValueUsd: 10_000,
  sizeUsd: 100,
  snapshots: [
    snap(0, 3000, 1),
    snap(20 * MINUTE, 2600, 0.97),
    snap(40 * MINUTE, 2200, 0.94),
    snap(60 * MINUTE, 1800, 0.91),
    snap(80 * MINUTE, 1400, 0.88, false),
    snap(100 * MINUTE, 1000, 0.85, false),
    snap(120 * MINUTE, 600, 0.82, false),
  ],
};

/** Runner lane: very high fees with flat-to-up mark (compounding can pay). */
const RUNNER_STEADY: FeeRealizationFixture = {
  id: "runner-steady",
  lane: "runner",
  poolAddress: "RunnerSteadyPool11111111111111111111111111111",
  tokenXSymbol: "MEME",
  tokenYSymbol: "SOL",
  harvestedFeesMajorOnly: false,
  solPriceUsd: 150,
  portfolioValueUsd: 10_000,
  sizeUsd: 100,
  snapshots: [
    snap(0, 4200, 1),
    snap(15 * MINUTE, 4000, 1.001),
    snap(30 * MINUTE, 3800, 1.002),
    snap(45 * MINUTE, 3600, 1.003),
    snap(60 * MINUTE, 3400, 1.004),
    snap(75 * MINUTE, 3200, 1.005),
    snap(90 * MINUTE, 3000, 1.006),
  ],
};

/** Hot lane: short fee spike on a flat mark. */
const HOT_SPIKE: FeeRealizationFixture = {
  id: "hot-spike",
  lane: "hot",
  poolAddress: "HotSpikePool1111111111111111111111111111111111",
  tokenXSymbol: "HOT",
  tokenYSymbol: "SOL",
  harvestedFeesMajorOnly: false,
  solPriceUsd: 150,
  portfolioValueUsd: 10_000,
  sizeUsd: 30,
  snapshots: [
    snap(0, 14000, 1),
    snap(10 * MINUTE, 12000, 1),
    snap(20 * MINUTE, 9000, 1),
    snap(30 * MINUTE, 6000, 1),
    snap(40 * MINUTE, 3500, 1),
    snap(50 * MINUTE, 1800, 1),
    snap(60 * MINUTE, 900, 1),
  ],
};

/** Hot lane: fading fees, mark decline, OOR tail and a stale final mark. */
const HOT_FADE: FeeRealizationFixture = {
  id: "hot-fade",
  lane: "hot",
  poolAddress: "HotFadePool11111111111111111111111111111111111",
  tokenXSymbol: "HOT",
  tokenYSymbol: "SOL",
  harvestedFeesMajorOnly: false,
  solPriceUsd: 150,
  portfolioValueUsd: 10_000,
  sizeUsd: 30,
  snapshots: [
    snap(0, 15000, 1),
    snap(10 * MINUTE, 12000, 0.995),
    snap(20 * MINUTE, 8000, 0.99),
    snap(30 * MINUTE, 4000, 0.985),
    snap(40 * MINUTE, 1800, 0.98),
    snap(50 * MINUTE, 900, 0.975, false),
    snap(60 * MINUTE, 400, 0.97, false, false),
  ],
};

export const FEE_REALIZATION_AB_FIXTURES: ReadonlyArray<FeeRealizationFixture> = [
  NORMAL_STEADY,
  NORMAL_DRIFT,
  RUNNER_DECAY,
  RUNNER_STEADY,
  HOT_SPIKE,
  HOT_FADE,
];
