#!/usr/bin/env bun
/**
 * AX-DERIVE A/B: what deriving `feeClaimIntervalMs`, `expectedProfitMinNetUsd`,
 * `minRebalanceIntervalMs` and the SOL lamport reserves does to expectancy.
 *
 * Every arm runs the PRODUCTION math — `deriveClaimIntervalMs`,
 * `deriveExpectedProfitMinNetUsd`, `deriveRebalanceIntervalMs`,
 * `deriveSolReserves`, `expectedEnterProfitUsd`, `liveCloseCostsUsd`,
 * `evaluateHarvestGate`, `computeEntrySizeUsd` — over one shared, documented
 * fixture universe. Only the money-path *policy* differs:
 *
 *   configured — the pre-change behaviour: claim every FEE_CLAIM_INTERVAL_MS,
 *                admit any entry whose modeled net clears $0, rebalance on the
 *                static dwell, size against the static SOL floors;
 *   derived    — the same config, with each of the four fields derived from the
 *                measured state the arm has actually built up.
 *
 * Reported per arm: entries admitted, gross fees accrued, fees actually
 * captured (post-conversion haircut), and — the number that decides whether the
 * change is a win — **net expectancy per deployed dollar-day**, plus fee capture
 * per deployed dollar-day. A change that adds trades while lowering expectancy
 * must show up here as one; the tool does not dress a thin result up.
 *
 * The universe is a fixture (not live data): pools spread across the market-gate
 * band for TVL and measured fee APR, with two cost regimes (a quiet one and a
 * priority-fee spike) so the SOL-reserve derivation has something to move.
 *
 * Usage: bun run scripts/derived-money-ab.ts [--json]
 */
import { expectedEnterProfitUsd } from "../engine/fee-capture.js";
import {
  deriveClaimIntervalMs,
  deriveExpectedProfitMinNetUsd,
  deriveRebalanceIntervalMs,
  deriveSolReserves,
  harvestGateFloorUsd,
  measuredFeeRateUsdPerMs,
} from "../engine/derived-money-path.js";
import {
  ENTRY_SIZE_TVL_FRACTION,
  ENTRY_SIZE_WALLET_FRACTION,
  computeEntrySizeUsd,
} from "../engine/entry-sizing.js";
import { economicExitRoundTripCostUsd, type CloseCostKnobs } from "../engine/hold-policy.js";
import { evaluateHarvestGate } from "../engine/cycle/paper-economics.js";
import { evaluateCompoundGate } from "../engine/risk-service.js";

const DAY_MS = 86_400_000;

/** The close-cost knobs the engine ships, as one object (production values). */
const COSTS: CloseCostKnobs = { swapCostPct: 0.005, harvestCostUsd: 0.01, txCostUsd: 0.001 };

/** Production harvest gate: $0.02 net floor, 15% cost ceiling, $0.001 tx. */
const HARVEST = { harvestMinNetUsd: 0.02, harvestMaxCostPct: 0.15, harvestTxCostUsdEst: 0.001 };

const GATE_FLOOR_USD = harvestGateFloorUsd(HARVEST) ?? 0;

/** Config literals both arms share; only their ROLE differs. */
const CONFIG = {
  feeClaimIntervalMs: 24 * 3_600_000,
  expectedProfitMinNetUsd: 0,
  minRebalanceIntervalMs: 24 * 3_600_000,
  solMinEntryLamports: 180_000_000,
  solGasReserveLamports: 20_000_000,
} as const;

const BOOK_USD = 50_000;
const HORIZON_DAYS = 10;
/** One cycle every 10 minutes, as SCAN_INTERVAL_MS ships. */
const CYCLE_MS = 600_000;

interface PoolFixture {
  readonly pool: string;
  readonly tvlUsd: number;
  /** Measured (datapi) daily fee APR, percent of TVL. */
  readonly feeAprPct: number;
  /** Fraction of cycles the active bin sits in range (a stable pool vs a runner). */
  readonly inRangePct: number;
}

