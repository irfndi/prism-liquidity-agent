/**
 * Deterministic offline small-book economics experiment (issue #590).
 *
 * Compares sizing, hold-horizon, and idle-redeploy assumptions on a fixed
 * $127 / 3-slot book over a fixed snapshot/trade fixture set. Uses the
 * production pure sizing and cost functions (`engine/entry-sizing.ts`,
 * `engine/execution-reality.ts`, `engine/pnl.ts`) and the SOL-aware idle
 * capital helper (`engine/book-economics.ts`). No network, wallet, clock, or
 * environment reads; `generatedAtMs` is null. No live config default changes.
 */

import { GAS_RESERVE_LAMPORTS, SOL_MINT } from "./constants.js";
import {
  belowEffectiveMinTicket,
  computeEntrySizeUsd,
  computeSlotAwareEntrySizeUsd,
  dynamicMaxEntrySizeUsd,
  effectiveEntryMinTicketUsd,
} from "./entry-sizing.js";
import {
  DEFAULT_PAPER_RENT_LOCK_LAMPORTS,
  decomposePnl,
  modelEntryOverhead,
  modelExitSettlementShortfall,
  type EntryOverhead,
} from "./execution-reality.js";
import { clmmPositionValue } from "./pnl.js";
import { computeIdleCapitalBreakdown } from "./book-economics.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const YEAR_MS = 365 * DAY_MS;
const HOUR_MS = 60 * 60 * 1000;

type HoldHours = 1 | 2.1 | 4;
type SizingMode = "wallet-fraction" | "slot-aware";
type IdleRedeployMode = "off" | "sol-aware" | "usdc-only";
type Lane = "normal" | "launch_runner";

const BOOK = {
  equityUsd: 127,
  solPriceUsd: 60,
  slots: 3,
  entrySizeFloorUsd: 10,
  entrySizeWalletFraction: 0.8,
  entrySizeTvlFraction: 0.005,
  minEntrySizePct: 0.1,
  maxEntrySizeUsd: 10_000,
  swapCostPct: 0.005,
  txCostUsd: 0.001,
  priorityFeeUsd: 0.001,
  harvestCostUsd: 0.01,
  exitBaseShortfallBps: 50,
  maxExitImpactPct: 5,
  windowDays: 7,
} as const;

const THRESHOLDS = {
  minNetAfterCostPnlUsd: 0,
  maxDrawdownPct: 20,
  minAverageDeploymentPct: 40,
  maxSingleTicketSharePct: 40,
} as const;

interface TradeFixture {
  readonly id: string;
  readonly lane: Lane;
  readonly poolAddress: string;
  readonly tvlUsd: number;
  readonly binStep: number;
  readonly feeAprPct: number;
  readonly timeInRangePct: number;
  readonly arrivedAtMs: number;
  readonly entryPrice: number;
  readonly activeBinId: number;
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly markMovePctByHoldHours: Readonly<Record<HoldHours, number>>;
}

const NORMAL_APRS = [280, 420, 650, 520] as const;
const RUNNER_APRS = [3200, 4800, 6500, 8000] as const;
const NORMAL_MARK_MOVES: ReadonlyArray<Readonly<Record<HoldHours, number>>> = [
  { 1: -0.1, 2.1: -0.25, 4: -0.5 },
  { 1: 0.15, 2.1: 0.3, 4: 0.55 },
  { 1: -0.2, 2.1: -0.4, 4: -0.75 },
  { 1: 0.05, 2.1: 0.1, 4: 0.2 },
];
const RUNNER_MARK_MOVES: ReadonlyArray<Readonly<Record<HoldHours, number>>> = [
  { 1: 0.6, 2.1: 1.2, 4: 2.0 },
  { 1: -0.9, 2.1: -1.8, 4: -3.0 },
  { 1: 0.3, 2.1: 0.6, 4: 1.0 },
  { 1: -1.2, 2.1: -2.4, 4: -4.0 },
];
const NORMAL_TVLS = [120_000, 180_000, 90_000, 220_000] as const;
const RUNNER_TVLS = [45_000, 70_000, 55_000, 85_000] as const;

