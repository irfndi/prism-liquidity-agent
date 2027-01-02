/**
 * On-demand soak probe for the wired Blood kernel families.
 *
 * A 24h canary soak can show aggregate `calls > 0` while a rare family never
 * actually executed. This module dispatches one representative fixture per
 * wired family through the same production wiring functions (worker + shadow
 * path) and reports, from the per-family soak counters, which families ran and
 * whether Blood agreed with the TypeScript oracle. It changes no production
 * call site and forces `PRISM_BLOOD_KERNEL_WORKER=1` +
 * `PRISM_BLOOD_KERNEL_SHADOW=1` for its own dispatch.
 */
import { TOKEN_2022_PROGRAM_ID } from "@solana/spl-token";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  bloodKernelShadowStats,
  type BloodKernelFamilyStats,
  type BloodKernelWorker,
} from "./blood-kernels-worker.js";
import {
  binUtilizationRequest,
  capitalExitRequest,
  downtrendGuardRequest,
  entryBandRequest,
  fallingKnifeRequest,
  feeDecayRequest,
  marketGateRequest,
  minTicketRequest,
  runBloodEntryBatch,
  runnerProvenanceRequest,
  solBidLaneRequest,
  tvlThresholdRequest,
  volumeAuthRequest,
} from "./blood-entry-kernels.js";
import { evaluateClmmPaperVerdictRows } from "./blood-clmm-paper-kernels.js";
import { SOL_MINT } from "./constants.js";
import { evaluateNetEvEntryKernel } from "./blood-net-ev-kernels.js";
import { evaluateQuoteAllowlistKernel } from "./blood-quote-allowlist-kernels.js";
import { volatilityPriceBpsMilliKernel } from "./blood-config-units-kernels.js";
import { isBlizzDisqualifiedKernel } from "./blood-copy-signal-kernels.js";
import { epochSampleComparableKernel } from "./blood-epoch-kernels.js";
import { evaluateExitImpactBlocksKernel } from "./blood-exit-impact-kernels.js";
import { evaluateFeeIlExitKernel } from "./blood-fee-il-kernels.js";
import { resolveMarketStageEntryPolicyKernel } from "./blood-market-stage-kernels.js";
import { resolveNormalBelowSpotBidAskPlanKernel } from "./blood-normal-bidask-kernels.js";
import { opsRiskGuardsKernel } from "./blood-ops-market-guards-kernels.js";
import {
  authorizeCompanionCommandKernel,
  clampedPriorityFeeKernel,
  driftGateRejectedKernel,
  laneCapAllowsKernel,
  resolveRiskWalletReserveKernel,
  screenToken2022MintsKernel,
  versionPolicyBlocksActionKernel,
} from "./blood-policy-kernels.js";
import { deriveCapitalPolicyKernel } from "./capital-policy-kernels.js";
import { applyRiskBudgetKellyPrimary } from "./blood-lp-sizing-kernels.js";
import { evaluatePoolScoreKernel } from "./blood-pool-score-kernels.js";
import { buildSystemOneReportKernel } from "./systemone-report-kernel.js";
import { evaluateSettlementProbePlanKernel } from "./blood-probe-kernels.js";
import { evaluateStatsSourceComparableKernel } from "./blood-provenance-kernels.js";
import { adjustedRebalanceBenefitCentsKernel } from "./blood-rebalance-force-kernels.js";
import { robinhoodKernels } from "./blood-robinhood-kernels.js";
import { evaluateTaProfitFloorKernel } from "./blood-ta-profit-floor-kernels.js";
import { evaluateTrailingTakeProfit } from "./blood-trailing-tp-kernels.js";
import { launchPositionExit } from "./blood-launch-exit-kernels.js";
import { nextTrailingBreachCountKernel } from "./cycle/decide-guards-kernels.js";
import {
  attributionEnterIndexBatch,
  holdBucketBatch,
  winStreakKernel,
} from "./blood-analytics-kernels.js";
import { advancePositionRangeStatsPrimary } from "./blood-range-stats-kernels.js";
import { evaluatePromotionReadinessPrimary } from "./promotion-readiness.js";
import { evaluateTaEnterBlocked } from "./cycle/blood-ta-enter-guard.js";
import { isMaxPositionAgeBreached } from "./max-position-age.js";
import {
  computeCooldownArmKernel,
  evaluateMakerUnwindKernel,
  evaluateShortfallBlocksKernel,
  evaluateTremorExitKernel,
  type CooldownArmKernelInput,
} from "./cycle/blood-exit-pipeline.js";
import { settlementLegsFixedUsd } from "./autonomous/settlement-execution.js";
import type { ExitCooldownConfig } from "./cooldown.js";
import type { MakerUnwindConfig, MakerUnwindInput } from "./maker-unwind.js";
import type { TaSignal } from "./ta-signals.js";