/** The same universe every arm sees, in admission order. */
const UNIVERSE: readonly PoolFixture[] = [
  // A marginal pool the DESIGNED-FOR case exists for: its modeled net clears $0
  // by a hair, i.e. inside the cost model's own error. The configured arm admits
  // it; the derived arm does not.
  { pool: "THIN/USDC", tvlUsd: 4_200_000, feeAprPct: 50, inRangePct: 0.92 },
  { pool: "SOL/USDC-deep", tvlUsd: 4_200_000, feeAprPct: 620, inRangePct: 0.92 },
  { pool: "JUP/SOL", tvlUsd: 1_800_000, feeAprPct: 900, inRangePct: 0.86 },
  { pool: "JTO/SOL", tvlUsd: 900_000, feeAprPct: 1_250, inRangePct: 0.8 },
  { pool: "WIF/SOL", tvlUsd: 520_000, feeAprPct: 1_800, inRangePct: 0.62 },
  { pool: "BONK/SOL", tvlUsd: 380_000, feeAprPct: 2_600, inRangePct: 0.5 },
  { pool: "RAY/SOL", tvlUsd: 240_000, feeAprPct: 3_600, inRangePct: 0.55 },
  { pool: "POPCAT/SOL", tvlUsd: 180_000, feeAprPct: 5_400, inRangePct: 0.42 },
  { pool: "SLERF/SOL", tvlUsd: 95_000, feeAprPct: 9_800, inRangePct: 0.32 },
];

/**
 * Measured transaction cost the SOL-reserve derivation reads. `quiet` is the
 * audited regime the static floors were set from; `spike` is a priority-fee
 * regime 6x higher, where a frozen static reserve under-provisions the wallet.
 */
interface CostRegime {
  readonly id: string;
  readonly entryOverheadUsd: number;
  readonly prepTxFeeUsd: number;
  readonly solPriceUsd: number;
}

const REGIMES: readonly CostRegime[] = [
  // A quiet regime: a measured entry overhead of $0.05 could never disturb a
  // 0.18 SOL reserve, so both arms must set the SAME reserve.
  { id: "quiet", entryOverheadUsd: 0.05, prepTxFeeUsd: 0.001, solPriceUsd: 200 },
  // A spike: $0.20 SOL of measured entry overhead ($40 at $200/SOL = 200M
  // lamports > the 180M static floor) and $0.80 per transaction (4M lamports x
  // 6 legs = 24M > the 20M static gas floor).
  { id: "priority-fee-spike", entryOverheadUsd: 40, prepTxFeeUsd: 0.8, solPriceUsd: 200 },
];

type ArmId = "configured" | "derived";

interface Position {
  readonly pool: string;
  sizeUsd: number;
  accruedFeesUsd: number;
  capturedFeesUsd: number;
  claimedFeesUsd: number;
  lastActionAtMs: number;
  lastRebalanceAtMs: number;
  readonly openedAtMs: number;
}

interface ArmResult {
  readonly entriesAdmitted: number;
  readonly candidateRejections: number;
  readonly claims: number;
  readonly rebalances: number;
  readonly grossFeesUsd: number;
  readonly capturedFeesUsd: number;
  readonly claimCostsUsd: number;
  readonly rebalanceCostsUsd: number;
  readonly closeCostsUsd: number;
  readonly deployedDollarDays: number;
  readonly netUsd: number;
  readonly netPerDollarDay: number;
  readonly capturePerDollarDay: number;
  readonly solEntryReserve: number;
  readonly solGasReserve: number;
  readonly auditRowInputs: ReadonlyArray<string>;
}

/**
 * Position-level fee velocity in USD/day. The pool pays `feeAprPct` of its TVL
 * per year, so a position earns its own TVL share of that. A range narrower
 * than the pool's whole width captures a larger share of the flow when the
 * price sits inside it, which `inRangePct` approximates — and a pool whose price
 * leaves the range (a runner at 0.32) earns proportionally less wall-clock time,
 * so the share is divided by nothing and the LIVENESS is the multiplier.
 */
function dailyFeesFor(sizeUsd: number, pool: PoolFixture): number {
  const annualRate = pool.feeAprPct / 100;
  return (annualRate / 365) * sizeUsd * pool.inRangePct;
}

/**
 * The POOL-level daily fee figure the expected-profit gate takes (it derives
 * the position's own share from TVL and range width internally — passing a
 * position-level number double-counts the share and rejects everything).
 */
function poolDailyFeesUsd(pool: PoolFixture): number {
  return (pool.feeAprPct / 100 / 365) * pool.tvlUsd;
}