/** Fixed deterministic fixture set: 224 opportunities across ~6.7d (varied spacing). */
function buildFixtures(): ReadonlyArray<TradeFixture> {
  const fixtures: TradeFixture[] = [];
  const spacingMinutes = [30, 45, 60, 40, 50, 35] as const;
  let arrivedAtMs = 0;
  for (let index = 0; index < 224; index += 1) {
    const lane: Lane = index % 3 === 0 ? "launch_runner" : "normal";
    const bucket = index % 4;
    const isRunner = lane === "launch_runner";
    fixtures.push({
      id: `${lane}-${index}`,
      lane,
      poolAddress: `SmallBookPool${String(index).padStart(3, "0")}`,
      tvlUsd: isRunner ? RUNNER_TVLS[bucket]! : NORMAL_TVLS[bucket]!,
      binStep: bucket % 2 === 0 ? 100 : 80,
      feeAprPct: isRunner ? RUNNER_APRS[bucket]! : NORMAL_APRS[bucket]!,
      timeInRangePct: isRunner ? (bucket % 2 === 0 ? 0.68 : 0.76) : 0.84,
      arrivedAtMs,
      entryPrice: 1,
      activeBinId: 5000,
      lowerBinId: 4985,
      upperBinId: 5015,
      markMovePctByHoldHours: isRunner ? RUNNER_MARK_MOVES[bucket]! : NORMAL_MARK_MOVES[bucket]!,
    });
    arrivedAtMs += spacingMinutes[index % spacingMinutes.length]! * 60 * 1000;
  }
  return fixtures;
}

const FIXTURES = buildFixtures();

interface ArmConfig {
  readonly id: string;
  readonly label: string;
  readonly minEntrySizeUsd: number;
  readonly maxEntrySizePct: number;
  readonly maxPerPoolAllocationPct: number;
  readonly sizingMode: SizingMode;
  readonly holdHours: HoldHours;
  readonly idleRedeployMode: IdleRedeployMode;
}

const BASE_ARM = {
  minEntrySizeUsd: 10,
  maxEntrySizePct: 0.4,
  maxPerPoolAllocationPct: 0.4,
  sizingMode: "wallet-fraction",
  holdHours: 2.1,
  idleRedeployMode: "off",
} satisfies Pick<
  ArmConfig,
  | "minEntrySizeUsd"
  | "maxEntrySizePct"
  | "maxPerPoolAllocationPct"
  | "sizingMode"
  | "holdHours"
  | "idleRedeployMode"
>;