export const PROBED_BLOOD_KERNEL_FAMILIES = [
  "exit-ta-guards",
  "volume-auth",
  "bin-utilization",
  "market-gate",
  "downtrend-guard",
  "entry-band",
  "runner-guards",
  "sol-bid",
  "ticket-sizing",
  "tremor-exit",
  "low-yield",
  "cooldown",
  "cooldown-win",
  "shortfall",
  "maker-unwind",
  "policy-guards",
  "companion-guard",
  "wallet-reserve",
  "tx-priority",
  "strategy-guards",
  "systemone",
  "version-policy",
  "token2022",
  "capital",
  "capital-policy",
  "risk-budget-kelly",
  "tvl-threshold",
  "clmm-paper",
  "fee-decay",
  "fee-il",
  "config-units",
  "exit-impact",
  "falling-knife",
  "ta-profit-floor",
  "copy-signal",
  "rebalance-force",
  "market-stage",
  "pool-score",
  "ops-market-guards",
  "normal-bidask",
  "probe",
  "robinhood",
  "robinhood-permissions",
  "epoch",
  "provenance",
  "small-predicates",
  "trailing-tp",
  "launch-exit",
  "decide-guards",
  "analytics",
  "scoring",
  "range-stats",
  "net-ev",
  "quote-allowlist",
] as const;

type ProbedBloodKernelFamily = (typeof PROBED_BLOOD_KERNEL_FAMILIES)[number];

interface BloodKernelProbeFamilyReport {
  readonly family: string;
  /** True when the family's representative actually reached the worker. */
  readonly executed: boolean;
  /** True when the representative executed with zero mismatches/fallbacks. */
  readonly agreed: boolean;
  readonly calls: number;
  readonly mismatches: number;
  readonly fallbacks: number;
  readonly lastMismatchAt: string | null;
  readonly p95LatencyMs: number;
}

export interface BloodKernelProbeReport {
  readonly ok: boolean;
  readonly workerEnabled: boolean;
  readonly shadowEnabled: boolean;
  readonly families: readonly BloodKernelProbeFamilyReport[];
}

export interface BloodKernelProbeOptions {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Probe only these families (default: every wired family). */
  readonly families?: readonly string[] | undefined;
}

type KernelDeps = {
  readonly worker?: BloodKernelWorker | undefined;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly pool?: string | undefined;
};

const PROBE_BASE_MINT = "probe-base-mint";

const TA_SIGNAL: TaSignal = {
  percentB: 1.1,
  supertrendDirection: "down",
  supportPrice: null,
  brokenSupport: false,
  atSupport: false,
  athProximity: 0.99,
  extendedTop: true,
};

const COOLDOWN_CONFIG: ExitCooldownConfig = {
  oorCooldownMs: 4 * 3_600_000,
  repeatOorCooldownMs: 12 * 3_600_000,
  maxOorCooldownExits: 3,
  feeDensityCooldowns: true,
  feeDensityCooldownMinMs: 30 * 60_000,
  feeDensityHighPct: 0.002,
  feeDensityLowPct: 0.0002,
  lossCapCooldownMs: 12 * 3_600_000,
};

const LOW_YIELD_ARM: CooldownArmKernelInput = {
  trigger: "low-yield",
  targetPoolAddress: "probe-pool",
  existingCooldown: null,
  existingOorCount: 1,
  minReentryMs: 300_000,
  winAware: false,
  winEligible: false,
  winReentryCooldownMs: 300_000,
  winReentryMinNetUsd: 0.05,
  exitReason: "[low-yield] thin fees",
  realizedPnlUsd: -1.2,
  config: COOLDOWN_CONFIG,
  feeDensityPpmPerDay: 900,
  nowMs: 1_000_000,
};