/** The holding period the expected-profit gate prices fees over — the engine's
 *  shipped proxy (max of the exit-maturity and rebalance dwells). */
const HOLDING_DAYS = Math.max(CONFIG.minRebalanceIntervalMs / DAY_MS, 0.5);

/** How long a position actually lives before the book rotates it out. Deliberately
 *  longer than the gate's 1-day pricing proxy: the proxy is conservative on
 *  purpose, and a position that never outlives the rebalance dwell could not
 *  show what the dwell does. */
const POSITION_LIFE_DAYS = 3;

/** The shipped `maxPerPoolAllocationPct` default — the compounding cap. */
const MAX_PER_POOL_ALLOCATION_PCT = 0.4;

/** The shipped compound gate: $0.50 minimum, $0.05 gas buffer, and a compound
 *  transaction priced like a rebalance (`REBALANCE_GAS_COST_SOL` at $200/SOL). */
const COMPOUND_GATE = {
  minCompoundFeesUsd: 0.5,
  compoundGasBufferUsd: 0.05,
  rebalanceGasCostUsd: 0.00003 * 200,
} as const;

function admitsEntry(arm: ArmId, sizeUsd: number, pool: PoolFixture): boolean {
  const expected = expectedEnterProfitUsd({
    dailyFeesUsd: poolDailyFeesUsd(pool),
    positionSizeUsd: sizeUsd,
    poolTvlUsd: pool.tvlUsd,
    rangeHalfWidthBins: Math.max(2, Math.round(pool.inRangePct * 20)),
    binStep: 50,
    volatilityStddev: 2,
    holdingDays: HOLDING_DAYS,
    swapCostPct: COSTS.swapCostPct,
    harvestCostUsd: COSTS.harvestCostUsd,
    conversionCostPct: 0.05,
    txCostUsd: COSTS.txCostUsd,
    timeInRangePct: pool.inRangePct,
  });
  if (expected == null) return false;
  const floor =
    arm === "configured"
      ? CONFIG.expectedProfitMinNetUsd
      : deriveExpectedProfitMinNetUsd({
          positionSizeUsd: sizeUsd,
          holdingDays: HOLDING_DAYS,
          costs: COSTS,
          configuredUsd: CONFIG.expectedProfitMinNetUsd,
        }).value;
  return expected > floor;
}

function claimIntervalMs(arm: ArmId, position: Position, nowMs: number): number {
  if (arm === "configured") return CONFIG.feeClaimIntervalMs;
  const pool = UNIVERSE.find((p) => p.pool === position.pool);
  const measured = measuredFeeRateUsdPerMs({
    pendingFeesUsd: Math.max(0, position.accruedFeesUsd - position.claimedFeesUsd),
    pendingWindowMs: nowMs - position.lastActionAtMs,
    feeAprPct: pool?.feeAprPct ?? null,
    positionSizeUsd: position.sizeUsd,
  });
  return deriveClaimIntervalMs({
    gateFloorUsd: GATE_FLOOR_USD,
    feeRateUsdPerMs: measured?.rate ?? null,
    configuredMs: CONFIG.feeClaimIntervalMs,
  }).value;
}

function rebalanceDwellMs(arm: ArmId, position: Position, nowMs: number): number {
  if (arm === "configured") return CONFIG.minRebalanceIntervalMs;
  const pool = UNIVERSE.find((p) => p.pool === position.pool);
  const measured = measuredFeeRateUsdPerMs({
    pendingFeesUsd: Math.max(0, position.accruedFeesUsd - position.claimedFeesUsd),
    pendingWindowMs: nowMs - position.lastActionAtMs,
    feeAprPct: pool?.feeAprPct ?? null,
    positionSizeUsd: position.sizeUsd,
  });
  return deriveRebalanceIntervalMs({
    roundTripCostUsd: economicExitRoundTripCostUsd({
      positionSizeUsd: position.sizeUsd,
      ageMs: nowMs - position.openedAtMs,
      costs: COSTS,
    }),
    feeRateUsdPerMs: measured?.rate ?? null,
    configuredMs: CONFIG.minRebalanceIntervalMs,
  }).value;
}

