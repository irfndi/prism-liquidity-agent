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
  downtrendGuardRequest,
  entryBandRequest,
  marketGateRequest,
  minTicketRequest,
  runBloodEntryBatch,
  runnerProvenanceRequest,
  solBidLaneRequest,
  volumeAuthRequest,
} from "./blood-entry-kernels.js";
import {
  authorizeCompanionCommandKernel,
  buildSystemOneReportKernel,
  clampedPriorityFeeKernel,
  driftGateRejectedKernel,
  laneCapAllowsKernel,
  resolveRiskWalletReserveKernel,
  screenToken2022MintsKernel,
  versionPolicyBlocksActionKernel,
} from "./blood-policy-kernels.js";
import { evaluateTaEnterBlocked } from "./cycle/blood-ta-enter-guard.js";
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
    return decision?.combined === 1 && decision.chart === 0 && decision.mcap === 1;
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