const ARMS: ReadonlyArray<ArmConfig> = [
  { id: "baseline", label: "baseline ($10 floor, 40% cap, wallet-fraction, 2.1h)", ...BASE_ARM },
  { id: "floor_15", label: "$15 min ticket floor", ...BASE_ARM, minEntrySizeUsd: 15 },
  { id: "floor_25", label: "$25 min ticket floor", ...BASE_ARM, minEntrySizeUsd: 25 },
  { id: "floor_35", label: "$35 min ticket floor", ...BASE_ARM, minEntrySizeUsd: 35 },
  {
    id: "slot_aware_floor_10",
    label: "slot-aware sizing, $10 floor",
    ...BASE_ARM,
    sizingMode: "slot-aware",
  },
  {
    id: "slot_aware_floor_25",
    label: "slot-aware sizing, $25 floor",
    ...BASE_ARM,
    minEntrySizeUsd: 25,
    sizingMode: "slot-aware",
  },
  {
    id: "slot_aware_floor_35",
    label: "slot-aware sizing, $35 floor",
    ...BASE_ARM,
    minEntrySizeUsd: 35,
    sizingMode: "slot-aware",
  },
  {
    id: "maxpct_0.5",
    label: "MAX_ENTRY_SIZE_PCT 0.5 (wallet-fraction, $25 floor)",
    ...BASE_ARM,
    minEntrySizeUsd: 25,
    maxEntrySizePct: 0.5,
  },
  {
    id: "maxpct_0.6",
    label: "MAX_ENTRY_SIZE_PCT 0.6 (wallet-fraction, $25 floor)",
    ...BASE_ARM,
    minEntrySizeUsd: 25,
    maxEntrySizePct: 0.6,
  },
  {
    id: "maxpct_0.6_alloc_0.6",
    label: "MAX_ENTRY_SIZE_PCT 0.6 + MAX_PER_POOL_ALLOCATION_PCT 0.6 (wallet-fraction)",
    ...BASE_ARM,
    minEntrySizeUsd: 25,
    maxEntrySizePct: 0.6,
    maxPerPoolAllocationPct: 0.6,
  },
  {
    id: "hold_1h",
    label: "hold 1h (slot-aware, $25 floor)",
    ...BASE_ARM,
    minEntrySizeUsd: 25,
    sizingMode: "slot-aware",
    holdHours: 1,
  },
  {
    id: "hold_4h",
    label: "hold 4h (slot-aware, $25 floor)",
    ...BASE_ARM,
    minEntrySizeUsd: 25,
    sizingMode: "slot-aware",
    holdHours: 4,
  },
  {
    id: "idle_off",
    label: "hold 4h, wallet-fraction, $10 floor (idle redeploy off)",
    ...BASE_ARM,
    sizingMode: "wallet-fraction",
    holdHours: 4,
  },
  {
    id: "idle_usdc_only",
    label: "hold 4h, wallet-fraction, $10 floor; idle redeploy with USDC-only idle capital",
    ...BASE_ARM,
    sizingMode: "wallet-fraction",
    holdHours: 4,
    idleRedeployMode: "usdc-only",
  },
  {
    id: "idle_sol_aware",
    label: "hold 4h, wallet-fraction, $10 floor; idle redeploy with SOL-aware idle capital",
    ...BASE_ARM,
    sizingMode: "wallet-fraction",
    holdHours: 4,
    idleRedeployMode: "sol-aware",
  },
];

interface OpenPosition {
  readonly fixture: TradeFixture;
  readonly openedAtMs: number;
  readonly closesAtMs: number;
  readonly sizeUsd: number;
  readonly entryOverhead: EntryOverhead;
}

interface EquitySample {
  readonly atMs: number;
  readonly equityUsd: number;
  readonly deployedUsd: number;
}

export interface SmallBookArmResult {
  readonly arm: ArmConfig;
  readonly tradesOpened: number;
  readonly normalTrades: number;
  readonly runnerTrades: number;
  readonly tradesSkippedMinTicket: number;
  readonly tradesSkippedSlots: number;
  readonly tradesSkippedCash: number;
  readonly idleRedeploys: number;
  readonly totalTicketsUsd: number;
  readonly grossFeesUsd: number;
  readonly netAfterCostPnlUsd: number;
  readonly netAfterCostPnlPct: number | null;
  readonly grossFeeYieldOnDeployedPct: number | null;
  readonly maxDrawdownPct: number;
  readonly averageDeployedUsd: number;
  readonly averageDeploymentPct: number;
  readonly maxSingleTicketSharePct: number;
  readonly verdict: "PASS" | "FAIL";
  readonly failedChecks: ReadonlyArray<string>;
}

export interface SmallBookEconomicsResult {
  readonly schemaVersion: 1;
  readonly deterministic: true;
  readonly generatedAtMs: null;
  readonly book: typeof BOOK;
  readonly fixtures: {
    readonly count: number;
    readonly lanes: Readonly<Record<Lane, number>>;
    readonly windowDays: number;
  };
  readonly thresholds: typeof THRESHOLDS;
  readonly arms: ReadonlyArray<SmallBookArmResult>;
  readonly recommendation: string;
  readonly note: string;
}

function markPriceForHold(fixture: TradeFixture, holdHours: HoldHours): number {
  const movePct = fixture.markMovePctByHoldHours[holdHours];
  return fixture.entryPrice * (1 + movePct / 100);
}