/** Mutable accumulator for one arm's simulated book. */
interface Book {
  readonly arm: ArmId;
  readonly positions: Position[];
  entriesAdmitted: number;
  candidateRejections: number;
  claims: number;
  rebalances: number;
  grossFeesUsd: number;
  capturedFeesUsd: number;
  claimCostsUsd: number;
  rebalanceCostsUsd: number;
  closeCostsUsd: number;
  deployedDollarDays: number;
}

function emptyBook(arm: ArmId): Book {
  return {
    arm,
    positions: [],
    entriesAdmitted: 0,
    candidateRejections: 0,
    claims: 0,
    rebalances: 0,
    grossFeesUsd: 0,
    capturedFeesUsd: 0,
    claimCostsUsd: 0,
    rebalanceCostsUsd: 0,
    closeCostsUsd: 0,
    deployedDollarDays: 0,
  };
}

/** Rotate out positions that completed their life; the exit sweep credits
 *  pending fees (as the engine's close path does), so a long claim cadence
 *  cannot be scored as if pending fees were lost. */
function rotateOutCompleted(book: Book, nowMs: number): void {
  for (let i = book.positions.length - 1; i >= 0; i--) {
    const position = book.positions[i]!;
    if (nowMs - position.openedAtMs < POSITION_LIFE_DAYS * DAY_MS) continue;
    const swept = Math.max(0, position.accruedFeesUsd - position.claimedFeesUsd) * 0.95;
    book.capturedFeesUsd += swept;
    position.capturedFeesUsd += swept;
    position.claimedFeesUsd = position.accruedFeesUsd;
    book.closeCostsUsd += economicExitRoundTripCostUsd({
      positionSizeUsd: position.sizeUsd,
      ageMs: nowMs - position.openedAtMs,
      costs: COSTS,
    });
    book.positions.splice(i, 1);
  }
}

/** Fill an empty slot from the universe in admission order, if one qualifies. */
function tryEnter(book: Book, deployableUsd: number, nowMs: number): void {
  const occupied = book.positions.reduce((sum, p) => sum + p.sizeUsd, 0);
  if (book.positions.length >= 3 || deployableUsd - occupied <= 0) return;
  for (const pool of UNIVERSE) {
    if (book.positions.some((p) => p.pool === pool.pool)) continue;
    const sizeUsd = computeEntrySizeUsd({
      walletBalanceUsd: deployableUsd - occupied,
      tvlUsd: pool.tvlUsd,
      maxSizeUsd: deployableUsd * 0.05,
      floorUsd: 10,
      walletFraction: ENTRY_SIZE_WALLET_FRACTION,
      tvlFraction: ENTRY_SIZE_TVL_FRACTION,
    });
    if (!(sizeUsd >= 10)) continue;
    if (!admitsEntry(book.arm, sizeUsd, pool)) {
      book.candidateRejections += 1;
      continue;
    }
    book.positions.push({
      pool: pool.pool,
      sizeUsd,
      accruedFeesUsd: 0,
      capturedFeesUsd: 0,
      claimedFeesUsd: 0,
      lastActionAtMs: nowMs,
      lastRebalanceAtMs: nowMs,
      openedAtMs: nowMs,
    });
    book.entriesAdmitted += 1;
    return;
  }
}

/** Accrue, claim on the arm's cadence, and rebalance on the arm's dwell. */
function stepPositions(book: Book, nowMs: number): void {
  for (const position of book.positions) {
    const pool = UNIVERSE.find((p) => p.pool === position.pool);
    if (pool === undefined) continue;
    const earned = dailyFeesFor(position.sizeUsd, pool) * (CYCLE_MS / DAY_MS);
    position.accruedFeesUsd += earned;
    book.grossFeesUsd += earned;
    if (nowMs - position.lastActionAtMs < claimIntervalMs(book.arm, position, nowMs)) continue;
    const pending = position.accruedFeesUsd - position.claimedFeesUsd;
    if (!evaluateHarvestGate(pending, HARVEST).approved) continue;
    claimFees(book, position, pending, nowMs);
    maybeRebalance(book, position, nowMs);
  }
}