const COOLDOWN_WIN_ARM: CooldownArmKernelInput = {
  trigger: null,
  targetPoolAddress: "probe-pool",
  existingCooldown: null,
  existingOorCount: 1,
  minReentryMs: 2 * 3_600_000,
  winAware: true,
  winEligible: true,
  winReentryCooldownMs: 300_000,
  winReentryMinNetUsd: 0.05,
  exitReason: "[tp-target] take profit",
  realizedPnlUsd: 1.25,
  config: COOLDOWN_CONFIG,
  feeDensityPpmPerDay: null,
  nowMs: 2_500_000,
};

const TREMOR_CONFIG = { minDrops: 2, dropPct: 0.05, bouncePct: 0.025 };

const CLMM_PAPER_RAYDIUM_ROW = {
  name: "probe-raydium",
  is_venue: true,
  price_pos: true,
  tick_pos: true,
  fee_rate_pos: true,
  volume_pos: true,
  fee_apr_known: true,
  age_known: true,
  tvl: 2_083_187,
  fee_apr: 80_000,
  age: 9_600,
  tvl_floor: 2_000_000,
  fee_apr_floor: 5_000,
  age_floor: 2_400,
  expected_admitted: true,
};

const MAKER_INPUT: MakerUnwindInput = {
  oorSide: "below",
  activeBinId: 100,
  binStep: 20,
  hasTokenX: true,
  isQuoteStableOrSolX: false,
  positionSizeUsd: 125.5,
  unrealizedPnlBps: -320,
  recentDriftBps: -120,
  estimatedTakerImpactBps: 80,
  baseFeeRateBps: 45,
  relistGasCostUsd: 0.42,
  unwindStartedAtMs: null,
  nowMs: 1_000_000,
  lossCapBreached: false,
};

const MAKER_CONFIG: Partial<MakerUnwindConfig> = {
  enabled: true,
  widthBins: 6,
  maxTimeoutMs: 1_800_000,
  maxLossBps: -500,
  minExpectedSaveBps: 30,
  maxDowntrendBps: -300,
};

const SHORTFALL_INPUT = {
  amountAtomic: 1_000_000n,
  decimals: 6,
  inputPriceUsd: 2.5,
  outAmountAtomic: 20_000_000n,
  solPriceUsd: 100,
  maxBps: 500,
};

const SYSTEMONE_OPTIONS = {
  days: 7,
  minSamples: 20,
  threshold: 0.35,
  dailyBudgetUsd: 0,
  nowMs: 2_000_000,
} as const;

type FamilyExercise = (deps: KernelDeps) => Promise<void | boolean>;