function markPositionUsd(position: OpenPosition, arm: ArmConfig, atMs: number): number {
  const span = Math.max(1, position.closesAtMs - position.openedAtMs);
  const fraction = Math.min(1, Math.max(0, (atMs - position.openedAtMs) / span));
  const movePct = position.fixture.markMovePctByHoldHours[arm.holdHours] * fraction;
  const currentPrice = position.fixture.entryPrice * (1 + movePct / 100);
  return clmmPositionValue({
    sizeUsd: position.sizeUsd,
    anchorPrice: position.fixture.entryPrice,
    anchorBinId: position.fixture.activeBinId,
    currentPrice,
    lowerBinId: position.fixture.lowerBinId,
    upperBinId: position.fixture.upperBinId,
    binStep: position.fixture.binStep,
    entryAmountXUsd: position.sizeUsd / 2,
    entryAmountYUsd: position.sizeUsd / 2,
  }).lpValueUsd;
}

function solveIdleCapitalUsd(mode: IdleRedeployMode, cashUsd: number): number {
  if (mode === "off" || mode === "usdc-only") {
    return computeIdleCapitalBreakdown({
      paperTrading: false,
      holdings: new Map(),
      prices: new Map([[SOL_MINT, BOOK.solPriceUsd]]),
      nativeSolLamports: 0n,
    }).idleCapitalUsd;
  }
  const lamports = BigInt(
    Math.max(0, Math.floor((Math.max(0, cashUsd) / BOOK.solPriceUsd) * 1_000_000_000)),
  );
  return computeIdleCapitalBreakdown({
    paperTrading: false,
    holdings: new Map(),
    prices: new Map([[SOL_MINT, BOOK.solPriceUsd]]),
    nativeSolLamports: lamports,
    gasReserveLamports: GAS_RESERVE_LAMPORTS,
  }).idleCapitalUsd;
}

interface ClosedPositionAccounting {
  readonly markUsd: number;
  readonly grossFeesUsd: number;
  readonly exitCostsUsd: number;
  readonly realizedPnlUsd: number;
}

function closePositionAccounting(position: OpenPosition, arm: ArmConfig): ClosedPositionAccounting {
  const holdDays = arm.holdHours / 24;
  const ageMs = arm.holdHours * HOUR_MS;
  const currentPrice = markPriceForHold(position.fixture, arm.holdHours);
  const mark = clmmPositionValue({
    sizeUsd: position.sizeUsd,
    anchorPrice: position.fixture.entryPrice,
    anchorBinId: position.fixture.activeBinId,
    currentPrice,
    lowerBinId: position.fixture.lowerBinId,
    upperBinId: position.fixture.upperBinId,
    binStep: position.fixture.binStep,
    entryAmountXUsd: position.sizeUsd / 2,
    entryAmountYUsd: position.sizeUsd / 2,
  });
  const grossFeesUsd =
    position.sizeUsd *
    (position.fixture.feeAprPct / 100) *
    (ageMs / YEAR_MS) *
    position.fixture.timeInRangePct;
  const nonMajorLegValueUsd = mark.lpValueUsd * 0.5;
  const exitSettlement = modelExitSettlementShortfall({
    positionValueUsd: mark.lpValueUsd,
    nonMajorLegValueUsd,
    poolTvlUsd: position.fixture.tvlUsd,
    binStep: position.fixture.binStep,
    swapCostPct: BOOK.swapCostPct,
    baseShortfallBps: BOOK.exitBaseShortfallBps,
    maxImpactPct: BOOK.maxExitImpactPct,
    txCostUsd: BOOK.txCostUsd,
  });
  const exitGasUsd = BOOK.txCostUsd + BOOK.harvestCostUsd * holdDays;
  const exitCostsUsd =
    exitSettlement.totalSlippageAndShortfallUsd +
    exitSettlement.extraSettlementTxCostUsd +
    exitGasUsd;
  const decomposition = decomposePnl({
    grossFeesUsd,
    swapFeesUsd: grossFeesUsd,
    farmRewardsUsd: 0,
    ilAndLvrUsd: mark.lpValueUsd - position.sizeUsd,
    slippageAndShortfallUsd:
      position.entryOverhead.swapCostUsd + exitSettlement.slippageUsd + exitSettlement.shortfallUsd,
    gasAndRentUsd:
      position.entryOverhead.txGasUsd +
      position.entryOverhead.priorityFeeUsd +
      exitGasUsd +
      exitSettlement.extraSettlementTxCostUsd,
  });
  return {
    markUsd: mark.lpValueUsd,
    grossFeesUsd,
    exitCostsUsd,
    realizedPnlUsd: decomposition.netPnlUsd,
  };
}