function claimFees(book: Book, position: Position, pending: number, nowMs: number): void {
  book.claims += 1;
  book.claimCostsUsd += HARVEST.harvestTxCostUsdEst;
  position.claimedFeesUsd += pending;
  // The conversion haircut is the same 5% the paper close model debits.
  const captured = pending * 0.95;
  position.capturedFeesUsd += captured;
  book.capturedFeesUsd += captured;
  position.lastActionAtMs = nowMs;
  // AUTO_COMPOUND_FEES is on for both arms, behind the ENGINE's own gate: the
  // claimed balance must clear minCompound + gas buffer + a compound tx before
  // anything is re-deployed. Skipping the gate would credit the shorter cadence
  // with compounding opportunities the engine would defer.
  const compound = evaluateCompoundGate({ netFeesUsd: captured, ...COMPOUND_GATE });
  if (!compound.approved) return;
  const poolExposureUsd = book.positions
    .filter((p) => p.pool === position.pool)
    .reduce((sum, p) => sum + p.sizeUsd, 0);
  const headroomUsd = Math.max(0, BOOK_USD * MAX_PER_POOL_ALLOCATION_PCT - poolExposureUsd);
  position.sizeUsd += Math.min(captured, headroomUsd);
}

/** One rebalance per dwell window, priced as a round trip. */
function maybeRebalance(book: Book, position: Position, nowMs: number): void {
  const dwell = rebalanceDwellMs(book.arm, position, nowMs);
  if (nowMs - position.lastRebalanceAtMs < dwell || position.capturedFeesUsd <= 0) return;
  book.rebalances += 1;
  book.rebalanceCostsUsd += economicExitRoundTripCostUsd({
    positionSizeUsd: position.sizeUsd,
    ageMs: nowMs - position.openedAtMs,
    costs: COSTS,
  });
  position.lastRebalanceAtMs = nowMs;
}

/** The arm's reserves and the capital they leave spendable. */
interface ReserveLimits {
  readonly entryReserve: number;
  readonly gasReserve: number;
  readonly deployableUsd: number;
  readonly entryFitsWallet: () => boolean;
  readonly bindings: ReadonlyArray<string>;
}

function reserveLimits(arm: ArmId, regime: CostRegime): ReserveLimits {
  // Samples are LAMPORTS at the price that applied when they were recorded, as
  // production reads them; the harness converts its USD fixtures once.
  const reserves = deriveSolReserves({
    entryOverheadLamportsSamples: [(regime.entryOverheadUsd / regime.solPriceUsd) * 1e9],
    prepTxFeeLamportsSamples: [(regime.prepTxFeeUsd / regime.solPriceUsd) * 1e9],
    configuredMinEntryLamports: CONFIG.solMinEntryLamports,
    configuredGasReserveLamports: CONFIG.solGasReserveLamports,
  });
  const entryReserve = arm === "configured" ? CONFIG.solMinEntryLamports : reserves.minEntry.value;
  const gasReserve =
    arm === "configured" ? CONFIG.solGasReserveLamports : reserves.gasReserve.value;
  // Production shape: the GAS reserve is deducted from spendable SOL
  // (`freeEntrySolLamports(native, gasReserve)`), while the ENTRY reserve is a
  // gate the entry must clear, not a second deduction. Mirroring both matters —
  // a gas reserve that only gets reported cannot make a measured prep fee affect
  // admission or expectancy at all.
  const deployableUsd = Math.max(0, BOOK_USD - (gasReserve / 1e9) * regime.solPriceUsd);
  const entryReserveUsd = (entryReserve / 1e9) * regime.solPriceUsd;
  return {
    entryReserve,
    gasReserve,
    deployableUsd,
    entryFitsWallet: () => deployableUsd >= entryReserveUsd,
    bindings: [
      `entry reserve ${entryReserve} (${arm === "configured" ? "configured" : reserves.minEntry.binding})`,
      `gas reserve ${gasReserve} (${arm === "configured" ? "configured" : reserves.gasReserve.binding})`,
    ],
  };
}