const FAMILY_EXERCISES: Readonly<Record<ProbedBloodKernelFamily, FamilyExercise>> = {
  "exit-ta-guards": async (deps) => {
    await evaluateTaEnterBlocked(true, TA_SIGNAL, deps);
  },
  "volume-auth": async (deps) => {
    await runBloodEntryBatch(
      [
        volumeAuthRequest("probe-volume-auth", [
          { name: "below", measured: true, authMilli: 400, floorMilli: 850 },
        ]),
      ],
      deps,
    );
  },
  "bin-utilization": async (deps) => {
    await runBloodEntryBatch(
      [
        binUtilizationRequest("probe-bin-utilization", [
          { name: "rich", binKnown: true, activeCount: 80, totalBins: 100, thresholdBps: 4000 },
        ]),
      ],
      deps,
    );
  },
  "market-gate": async (deps) => {
    const request = marketGateRequest("probe-market-gate", [
      {
        name: "pool-a",
        feesMicro: 1_000_000n,
        volumeMicro: 5_000_000n,
        tvlMicro: 100_000_000n,
        minAprPpm: 100_000,
        minTurnoverPpm: 100_000,
        maxTurnoverPpm: 5_000_000,
      },
    ]);
    const decisions = request.read(await runBloodEntryBatch([request], deps));
    return (
      decisions["pool-a"]?.feeAprBelow === false &&
      decisions["pool-a"].turnoverBelow === true &&
      decisions["pool-a"].turnoverAbove === false
    );
  },
  "downtrend-guard": async (deps) => {
    const request = downtrendGuardRequest("probe-downtrend-guard", [
      {
        name: "leg-0",
        input: {
          isMajor: false,
          tokenSymbol: "AAA",
          tokenMcapUsd: 100_000,
          drawdownFrom24hHighPct: 0.45,
          priceChange1hPct: 0.02,
          priceChange24hPct: -0.2,
          minTokenMcapUsd: 250_000,
        },
      },
    ]);
    const decisions = request.read(await runBloodEntryBatch([request], deps));
    const decision = decisions["leg-0"];
    return decision?.combined === 1 && decision.chart === 2 && decision.mcap === 1;
  },
  "entry-band": async (deps) => {
    await runBloodEntryBatch(
      [entryBandRequest("probe-entry-band", [{ name: "fits", dipOffset: -13, halfWidth: 5 }])],
      deps,
    );
  },
  "runner-guards": async (deps) => {
    await runBloodEntryBatch(
      [
        runnerProvenanceRequest("probe-runner-provenance", [
          {
            name: "launch",
            modeEnabled: true,
            isLaunch: true,
            inLaunchScan: true,
            runner: false,
          },
        ]),
      ],
      deps,
    );
  },
  "sol-bid": async (deps) => {
    await runBloodEntryBatch(
      [solBidLaneRequest("probe-sol-bid", [{ name: "paper", enabled: true, paper: true }])],
      deps,
    );
  },
  "ticket-sizing": async (deps) => {
    await runBloodEntryBatch(
      [
        minTicketRequest("probe-min-ticket", [
          {
            name: "entry",
            sizeUsd: 5,
            input: {
              minEntrySizeUsd: 10,
              minEntrySizePct: 0.0001,
              equityUsd: 1_000,
            },
          },
        ]),
      ],
      deps,
    );
  },
  "tremor-exit": async (deps) => {
    await evaluateTremorExitKernel(
      {
        positionId: "probe-tremor",
        state: undefined,
        pnlPct: -0.06,
        nowMs: 1_000_000,
        config: TREMOR_CONFIG,
      },
      deps,
    );
  },
  "low-yield": async (deps) => {
    await computeCooldownArmKernel(LOW_YIELD_ARM, deps);
  },
  cooldown: async (deps) => {
    await computeCooldownArmKernel(LOW_YIELD_ARM, deps);
  },
  "cooldown-win": async (deps) => {
    await computeCooldownArmKernel(COOLDOWN_WIN_ARM, deps);
  },
  shortfall: async (deps) => {
    const legs = settlementLegsFixedUsd(SHORTFALL_INPUT);
    await evaluateShortfallBlocksKernel(
      { spot: legs.spot, quoted: legs.quoted, maxBps: SHORTFALL_INPUT.maxBps },
      deps,
    );
  },
  "maker-unwind": async (deps) => {
    await evaluateMakerUnwindKernel(MAKER_INPUT, MAKER_CONFIG, deps);
  },
  "policy-guards": async (deps) => {
    await laneCapAllowsKernel(2, 3, deps);
  },
  "companion-guard": async (deps) => {
    await authorizeCompanionCommandKernel(
      {
        chatId: "42",
        allowlistedChatIds: ["42"],
        command: "status",
        mutationsEnabled: false,
        nowMs: 1_000_000,
      },
      deps,
    );
  },
  "wallet-reserve": async (deps) => {
    await resolveRiskWalletReserveKernel(
      {
        portfolioValueUsd: 1000,
        recentPnlUsd: -150,
        maxDrawdownPct: 0.1,
        positionSizeUsd: 200,
        maxAllocationPct: 0.1,
        existingExposureUsd: 0,
      },
      deps,
    );
  },
  "tx-priority": async (deps) => {
    await clampedPriorityFeeKernel(
      { computeUnitLimit: 200_000, microLamports: 50_000, maxFeeLamports: 100_000 },
      deps,
    );
  },
  "strategy-guards": async (deps) => {
    await driftGateRejectedKernel(-12, -8, deps);
  },
  systemone: async (deps) => {
    await buildSystemOneReportKernel([], SYSTEMONE_OPTIONS, deps);
  },
  "version-policy": async (deps) => {
    await versionPolicyBlocksActionKernel("ENTER", { blocksEnter: true }, deps);
  },
  token2022: async (deps) => {
    await screenToken2022MintsKernel(
      [
        {
          owner: TOKEN_2022_PROGRAM_ID,
          data: decodableToken2022MintBytes(),
          options: { allowTransferFeeTokens: false },
        },
      ],
      deps,
    );
  },
  "capital-policy": async (deps) => {
    await deriveCapitalPolicyKernel(
      {
        enabled: true,
        equityUsd: 5_000,
        perPositionPct: 0.25,
        deployedPct: 0.8,
        overhead: { rentUsd: 9, entryTxUsd: 10, wrapUsd: 10, prepSlippagePct: 0.005 },
        overheadMultiple: 2,
        staticMinTicketUsd: 10,
        staticTicketCeilingUsd: 500,
        staticMaxPositions: 12,
      },
      deps,
    );
  },
  "risk-budget-kelly": async (deps) => {
    const result = await applyRiskBudgetKellyPrimary(
      {
        riskBudget: {
          equityUsd: 5_000,
          maxRiskPerTradePct: 0.02,
          stopLossPct: 0.12,
          roundTripCostPct: 0.02,
          fixedOverheadUsd: 0.01,
        },
        fractionalKelly: {
          winRate: 0.6,
          avgWinPct: 0.1,
          avgLossPct: 0.06,
          sampleCount: 50,
        },
        staticCeilingUsd: 500,
      },
      deps,
    );
    // Exact oracle pins for this representative: risk
    // (5,000 × 0.02 − 0.01) / (0.12 + 0.02) = 714.214285…, Kelly clamps to
    // 1.0, and the $500 static ceiling caps the final size. A bounded but
    // wrong native answer (e.g. zeros with a 1.0 multiplier) must fail.
    return (
      result !== null &&
      result.riskBudgetSizeMicroUsd === 714_214_285 &&
      result.kellyMultiplierBps === 10_000 &&
      result.finalSizeMicroUsd === 500_000_000
    );
  },
  capital: async (deps) => {
    const request = capitalExitRequest("probe-capital", [
      {
        name: "probe-capital",
        currentValueUsd: 90,
        depositedUsd: 100,
        highestValueUsd: 100,
        stopLossPct: 0.05,
        trailingStopPct: 0.1,
      },
    ]);
    const batch = await runBloodEntryBatch([request], deps);
    const decision = request.read(batch)["probe-capital"];
    return decision !== undefined && decision.stopFires && !decision.trailingFires;
  },
  "tvl-threshold": async (deps) => {
    const request = tvlThresholdRequest("probe-tvl-threshold", [
      {
        name: "probe-tvl-threshold",
        tvlMicro: 1_000_000n,
        floorMicro: 500_000n,
        thresholdMicro: 2_000_000n,
        entryMicro: 1_500_000n,
        minSharePpm: 5_000,
        maxSharePpm: 50_000,
        minPoolTvlMicro: 500_000_000n,
        maxPoolTvlMicro: 25_000_000_000n,
      },
    ]);
    const batch = await runBloodEntryBatch([request], deps);
    const decision = request.read(batch)["probe-tvl-threshold"];
    return (
      decision !== undefined &&
      !decision.belowFloor &&
      !decision.aboveTwoX &&
      decision.belowMinShare &&
      !decision.aboveMaxShare &&
      !decision.insideDepthBand &&
      decision.emptyBand
    );
  },
  "clmm-paper": async (deps) => {
    const verdicts = await evaluateClmmPaperVerdictRows(
      "raydium_candidates",
      [CLMM_PAPER_RAYDIUM_ROW],
      deps,
    );
    return verdicts.get("probe-raydium") === true;
  },
  "fee-decay": async (deps) => {
    const request = feeDecayRequest("probe-fee-decay", [
      {
        name: "probe-fee-decay",
        enabled: true,
        normalLane: true,
        measured: true,
        holdBias: false,
        inRangeNonUnderwater: true,
        ageMs: 900_000,
        minAgeMs: 900_000,
        prevPeakCents: 10_000,
        currentCents: 2_499,
        decayBps: 2_500,
      },
    ]);
    const batch = await runBloodEntryBatch([request], deps);
    const decision = request.read(batch)["probe-fee-decay"];
    return decision !== undefined && decision.peakCents === 10_000 && decision.fires;
  },
  "fee-il": async (deps) => {
    return (
      (await evaluateFeeIlExitKernel(
        {
          model: {
            feesMicroUsd: 1_411_660_909_100n,
            tvlMicroUsd: 100_000_000_000_000n,
            ratioPpt: 1_020_000_000_000n,
            elapsedMs: 600_000n,
            concPpb: 4_000_000_000n,
            hasDrift: true,
            binStep: 10n,
          },
          feesMeasured: true,
          mature: true,
          binUtilizationKnown: true,
          ilProtectionEnabled: true,
          minFeeIlRatioPpb: 1_200_000_000n,
          candidateThresholdPpb: 1_800_000_000n,
        },
        deps,
      )) === true
    );
  },
  "config-units": async (deps) => {
    return (await volatilityPriceBpsMilliKernel(1_000, 25, deps)) === 25_000;
  },
  "exit-impact": async (deps) => {
    const outcome = await evaluateExitImpactBlocksKernel(
      { spotFixed: 29_730_000_000_000n, quotedFixed: 25_060_000_000_000n, maxPct: 0.05 },
      deps,
    );
    return outcome.status === "ok" && outcome.blocked === true;
  },
  "falling-knife": async (deps) => {
    const request = fallingKnifeRequest("probe-falling-knife", [
      {
        name: "probe-falling-knife",
        driftKnown: true,
        changePct: -0.03,
        hasNonMajorLeg: true,
        nowMs: 1_000_000_000,
      },
    ]);
    const batch = await runBloodEntryBatch([request], deps);
    const decision = request.read(batch)["probe-falling-knife"];
    return (
      decision !== undefined &&
      decision.available &&
      !decision.blocked &&
      decision.mode === "none" &&
      decision.trippedAtMs === null
    );
  },
  "ta-profit-floor": async (deps) => {
    const decision = await evaluateTaProfitFloorKernel(
      { netPnlUsd: 1, minNetUsd: 0.5, minNetPct: 0.01, depositedUsd: 50 },
      deps,
    );
    return (
      decision.available &&
      decision.minNetPctCents === 50 &&
      decision.effectiveMinNetCents === 50 &&
      decision.passes
    );
  },
  "copy-signal": async (deps) => {
    return (await isBlizzDisqualifiedKernel("do_not_copy", deps)) === true;
  },
  "rebalance-force": async (deps) => {
    return (
      (await adjustedRebalanceBenefitCentsKernel(
        { netBenefitUsd: 10, crystallizedUsd: 3, crystallizationFactor: 0.5 },
        deps,
      )) === 850
    );
  },
  "market-stage": async (deps) => {
    const decision = await resolveMarketStageEntryPolicyKernel(
      { enabled: true, stage: "thin", feeFloorMult: 1, sizeMult: 1 },
      deps,
    );
    return (
      decision.action === "throttle" &&
      decision.blockEnter === false &&
      decision.feeFloorMult === 1 &&
      decision.sizeMult === 1
    );
  },
  "pool-score": async (deps) => {
    const verdict = await evaluatePoolScoreKernel(
      {
        depthKnown: true,
        depthUsd: 1_000_000,
        turnoverMilli: 1_000,
        feeBps: 50,
        feeCeilingBps: 200,
        feesMeasured: true,
        ageKnown: true,
        ageHours: 168,
        snapshotsProvided: true,
        validSnapshots: 12,
        volume24hUsd: 1_000_000,
        weightedCenti: 7_500,
      },
      deps,
    );
    return verdict !== null && verdict.penaltyBps === 10_000 && verdict.finalCenti === 7_500;
  },
  "ops-market-guards": async (deps) => {
    const verdict = await opsRiskGuardsKernel(
      { isEnter: true, halted: false, poolPresent: true, openInPool: 1, maxPerPool: 3 },
      deps,
    );
    return verdict !== null && !verdict.haltBlocks && !verdict.poolCapBlocks;
  },
  "normal-bidask": async (deps) => {
    const plan = await resolveNormalBelowSpotBidAskPlanKernel(
      {
        activeBinId: 5_000,
        binStep: 100,
        halfWidthBins: 20,
        dipOffsetPct: 0.03,
        maxBins: 70,
        minBandBins: 60,
        isMajor: false,
        enabled: true,
      },
      deps,
    );
    return (
      plan !== null &&
      plan.lowerBinId === 4937 &&
      plan.upperBinId === 4996 &&
      plan.bandBins === 60 &&
      plan.dipOffsetBins === 3
    );
  },
  probe: async (deps) => {
    const plan = await evaluateSettlementProbePlanKernel(1_000_000n, deps);
    const chunks = plan?.map((chunk) => `${chunk.chunkAtomic}:${chunk.remainderAtomic}`).join(",");
    return chunks === "500000:500000,250000:750000,125000:875000";
  },
  robinhood: async (deps) => {
    const verdict = await robinhoodKernels.fee(
      {
        baseFeePerGas: 10_000_000_000n,
        maxPriorityFeePerGas: 2_000_000_000n,
        maxFeePerGas: 30_000_000_000n,
        gasLimit: 210_000,
        feeBudgetWei: 10_000_000_000_000_000n,
      },
      deps,
    );
    return (
      verdict !== null &&
      verdict.feeCapOk &&
      verdict.effectivePriorityFee === 2_000_000_000n &&
      verdict.budgetOk
    );
  },
  "robinhood-permissions": async (deps) => {
    const descriptor = await robinhoodKernels.descriptor(
      {
        network: "mainnet",
        eip155ChainId: 4_663,
        nativeAssetDecimals: 18,
        stockTokenDecimals: 18,
      },
      deps,
    );
    return descriptor !== null && descriptor.chainIdOk && descriptor.descriptorOk;
  },
  epoch: async (deps) => {
    return (await epochSampleComparableKernel(10, 10, 5, deps)) === true;
  },
  provenance: async (deps) => {
    return (
      (await evaluateStatsSourceComparableKernel(
        { source: "datapi", provider: undefined },
        { source: "datapi", provider: undefined },
        deps,
      )) === true
    );
  },
  "small-predicates": async (deps) => {
    return (
      (await isMaxPositionAgeBreached(
        { positionMode: "normal", ageMs: 604_800_000, maxAgeMs: 604_800_000 },
        deps,
      )) === true
    );
  },
  "trailing-tp": async (deps) => {
    const verdict = await evaluateTrailingTakeProfit(
      {
        depositedUsd: 100,
        currentEquityUsd: 112,
        peakEquityUsd: 120,
        activationPct: 0.05,
        dropPct: 0.03,
      },
      deps,
    );
    return verdict.exit === true && verdict.armed === true;
  },
  "decide-guards": async (deps) => {
    const next = await nextTrailingBreachCountKernel(
      { isLaunch: false, breached: true, previous: 0 },
      { worker: deps.worker, env: deps.env },
    );
    return next === 1;
  },
  analytics: async (deps) => {
    const [bucket] = await holdBucketBatch([3_600_000], deps);
    const [pick] = await attributionEnterIndexBatch(
      [{ tsDesc: [1_000, 500], openedAtMs: 1_200, lookbackMs: 1_000, skewMs: 300 }],
      deps,
    );
    const streaks = await winStreakKernel([true, false, true, true], deps);
    return (
      bucket === "1-6h" &&
      pick === 0 &&
      streaks.maxWinStreak === 2 &&
      streaks.currentWinStreak === 2
    );
  },
  scoring: async (deps) => {
    const report = await evaluatePromotionReadinessPrimary(
      {
        sourceReadable: true,
        sourceReason: null,
        binaryVersion: "0.23.2",
        maxSupportedSchemaVersion: 1,
        schema: {
          schemaVersion: 1,
          userVersion: 1,
          integrityOk: true,
          requiredTablesPresent: true,
          missingTables: [],
        },
        positions: [],
        auditCounts: { ok: 0, drift: 0, unpriced: 0, rentUnaccounted: 0 },
      },
      {
        minLiveDays: 90,
        minPricedCloses: 100,
        minProfitFactor: 1.1,
        maxDrawdownPct: 20,
        minMeanNetPnlUsd: 0,
      },
      1_800_000_000_000,
      { worker: deps.worker, env: deps.env },
    );
    return report.ready === false && report.code !== "invalid_thresholds";
  },
  "range-stats": async (deps) => {
    const next = await advancePositionRangeStatsPrimary(
      { inRangeMs: 0, trackedRangeMs: 0, lastObservedAtMs: 0 },
      { nowMs: 60_000, inRange: true },
      { worker: deps.worker, env: deps.env },
    );
    return next.inRangeMs === 60_000 && next.trackedRangeMs === 60_000;
  },
  "launch-exit": async (deps) => {
    const now = 1_800_000_000_000;
    const verdict = await launchPositionExit(
      {
        createdAtMs: now - 6 * 3_600_000,
        now,
        timeboxHours: 6,
        volumeDecayExitPct: 0.1,
        drawdownPct: 0.25,
        currentFees1hUsd: 20,
        peakFees1hUsd: 100,
        currentValueUsd: 100,
        peakValueUsd: 100,
        feeIlExitFires: false,
        staleExitMinutes: 20,
        outOfRangeSinceMs: null,
        feesMeasuredFresh: true,
      },
      deps,
    );
    return verdict.exit === true && verdict.reason === "timebox";
  },
  "net-ev": async (deps) => {
    const decision = await evaluateNetEvEntryKernel(
      {
        measuredStableDailyFeesUsd: 5,
        rangeShare: 0.5,
        holdHours: 2,
        priceVolBps: 120,
        binStepBps: 100,
        rangeWidthBins: 40,
        ticketSizeUsd: 100,
        roundTripCostBps: 129,
        minNetUsd: 0,
        minFeeToCostRatio: 1,
      },
      deps,
    );
    return decision.outcome === "reject";
  },
  "quote-allowlist": async (deps) => {
    const decision = await evaluateQuoteAllowlistKernel(
      {
        tokenX: PROBE_BASE_MINT,
        tokenY: SOL_MINT,
        tokenXSymbol: "WIF",
        tokenYSymbol: "SOL",
        allowedQuoteMints: undefined,
      },
      deps,
    );
    return decision.allowed;
  },
};