// oxlint-disable-next-line complexity -- deterministic sequential book simulation (sizing, closes, idle redeploy, drawdown).
function simulateArm(arm: ArmConfig): SmallBookArmResult {
  let cashUsd = BOOK.equityUsd;
  let lockedRentUsd = 0;
  let realizedPnlUsd = 0;
  let grossFeesUsd = 0;
  let totalTicketsUsd = 0;
  let tradesOpened = 0;
  let normalTrades = 0;
  let runnerTrades = 0;
  let tradesSkippedMinTicket = 0;
  let tradesSkippedSlots = 0;
  let tradesSkippedCash = 0;
  let idleRedeploys = 0;
  let maxSingleTicketSharePct = 0;
  const openPositions: OpenPosition[] = [];
  const queue: TradeFixture[] = [];
  const samples: EquitySample[] = [];
  const gasReserveUsd = (Number(GAS_RESERVE_LAMPORTS) / 1e9) * BOOK.solPriceUsd;

  const equityAt = (atMs: number): number => {
    const openValue = openPositions.reduce(
      (sum, position) => sum + markPositionUsd(position, arm, atMs),
      0,
    );
    return cashUsd + lockedRentUsd + openValue;
  };
  const deployedAt = (): number =>
    openPositions.reduce((sum, position) => sum + position.sizeUsd, 0);
  const recordSample = (atMs: number): void => {
    const sample: EquitySample = {
      atMs,
      equityUsd: equityAt(atMs),
      deployedUsd: deployedAt(),
    };
    const last = samples.at(-1);
    if (last !== undefined && last.atMs === sample.atMs) samples[samples.length - 1] = sample;
    else samples.push(sample);
  };

  // oxlint-disable-next-line complexity -- deterministic open/close/redeploy event loop with cash, rent, and mark accounting.
  const tryOpen = (
    fixture: TradeFixture,
    atMs: number,
    options: { readonly fromIdleRedeploy?: boolean; readonly idleCapitalUsd?: number } = {},
  ): boolean => {
    if (openPositions.length >= BOOK.slots) {
      tradesSkippedSlots += 1;
      return false;
    }
    const equityUsd = equityAt(atMs);
    const walletBalanceUsd =
      options.fromIdleRedeploy === true && options.idleCapitalUsd !== undefined
        ? Math.min(cashUsd, options.idleCapitalUsd)
        : cashUsd;
    if (!(equityUsd > 0) || !(walletBalanceUsd > 0)) {
      tradesSkippedCash += 1;
      return false;
    }
    const effectiveMinTicket = effectiveEntryMinTicketUsd({
      entrySizeFloorUsd: BOOK.entrySizeFloorUsd,
      minEntrySizeUsd: arm.minEntrySizeUsd,
      minEntrySizePct: BOOK.minEntrySizePct,
      equityUsd,
    });
    const maxEntry = dynamicMaxEntrySizeUsd({
      equityUsd,
      maxEntrySizeUsd: BOOK.maxEntrySizeUsd,
      maxEntrySizePct: arm.maxEntrySizePct,
    });
    const allocationCap = equityUsd * arm.maxPerPoolAllocationPct;
    const cap = Math.min(maxEntry, allocationCap);
    const sizeUsd =
      arm.sizingMode === "slot-aware"
        ? computeSlotAwareEntrySizeUsd({
            walletBalanceUsd,
            gasReserveUsd,
            remainingSlots: BOOK.slots - openPositions.length,
            minTicketUsd: effectiveMinTicket,
            maxEntryUsd: cap,
            maxPoolAllocationUsd: allocationCap,
            poolTvlUsd: fixture.tvlUsd,
            tvlFraction: BOOK.entrySizeTvlFraction,
          })
        : Math.min(
            computeEntrySizeUsd({
              walletBalanceUsd,
              tvlUsd: fixture.tvlUsd,
              maxSizeUsd: cap,
              floorUsd: BOOK.entrySizeFloorUsd,
              walletFraction: BOOK.entrySizeWalletFraction,
              tvlFraction: BOOK.entrySizeTvlFraction,
            }),
            cap,
            walletBalanceUsd,
          );
    if (
      !(sizeUsd > 0) ||
      belowEffectiveMinTicket(sizeUsd, {
        entrySizeFloorUsd: BOOK.entrySizeFloorUsd,
        minEntrySizeUsd: arm.minEntrySizeUsd,
        minEntrySizePct: BOOK.minEntrySizePct,
        equityUsd,
      })
    ) {
      tradesSkippedMinTicket += 1;
      return false;
    }
    const entryOverhead = modelEntryOverhead({
      positionSizeUsd: sizeUsd,
      swapCostPct: BOOK.swapCostPct,
      txCostUsd: BOOK.txCostUsd,
      priorityFeeUsd: BOOK.priorityFeeUsd,
      rentLockLamports: DEFAULT_PAPER_RENT_LOCK_LAMPORTS,
      solPriceUsd: BOOK.solPriceUsd,
    });
    const requiredCashUsd = sizeUsd + entryOverhead.nonRefundableUsd + entryOverhead.rentLockUsd;
    if (requiredCashUsd > cashUsd + 1e-9) {
      tradesSkippedCash += 1;
      return false;
    }
    cashUsd -= requiredCashUsd;
    lockedRentUsd += entryOverhead.rentLockUsd;
    maxSingleTicketSharePct = Math.max(maxSingleTicketSharePct, (sizeUsd / equityUsd) * 100);
    totalTicketsUsd += sizeUsd;
    tradesOpened += 1;
    if (fixture.lane === "launch_runner") runnerTrades += 1;
    else normalTrades += 1;
    if (options.fromIdleRedeploy === true) idleRedeploys += 1;
    openPositions.push({
      fixture,
      openedAtMs: atMs,
      closesAtMs: atMs + arm.holdHours * HOUR_MS,
      sizeUsd,
      entryOverhead,
    });
    return true;
  };

  const closeDue = (atMs: number): void => {
    const due = openPositions.filter((position) => position.closesAtMs <= atMs);
    for (const position of due) {
      const accounting = closePositionAccounting(position, arm);
      cashUsd +=
        accounting.markUsd +
        accounting.grossFeesUsd -
        accounting.exitCostsUsd +
        position.entryOverhead.rentLockUsd;
      lockedRentUsd = Math.max(0, lockedRentUsd - position.entryOverhead.rentLockUsd);
      realizedPnlUsd += accounting.realizedPnlUsd;
      grossFeesUsd += accounting.grossFeesUsd;
      const index = openPositions.indexOf(position);
      if (index >= 0) openPositions.splice(index, 1);
    }
  };

  const drainQueue = (atMs: number): void => {
    if (arm.idleRedeployMode === "off") return;
    while (queue.length > 0 && openPositions.length < BOOK.slots) {
      const idleCapitalUsd = solveIdleCapitalUsd(arm.idleRedeployMode, cashUsd);
      const candidate = queue[0]!;
      if (idleCapitalUsd <= 0) {
        queue.shift();
        continue;
      }
      const equityUsd = equityAt(atMs);
      const effectiveMinTicket = effectiveEntryMinTicketUsd({
        entrySizeFloorUsd: BOOK.entrySizeFloorUsd,
        minEntrySizeUsd: arm.minEntrySizeUsd,
        minEntrySizePct: BOOK.minEntrySizePct,
        equityUsd,
      });
      if (idleCapitalUsd < effectiveMinTicket) break;
      queue.shift();
      tryOpen(candidate, atMs, { fromIdleRedeploy: true, idleCapitalUsd });
    }
  };

  const sortedFixtures = [...FIXTURES].sort((left, right) => left.arrivedAtMs - right.arrivedAtMs);
  let fixtureIndex = 0;
  const windowEndMs = BOOK.windowDays * DAY_MS;
  recordSample(0);
  let guard = 0;
  while (
    fixtureIndex < sortedFixtures.length ||
    openPositions.length > 0 ||
    (arm.idleRedeployMode !== "off" && queue.length > 0 && openPositions.length < BOOK.slots)
  ) {
    guard += 1;
    if (guard > 10_000) break;
    const nextArrivalMs = sortedFixtures[fixtureIndex]?.arrivedAtMs ?? Number.POSITIVE_INFINITY;
    const nextCloseMs = openPositions.reduce(
      (min, position) => Math.min(min, position.closesAtMs),
      Number.POSITIVE_INFINITY,
    );
    const atMs = Math.min(nextArrivalMs, nextCloseMs);
    if (!Number.isFinite(atMs)) {
      drainQueue(windowEndMs);
      break;
    }
    closeDue(atMs);
    while (
      fixtureIndex < sortedFixtures.length &&
      sortedFixtures[fixtureIndex]!.arrivedAtMs === atMs
    ) {
      const fixture = sortedFixtures[fixtureIndex]!;
      fixtureIndex += 1;
      const opened = tryOpen(fixture, atMs);
      if (!opened && openPositions.length >= BOOK.slots) queue.push(fixture);
    }
    drainQueue(atMs);
    recordSample(atMs);
  }
  const lastSampleMs = samples.at(-1)?.atMs ?? 0;
  const endMs = Math.max(windowEndMs, lastSampleMs);
  if (lastSampleMs < endMs) {
    recordSample(endMs);
  }

  let deployedIntegral = 0;
  let equityIntegral = 0;
  let peakEquity = samples[0]?.equityUsd ?? BOOK.equityUsd;
  let maxDrawdownPct = 0;
  for (let index = 0; index < samples.length; index += 1) {
    const sample = samples[index]!;
    peakEquity = Math.max(peakEquity, sample.equityUsd);
    if (peakEquity > 0) {
      maxDrawdownPct = Math.max(
        maxDrawdownPct,
        ((peakEquity - sample.equityUsd) / peakEquity) * 100,
      );
    }
    const next = samples[index + 1];
    if (next === undefined) continue;
    const dt = Math.max(0, next.atMs - sample.atMs);
    deployedIntegral += ((sample.deployedUsd + next.deployedUsd) / 2) * dt;
    equityIntegral += ((sample.equityUsd + next.equityUsd) / 2) * dt;
  }
  const averageDeployedUsd = endMs > 0 ? deployedIntegral / endMs : 0;
  const averageEquityUsd = endMs > 0 ? equityIntegral / endMs : BOOK.equityUsd;
  const averageDeploymentPct =
    averageEquityUsd > 0 ? (averageDeployedUsd / averageEquityUsd) * 100 : 0;
  const netAfterCostPnlPct = totalTicketsUsd > 0 ? (realizedPnlUsd / totalTicketsUsd) * 100 : null;
  const grossFeeYieldOnDeployedPct =
    totalTicketsUsd > 0 ? (grossFeesUsd / totalTicketsUsd) * 100 : null;
  const failedChecks: string[] = [];
  if (!(realizedPnlUsd >= THRESHOLDS.minNetAfterCostPnlUsd)) {
    failedChecks.push(`net-after-cost $${realizedPnlUsd.toFixed(2)} < $0`);
  }
  if (!(maxDrawdownPct <= THRESHOLDS.maxDrawdownPct)) {
    failedChecks.push(`drawdown ${maxDrawdownPct.toFixed(1)}% > ${THRESHOLDS.maxDrawdownPct}%`);
  }
  if (!(averageDeploymentPct >= THRESHOLDS.minAverageDeploymentPct)) {
    failedChecks.push(
      `deployment ${averageDeploymentPct.toFixed(1)}% < ${THRESHOLDS.minAverageDeploymentPct}%`,
    );
  }
  if (!(maxSingleTicketSharePct <= THRESHOLDS.maxSingleTicketSharePct)) {
    failedChecks.push(
      `ticket share ${maxSingleTicketSharePct.toFixed(1)}% > ${THRESHOLDS.maxSingleTicketSharePct}%`,
    );
  }
  if (tradesOpened === 0) failedChecks.push("no trades opened");
  return {
    arm,
    tradesOpened,
    normalTrades,
    runnerTrades,
    tradesSkippedMinTicket,
    tradesSkippedSlots,
    tradesSkippedCash,
    idleRedeploys,
    totalTicketsUsd,
    grossFeesUsd,
    netAfterCostPnlUsd: realizedPnlUsd,
    netAfterCostPnlPct,
    grossFeeYieldOnDeployedPct,
    maxDrawdownPct,
    averageDeployedUsd,
    averageDeploymentPct,
    maxSingleTicketSharePct,
    verdict: failedChecks.length === 0 ? "PASS" : "FAIL",
    failedChecks,
  };
}