function runArm(arm: ArmId, regime: CostRegime): ArmResult {
  const limits = reserveLimits(arm, regime);
  const { entryReserve, gasReserve, deployableUsd } = limits;

  const book = emptyBook(arm);
  const cycles = Math.round((HORIZON_DAYS * DAY_MS) / CYCLE_MS);
  for (let cycle = 0; cycle < cycles; cycle++) {
    const nowMs = cycle * CYCLE_MS;
    rotateOutCompleted(book, nowMs);
    if (limits.entryFitsWallet()) tryEnter(book, deployableUsd, nowMs);
    // Dollar-days, not book-fraction-days: the rates below divide USD by this,
    // so normalising here would inflate every per-dollar-day figure by the book
    // size while looking like a comparable number. Accumulated AFTER admission
    // so a position admitted this cycle counts the same cycle `stepPositions`
    // accrues its first fees over.
    for (const position of book.positions) {
      book.deployedDollarDays += position.sizeUsd * (CYCLE_MS / DAY_MS);
    }
    stepPositions(book, nowMs);
  }

  // Liquidate anything still open at the horizon.
  for (const position of book.positions) {
    book.closeCostsUsd += economicExitRoundTripCostUsd({
      positionSizeUsd: position.sizeUsd,
      ageMs: Math.max(0, HORIZON_DAYS * DAY_MS - position.openedAtMs),
      costs: COSTS,
    });
    const swept = Math.max(0, position.accruedFeesUsd - position.claimedFeesUsd) * 0.95;
    book.capturedFeesUsd += swept;
  }

  const costsUsd = book.claimCostsUsd + book.rebalanceCostsUsd + book.closeCostsUsd;
  const netUsd = book.capturedFeesUsd - costsUsd;
  return {
    entriesAdmitted: book.entriesAdmitted,
    candidateRejections: book.candidateRejections,
    claims: book.claims,
    rebalances: book.rebalances,
    grossFeesUsd: book.grossFeesUsd,
    capturedFeesUsd: book.capturedFeesUsd,
    claimCostsUsd: book.claimCostsUsd,
    rebalanceCostsUsd: book.rebalanceCostsUsd,
    closeCostsUsd: book.closeCostsUsd,
    deployedDollarDays: book.deployedDollarDays,
    netUsd,
    netPerDollarDay: book.deployedDollarDays > 0 ? netUsd / book.deployedDollarDays : 0,
    capturePerDollarDay:
      book.deployedDollarDays > 0 ? book.capturedFeesUsd / book.deployedDollarDays : 0,
    solEntryReserve: entryReserve,
    solGasReserve: gasReserve,
    auditRowInputs: limits.bindings,
  };
}

const usd = (value: number): string => `$${value.toFixed(4)}`;
const row = (cells: ReadonlyArray<string>): string => `| ${cells.join(" | ")} |`;

const lines: string[] = [];
const json: unknown[] = [];
for (const regime of REGIMES) {
  lines.push("", `**Cost regime: ${regime.id}**`, "");
  lines.push(
    "| arm | entries | rejected candidates | claims | rebalances | gross fees | captured | costs | net | net per deployed $-day | capture per $-day | reserves (entry/gas) |",
  );
  lines.push("|---|---|---|---|---|---|---|---|---|---|---|---|");
  for (const arm of ["configured", "derived"] as const) {
    const result = runArm(arm, regime);
    lines.push(
      row([
        arm,
        String(result.entriesAdmitted),
        String(result.candidateRejections),
        String(result.claims),
        String(result.rebalances),
        usd(result.grossFeesUsd),
        usd(result.capturedFeesUsd),
        usd(result.claimCostsUsd + result.rebalanceCostsUsd + result.closeCostsUsd),
        usd(result.netUsd),
        usd(result.netPerDollarDay),
        usd(result.capturePerDollarDay),
        `${result.solEntryReserve}/${result.solGasReserve}`,
      ]),
    );
    json.push({ regime: regime.id, arm, ...result });
  }
}

if (process.argv.includes("--json")) {
  console.log(
    JSON.stringify({ bookUsd: BOOK_USD, horizonDays: HORIZON_DAYS, rows: json }, null, 2),
  );
} else {
  console.log(
    "AX-DERIVE — four money-path fields derived from live state, measured on one fixture universe\n" +
      `book ${usd(BOOK_USD)}, horizon ${HORIZON_DAYS}d, hold ${HOLDING_DAYS.toFixed(2)}d, ` +
      `harvest floor ${usd(GATE_FLOOR_USD)}`,
  );
  console.log(lines.join("\n"));
  console.log(
    "\nNet = captured fees (after the 5% conversion haircut) minus claim, rebalance and close costs.\n" +
      "Expectancy is per deployed dollar-day so a book that trades more cannot look better by size alone.",
  );
}