function decodableToken2022MintBytes(): Buffer {
  const data = Buffer.alloc(166);
  data.writeUInt8(6, 44);
  data.writeUInt8(1, 45);
  data.writeUInt8(1, 165);
  return data;
}

function isProbedFamily(family: string): family is ProbedBloodKernelFamily {
  return PROBED_BLOOD_KERNEL_FAMILIES.some((known) => known === family);
}

// oxlint-disable-next-line complexity -- baseline-delta projection of one family's counters.
function probeFamilyReport(
  family: string,
  before: BloodKernelFamilyStats | undefined,
  after: BloodKernelFamilyStats | undefined,
  verificationFailed = false,
): BloodKernelProbeFamilyReport {
  const calls = Math.max(0, (after?.calls ?? 0) - (before?.calls ?? 0));
  const shadowMismatches = Math.max(0, (after?.mismatches ?? 0) - (before?.mismatches ?? 0));
  const mismatches = shadowMismatches + (verificationFailed ? 1 : 0);
  const fallbacks = Math.max(0, (after?.fallbacks ?? 0) - (before?.fallbacks ?? 0));
  return {
    family,
    executed: calls > 0,
    agreed: calls > 0 && mismatches === 0 && fallbacks === 0,
    calls,
    mismatches,
    fallbacks,
    lastMismatchAt:
      mismatches > 0
        ? shadowMismatches > 0
          ? (after?.lastMismatchAt ?? null)
          : new Date().toISOString()
        : null,
    // The p95 window is process-wide for the family, not a per-probe delta.
    p95LatencyMs: after?.p95LatencyMs ?? 0,
  };
}