function buildRecommendation(arms: ReadonlyArray<SmallBookArmResult>): string {
  const passing = arms.filter((arm) => arm.verdict === "PASS");
  if (passing.length > 0) {
    const best = [...passing].sort(
      (left, right) => right.netAfterCostPnlUsd - left.netAfterCostPnlUsd,
    )[0]!;
    return (
      `Best passing arm: ${best.arm.id} (net $${best.netAfterCostPnlUsd.toFixed(2)}, ` +
      `drawdown ${best.maxDrawdownPct.toFixed(1)}%, deployment ${best.averageDeploymentPct.toFixed(1)}%). ` +
      "Paper-validate before any operator config change; no live defaults were changed by this harness."
    );
  }
  const riskOk = arms.filter(
    (arm) =>
      arm.maxDrawdownPct <= THRESHOLDS.maxDrawdownPct &&
      arm.maxSingleTicketSharePct <= THRESHOLDS.maxSingleTicketSharePct,
  );
  const leastBad = [...(riskOk.length > 0 ? riskOk : arms)].sort(
    (left, right) => right.netAfterCostPnlUsd - left.netAfterCostPnlUsd,
  )[0]!;
  return (
    `No arm clears the net-after-cost threshold on the fixed full-cost model; ` +
    `closest risk-compliant arm is ${leastBad.arm.id} (net $${leastBad.netAfterCostPnlUsd.toFixed(2)}, ` +
    `deployment ${leastBad.averageDeploymentPct.toFixed(1)}%, drawdown ${leastBad.maxDrawdownPct.toFixed(1)}%). ` +
    "Keep live defaults unchanged; the dominant drag is round-trip swap/shortfall cost, not ticket size alone. " +
    "Operator sizing/hold changes require paper evidence with measured fees."
  );
}

/** Run the deterministic small-book economics experiment. */
export function runSmallBookEconomicsExperiment(): SmallBookEconomicsResult {
  const arms = ARMS.map(simulateArm);
  const lanes: Record<Lane, number> = { normal: 0, launch_runner: 0 };
  for (const fixture of FIXTURES) lanes[fixture.lane] += 1;
  return {
    schemaVersion: 1,
    deterministic: true,
    generatedAtMs: null,
    book: BOOK,
    fixtures: {
      count: FIXTURES.length,
      lanes,
      windowDays: BOOK.windowDays,
    },
    thresholds: THRESHOLDS,
    arms,
    recommendation: buildRecommendation(arms),
    note:
      "Deterministic offline fixture experiment (not live paper evidence). Entry overhead is decomposed: " +
      "refundable rent is cash-locked and returned at close, only non-refundable swap/tx/priority plus exit " +
      "swap/shortfall/gas debit PnL. Hold arms assume linear in-range fee accrual over the fixed hold window; " +
      "fees are swept at exit (no conversion cost under the default compound destination). " +
      "No live config defaults are changed.",
  };
}