/**
 * Dispatch one representative fixture per selected wired family through the
 * persistent worker + shadow comparison and report per-family execution and
 * agreement from the soak counters.
 */
export async function probeBloodKernelFamilies(
  options: BloodKernelProbeOptions = {},
): Promise<BloodKernelProbeReport> {
  const baseEnv = options.env ?? process.env;
  const env = {
    ...baseEnv,
    [BLOOD_KERNEL_WORKER_FLAG]: "1",
    [BLOOD_KERNEL_SHADOW_FLAG]: "1",
  };
  const requested: readonly string[] = options.families ?? PROBED_BLOOD_KERNEL_FAMILIES;
  const unknown = requested.filter((family) => !isProbedFamily(family));
  if (unknown.length > 0) {
    throw new Error(`unknown kernel family: ${unknown.join(", ")}`);
  }
  const selected = PROBED_BLOOD_KERNEL_FAMILIES.filter((family) => requested.includes(family));
  const deps: KernelDeps = { worker: options.worker, env };
  const baseline = bloodKernelShadowStats(env).families;
  const verificationFailures = new Set<string>();
  for (const family of selected) {
    try {
      if ((await FAMILY_EXERCISES[family](deps)) === false) verificationFailures.add(family);
    } catch {
      // Primary families throw on worker failure; the soak counters above
      // already recorded the fallback, and the report marks the family not ok.
    }
  }
  const stats = bloodKernelShadowStats(env);
  const families = selected.map((family) =>
    probeFamilyReport(
      family,
      baseline[family],
      stats.families[family],
      verificationFailures.has(family),
    ),
  );
  return {
    ok: families.length > 0 && families.every((family) => family.executed && family.agreed),
    workerEnabled: stats.workerEnabled,
    shadowEnabled: stats.shadowEnabled,
    families,
  };
}
