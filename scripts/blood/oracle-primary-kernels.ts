// Frozen-oracle outputs for the two Blood-primary market admission families
// (`market-gate`, `downtrend-guard`). Shared by the bench oracle helper and
// the test-only `prism-blood-kernels serve` stand-in.
import { z } from "zod";
import type { JsonValue } from "../../engine/types.js";
import { capitalKernelRow } from "./oracle-capital-exit.js";
import { feeDecayKernelRow } from "./oracle-fee-decay.js";
import {
  feeAprBelowFloorMicro,
  turnoverAboveCeilingMicro,
  turnoverBelowFloorMicro,
} from "./oracle-market-gate.js";
import { tvlThresholdKernelRow } from "./oracle-tvl-threshold.js";
import { trailingTpKernelRow } from "./oracle-trailing-tp.js";
import { launchExitKernelRow } from "./oracle-launch-exit.js";
import { downtrendGuardVerdictBps, mcapFloorVerdictMicro } from "./oracle-downtrend-guard.js";
import {
  feeIlExactCandidateFeeLegPasses,
  feeIlExactEnterBlocked,
  feeIlExactExitFires,
  type FeeIlExactInput,
} from "./oracle-fee-il.js";
import {
  effectiveCyclesForDurationOracle,
  isHighVolatilityPriceBpsMilliOracle,
  volatilityPriceBpsMilliOracle,
} from "./oracle-config-units.js";
import {
  blizzBoostIncludedCodeOracle,
  blizzVerdictDisqualifiesCodeOracle,
  followerActionCodeOracle,
} from "./oracle-copy-signal.js";
import {
  adjustedBenefitCentsOracle,
  rebalanceBenefitOkOracle,
  rebalanceForceOkOracle,
} from "./oracle-rebalance-force.js";
import { exitImpactBlocksUnitsOracle } from "./oracle-exit-impact.js";
import { resolveMarketStageEntryPolicyOracle } from "./oracle-market-stage.js";
import { poolScoreFinalCentiOracle, poolScorePenaltyBpsOracle } from "./oracle-pool-score.js";
import {
  SETTLEMENT_IMPACT_PROBE_DIVISORS,
  isUsableProbeChunk,
  settlementProbeChunk,
  settlementProbeRemainder,
} from "./probe-spec.js";
import {
  eip1559EffectivePriorityFee,
  eip1559FeeCapOk,
  eip1559MaxTxFeeWithinBudget,
  marketSessionOpen,
  marketWindowOpen,
  robinhoodChainIdOk,
  robinhoodDescriptorOk,
  robinhoodTransferRestrictionAllows,
  stockDecimalsOk,
  stockLotFloor,
  stockLotOrderBaseUnits,
  stockLotRemainder,
  stockWholeToBaseUnits,
  unixWeekdayUtc,
} from "./robinhood-spec.js";
import {
  configEpochBucketOracle,
  epochCandidatePrecedesOracle,
  epochLookbackStartOracle,
  epochSampleComparableOracle,
  epochWindowContainsOracle,
} from "./oracle-epoch.js";
import {
  hasCompatibleMeasuredStatsSourceOracle,
  isMeasuredStatsSourceOracle,
  provenanceSourceNameOf,
} from "./oracle-provenance.js";
import type { ConfigHistoryEvent } from "../../engine/config-history.js";
import { oracleAnalyticsOutput } from "./oracle-analytics.js";

const fallingKnifeCaseArgSchema = z.object({
  name: z.string(),
  has_non_major: z.boolean(),
  drift_known: z.boolean(),
  change_known: z.boolean(),
  change_bps: z.number(),
  drop_floor_bps: z.number(),
  hysteresis_bps: z.number(),
  has_last_trip: z.boolean(),
  last_trip_at_ms: z.number(),
  now_ms: z.number(),
  cooldown_ms: z.number(),
});

const taFloorArgSchema = z.object({
  name: z.string(),
  deployed_cents: z.number(),
  min_net_usd_cents: z.number(),
  min_net_bps: z.number(),
});

const taGateArgSchema = z.object({
  name: z.string(),
  known: z.boolean(),
  net_neg: z.boolean(),
  net_mag_cents: z.number(),
  deployed_cents: z.number(),
  min_net_usd_cents: z.number(),
  min_net_bps: z.number(),
});

const taProfitFloorArgSchema = z.object({
  floor: z.array(taFloorArgSchema),
  gate: z.array(taGateArgSchema),
});

// oxlint-disable-next-line complexity -- test shim mirrors the frozen kernel branches.
function oracleFallingKnifeRow(c: z.infer<typeof fallingKnifeCaseArgSchema>) {
  const recovery = Math.max(c.drop_floor_bps - c.hysteresis_bps, 0);
  const changeRecovered = c.change_known && c.change_bps > -recovery;
  const activeWindow =
    c.has_last_trip &&
    (c.now_ms < c.last_trip_at_ms || c.now_ms - c.last_trip_at_ms < c.cooldown_ms);
  const freshTrip =
    !c.drift_known && c.has_non_major && c.change_known && c.change_bps < -c.drop_floor_bps;
  let mode = 0;
  if (c.has_non_major) {
    if (activeWindow) mode = changeRecovered ? 0 : 2;
    else if (freshTrip) mode = 1;
  }
  return {
    name: c.name,
    blocked: mode !== 0,
    mode,
    tripped_at_ms: mode === 1 ? c.now_ms : mode === 2 ? c.last_trip_at_ms : null,
    recovered: c.has_non_major && activeWindow && changeRecovered,
  };
}

function oracleFallingKnifeOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(fallingKnifeCaseArgSchema) }).parse(args);
  return JSON.stringify(cases.map(oracleFallingKnifeRow));
}

function oracleTaProfitFloorOutput(args: JsonValue): string {
  const { floor, gate } = taProfitFloorArgSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of floor) {
    const deployed = BigInt(c.deployed_cents);
    const bps = BigInt(c.min_net_bps);
    const pctFloor = (deployed * bps + 5_000n) / 10_000n;
    const usdFloor = BigInt(c.min_net_usd_cents);
    rows.push({
      family: "floor",
      name: c.name,
      min_net_pct_cents: Number(pctFloor),
      effective_min_net_cents: Number(usdFloor > pctFloor ? usdFloor : pctFloor),
    });
  }
  for (const c of gate) {
    const netMag = BigInt(c.net_mag_cents);
    const deployed = BigInt(c.deployed_cents);
    const minUsd = BigInt(c.min_net_usd_cents);
    const minBps = BigInt(c.min_net_bps);
    const signedLoss = c.net_neg && netMag > 0n ? netMag : 0n;
    rows.push({
      family: "gate",
      name: c.name,
      passes:
        c.known && signedLoss === 0n && minUsd <= netMag && deployed * minBps <= netMag * 10_000n,
    });
  }
  return JSON.stringify(rows);
}

const marketGateCaseArgSchema = z.object({
  name: z.string(),
  fees_micro: z.number(),
  volume_micro: z.number(),
  tvl_micro: z.number(),
  min_apr_ppm: z.number(),
  min_turnover_ppm: z.number(),
  max_turnover_ppm: z.number(),
});

const guardCombinedArgSchema = z.object({
  name: z.string(),
  is_major: z.boolean(),
  guard_enabled: z.boolean(),
  token_known: z.boolean(),
  token_mcap_micro: z.number(),
  floor_known: z.boolean(),
  min_mcap_micro: z.number(),
  drawdown_known: z.boolean(),
  drawdown_bps: z.number(),
  change24h_known: z.boolean(),
  change24h_bps: z.number(),
  change1h_known: z.boolean(),
  change1h_bps: z.number(),
});

type GuardCombinedArg = z.infer<typeof guardCombinedArgSchema>;

function combinedVerdict(row: GuardCombinedArg): number {
  if (row.is_major) return 0;
  const mcapMicro = row.token_known ? BigInt(row.token_mcap_micro) : null;
  const floorMicro = row.floor_known ? BigInt(row.min_mcap_micro) : null;
  if (mcapFloorVerdictMicro(mcapMicro, floorMicro) === 1) return 1;
  return downtrendGuardVerdictBps(
    row.drawdown_known ? row.drawdown_bps : null,
    row.change24h_known ? row.change24h_bps : null,
    row.change1h_known ? row.change1h_bps : null,
    row.guard_enabled,
  );
}

const capitalCaseArgSchema = z.object({
  name: z.string(),
  deposited_usd: z.number(),
  current_usd: z.number(),
  highest_usd: z.number().nullable(),
  stop_loss_pct: z.number(),
  trailing_stop_pct: z.number(),
  stop_deposited_fixed: z.number(),
  stop_current_fixed: z.number(),
  stop_bps: z.number(),
  trailing_highest_fixed: z.number(),
  trailing_value_fixed: z.number(),
  trailing_bps: z.number(),
});

const feeDecayArgSchema = z.object({
  name: z.string(),
  enabled: z.boolean(),
  normal_lane: z.boolean(),
  measured: z.boolean(),
  hold_bias: z.boolean(),
  in_range_non_underwater: z.boolean(),
  age_ms: z.number().int().nonnegative(),
  min_age_ms: z.number().int().nonnegative(),
  prev_peak_cents: z.number().int().nonnegative(),
  current_cents: z.number().int().nonnegative(),
  decay_bps: z.number().int().nonnegative(),
  expected_peak_cents: z.number().int().nonnegative(),
  expected_fires: z.boolean(),
});

const tvlThresholdArgSchema = z.object({
  name: z.string(),
  tvl_micro: z.number(),
  floor_micro: z.number(),
  floor2_micro: z.number(),
  entry_micro: z.number(),
  min_share_ppm: z.number(),
  max_share_ppm: z.number(),
  min_pool_tvl_micro: z.number(),
  max_pool_tvl_micro: z.number(),
});

const feeIlCaseArgSchema = z.object({
  name: z.string(),
  fees_micro_usd: z.number(),
  tvl_micro_usd: z.number(),
  ratio_ppt: z.number(),
  elapsed_ms: z.number(),
  conc_ppb: z.number(),
  has_drift: z.boolean(),
  bin_step: z.number(),
  min_fee_il_ppb: z.number(),
  candidate_threshold_ppb: z.number(),
  fees_measured: z.boolean(),
  mature: z.boolean(),
  bin_utilization_known: z.boolean(),
  il_protection_enabled: z.boolean(),
});

const configUnitsArgSchema = z.object({
  volatility: z.array(
    z.object({
      name: z.string(),
      stddev_milli_bins: z.number(),
      bin_step_bps: z.number(),
      threshold_bps: z.number(),
    }),
  ),
  cycles: z.array(
    z.object({
      name: z.string(),
      duration_ms: z.number(),
      cycle_ms: z.number(),
    }),
  ),
});

function oracleFeeIlOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(feeIlCaseArgSchema) }).parse(args);
  return JSON.stringify(
    cases.map((c) => {
      const input: FeeIlExactInput = {
        feesMicroUsd: BigInt(c.fees_micro_usd),
        tvlMicroUsd: BigInt(c.tvl_micro_usd),
        ratioPpt: BigInt(c.ratio_ppt),
        elapsedMs: BigInt(c.elapsed_ms),
        concPpb: BigInt(c.conc_ppb),
        hasDrift: c.has_drift,
        binStep: BigInt(c.bin_step),
      };
      return {
        name: c.name,
        exitFires: feeIlExactExitFires(input, {
          feesMeasured: c.fees_measured,
          mature: c.mature,
          binUtilizationKnown: c.bin_utilization_known,
        }),
        enterBlocked: feeIlExactEnterBlocked(
          input,
          c.il_protection_enabled,
          c.fees_measured,
          BigInt(c.min_fee_il_ppb),
        ),
        candidatePasses: feeIlExactCandidateFeeLegPasses(
          input,
          c.fees_measured,
          BigInt(c.candidate_threshold_ppb),
        ),
      };
    }),
  );
}

const copySignalArgSchema = z.object({
  blizz_verdict: z.array(z.object({ name: z.string(), code: z.number().int() })),
  blizz_boost: z.array(
    z.object({ name: z.string(), allowlisted: z.boolean(), code: z.number().int() }),
  ),
  follower_action: z.array(
    z.object({
      name: z.string(),
      local_exit: z.boolean(),
      valid_signal: z.boolean(),
      creator_action: z.number().int(),
    }),
  ),
});

const rebalanceForceArgSchema = z.object({
  adjusted_benefit: z.array(
    z.object({
      name: z.string(),
      net_cents: z.number().int(),
      factor_bps: z.number().int(),
      crystallized_cents: z.number().int(),
    }),
  ),
  benefit_ok: z.array(
    z.object({
      name: z.string(),
      net_cents: z.number().int(),
      factor_bps: z.number().int(),
      crystallized_cents: z.number().int(),
      min_benefit_cents: z.number().int(),
    }),
  ),
  force_ok: z.array(
    z.object({
      name: z.string(),
      net_benefit_cents: z.number().int(),
      force_eligible: z.boolean(),
    }),
  ),
});

function oracleCopySignalOutput(args: JsonValue): string {
  const { blizz_verdict, blizz_boost, follower_action } = copySignalArgSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of blizz_verdict) {
    rows.push({
      family: "blizz_verdict",
      name: c.name,
      verdict: blizzVerdictDisqualifiesCodeOracle(c.code),
    });
  }
  for (const c of blizz_boost) {
    rows.push({
      family: "blizz_boost",
      name: c.name,
      verdict: blizzBoostIncludedCodeOracle(c.allowlisted, c.code),
    });
  }
  for (const c of follower_action) {
    rows.push({
      family: "follower_action",
      name: c.name,
      verdict: followerActionCodeOracle(c.local_exit, c.valid_signal, c.creator_action),
    });
  }
  return JSON.stringify(rows);
}

function oracleRebalanceForceOutput(args: JsonValue): string {
  const { adjusted_benefit, benefit_ok, force_ok } = rebalanceForceArgSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of adjusted_benefit) {
    rows.push({
      family: "adjusted_benefit",
      name: c.name,
      cents: adjustedBenefitCentsOracle(c.net_cents, c.factor_bps, c.crystallized_cents),
    });
  }
  for (const c of benefit_ok) {
    rows.push({
      family: "benefit_ok",
      name: c.name,
      ok: rebalanceBenefitOkOracle(
        c.net_cents,
        c.factor_bps,
        c.crystallized_cents,
        c.min_benefit_cents,
      ),
    });
  }
  for (const c of force_ok) {
    rows.push({
      family: "force_ok",
      name: c.name,
      force: rebalanceForceOkOracle(c.net_benefit_cents, c.force_eligible),
    });
  }
  return JSON.stringify(rows);
}

function oracleConfigUnitsOutput(args: JsonValue): string {
  const { volatility, cycles } = configUnitsArgSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of volatility) {
    const price = volatilityPriceBpsMilliOracle(c.stddev_milli_bins, c.bin_step_bps);
    if (price === null) throw new Error(`config-units oracle rejected ${c.name}`);
    rows.push({
      family: "volatility",
      name: c.name,
      price_bps_milli: price,
      high: isHighVolatilityPriceBpsMilliOracle(
        c.stddev_milli_bins,
        c.bin_step_bps,
        c.threshold_bps,
      ),
    });
  }
  for (const c of cycles) {
    rows.push({
      family: "cycles",
      name: c.name,
      effective_cycles: effectiveCyclesForDurationOracle(c.duration_ms, c.cycle_ms),
    });
  }
  return JSON.stringify(rows);
}

const provenanceArgSchema = z.object({
  cases: z.array(
    z.object({
      name: z.string(),
      current: z.number(),
      reference: z.number(),
    }),
  ),
});

function oracleProvenanceOutput(args: JsonValue): string {
  const { cases } = provenanceArgSchema.parse(args);
  return JSON.stringify(
    cases.map((c) => ({
      name: c.name,
      currentMeasured: isMeasuredStatsSourceOracle(provenanceSourceNameOf(c.current)),
      referenceMeasured: isMeasuredStatsSourceOracle(provenanceSourceNameOf(c.reference)),
      comparable: hasCompatibleMeasuredStatsSourceOracle(
        { source: provenanceSourceNameOf(c.current) },
        { source: provenanceSourceNameOf(c.reference) },
      ),
    })),
  );
}

const epochArgSchema = z.object({
  cases: z.array(
    z.object({
      name: z.string(),
      closed_at_ms: z.number(),
      started_at_ms: z.number(),
      ended_at_ms: z.number().nullable(),
      applied_at_ms: z.array(z.number()),
      opened_at_ms: z.number(),
      flagged_a: z.boolean(),
      started_a_ms: z.number(),
      flagged_b: z.boolean(),
      started_b_ms: z.number(),
      marker_starts_ms: z.array(z.number()),
      applied_starts_ms: z.array(z.number()),
      current_priced: z.number(),
      previous_priced: z.number(),
      min_priced: z.number(),
    }),
  ),
});

function epochHistoryOracle(
  appliedStartsMs: ReadonlyArray<number>,
): ReadonlyArray<ConfigHistoryEvent> {
  return appliedStartsMs.map((appliedAt, index) => ({
    id: `event-${index}`,
    timestamp: appliedAt,
    appliedAt,
    prismVersion: "0.22.0",
    configVersion: index,
    configHash: `hash-${index}`,
    source: "startup",
    label: null,
    changes: [],
    snapshot: {},
  }));
}

function oracleEpochOutput(args: JsonValue): string {
  const { cases } = epochArgSchema.parse(args);
  return JSON.stringify(
    cases.map((c) => ({
      name: c.name,
      contains: epochWindowContainsOracle(c.closed_at_ms, c.started_at_ms, c.ended_at_ms),
      bucket: configEpochBucketOracle(c.applied_at_ms, c.opened_at_ms),
      precedes: epochCandidatePrecedesOracle(
        { flagged: c.flagged_a, startedAtMs: c.started_a_ms },
        { flagged: c.flagged_b, startedAtMs: c.started_b_ms },
      ),
      lookback: epochLookbackStartOracle(
        c.marker_starts_ms.map((startedAtMs) => ({ startedAtMs })),
        epochHistoryOracle(c.applied_starts_ms),
      ),
      comparable: epochSampleComparableOracle(c.current_priced, c.previous_priced, c.min_priced),
    })),
  );
}

const exitImpactLiveArgSchema = z.object({
  live: z.array(
    z.object({
      name: z.string(),
      spot_fixed: z.number(),
      quoted_fixed: z.number(),
      cap_units: z.number(),
    }),
  ),
});

function oracleExitImpactOutput(args: JsonValue): string {
  const { live } = exitImpactLiveArgSchema.parse(args);
  return JSON.stringify(
    live.map((c) => ({
      name: c.name,
      blocked: exitImpactBlocksUnitsOracle(
        BigInt(c.spot_fixed),
        BigInt(c.quoted_fixed),
        BigInt(c.cap_units),
      ),
    })),
  );
}

const marketStageCaseSchema = z.object({
  name: z.string(),
  enabled: z.boolean(),
  stage: z.enum(["growth", "reversal", "crash", "thin", "unknown"]),
  stage_code: z.number().int().nonnegative(),
  fee_floor_mult_bps: z.number().int().nonnegative(),
  size_mult_bps: z.number().int().nonnegative(),
});

const ACTION_CODES = { none: 0, throttle: 1, block: 2 } as const;

function oracleMarketStageOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(marketStageCaseSchema) }).parse(args);
  return JSON.stringify(
    cases.map((c) => {
      const decision = resolveMarketStageEntryPolicyOracle({
        enabled: c.enabled,
        stage: c.stage,
        feeFloorMult: c.fee_floor_mult_bps / 10_000,
        sizeMult: c.size_mult_bps / 10_000,
      });
      return {
        name: c.name,
        action: ACTION_CODES[decision.action],
        blocks_enter: decision.blockEnter,
        fee_floor_mult_bps: Math.round(decision.feeFloorMult * 10_000),
        size_mult_bps: Math.round(decision.sizeMult * 10_000),
      };
    }),
  );
}

const poolScoreCaseSchema = z.object({
  name: z.string(),
  depth_known: z.boolean(),
  depth_usd: z.number(),
  turnover_milli: z.number(),
  fee_bps: z.number(),
  fee_ceiling_bps: z.number(),
  fees_measured: z.boolean(),
  age_known: z.boolean(),
  age_hours: z.number(),
  snapshots_provided: z.boolean(),
  valid_snapshots: z.number(),
  volume24h_usd: z.number(),
  weighted_centi: z.number(),
});

function oraclePoolScoreOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(poolScoreCaseSchema) }).parse(args);
  return JSON.stringify(
    cases.map((c) => {
      const bps = poolScorePenaltyBpsOracle({
        depthUsd: c.depth_known ? c.depth_usd : null,
        turnoverMilli: c.turnover_milli,
        volume24hUsd: c.volume24h_usd,
        feeRateBps: c.fees_measured ? c.fee_bps : null,
        feeRateCeilingBps: c.fee_ceiling_bps,
        ageHours: c.age_known ? c.age_hours : null,
        snapshotsProvided: c.snapshots_provided,
        validSnapshotCount: c.valid_snapshots,
      }).bps;
      const finalCenti = poolScoreFinalCentiOracle(c.weighted_centi, bps);
      return {
        name: c.name,
        penaltyBps: bps,
        finalCenti,
        finalScore: finalCenti / 100,
      };
    }),
  );
}

// oxlint-disable-next-line complexity -- test shim dispatches every frozen primary family.
function oracleCapitalOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(capitalCaseArgSchema) }).parse(args);
  return JSON.stringify(cases.map((c) => capitalKernelRow(c)));
}

function oracleFeeDecayOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(feeDecayArgSchema) }).parse(args);
  return JSON.stringify(cases.map((c) => feeDecayKernelRow(c)));
}

function oracleTvlThresholdOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(tvlThresholdArgSchema) }).parse(args);
  return JSON.stringify(cases.map((c) => tvlThresholdKernelRow(c)));
}

const launchExitArgSchema = z.object({
  name: z.string(),
  peak_fees_known: z.boolean(),
  current_fees_known: z.boolean(),
  drawdown_peak_known: z.boolean(),
  fee_il_exit_fires: z.boolean(),
  stale_out_of_range: z.boolean(),
  stale_fees_fresh: z.boolean(),
  now_ms: z.number().int().nonnegative(),
  created_at_ms: z.number().int().nonnegative(),
  timebox_ms: z.number().int().nonnegative(),
  peak_fees_cents: z.number().int().nonnegative(),
  current_fees_cents: z.number().int().nonnegative(),
  volume_decay_bps: z.number().int().nonnegative(),
  peak_value_cents: z.number().int().nonnegative(),
  current_value_cents: z.number().int().nonnegative(),
  drawdown_bps: z.number().int().nonnegative(),
  stale_oor_since_ms: z.number().int().nonnegative(),
  stale_exit_minutes: z.number().int().nonnegative(),
  expected_reason: z.number().int().min(0).max(5),
  expected_exit: z.boolean(),
});

function oracleLaunchExitOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(launchExitArgSchema) }).parse(args);
  return JSON.stringify(cases.map((c) => launchExitKernelRow(c)));
}

const trailingTpArgSchema = z.object({
  name: z.string(),
  basis_usable: z.boolean(),
  min_net_known: z.boolean(),
  deposited_cents: z.number().int().nonnegative(),
  current_cents: z.number().int().nonnegative(),
  peak_cents: z.number().int().nonnegative(),
  activation_bps: z.number().int().nonnegative(),
  drop_bps: z.number().int().nonnegative(),
  min_net_cents: z.number().int().nonnegative(),
  expected_armed: z.boolean(),
  expected_exit: z.boolean(),
});

function oracleTrailingTpOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(trailingTpArgSchema) }).parse(args);
  return JSON.stringify(cases.map((c) => trailingTpKernelRow(c)));
}

function oracleMarketGateOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(marketGateCaseArgSchema) }).parse(args);
  const rows = cases.map((c) => ({
    name: c.name,
    fee_apr_below: feeAprBelowFloorMicro(BigInt(c.fees_micro), BigInt(c.tvl_micro), c.min_apr_ppm),
    turnover_below: turnoverBelowFloorMicro(
      BigInt(c.volume_micro),
      BigInt(c.tvl_micro),
      c.min_turnover_ppm,
    ),
    turnover_above: turnoverAboveCeilingMicro(
      BigInt(c.volume_micro),
      BigInt(c.tvl_micro),
      c.max_turnover_ppm,
    ),
  }));
  return JSON.stringify(rows);
}

const guardChartArgSchema = z.object({
  name: z.string(),
  guard_enabled: z.boolean(),
  drawdown_known: z.boolean(),
  drawdown_bps: z.number(),
  change24h_known: z.boolean(),
  change24h_bps: z.number(),
  change1h_known: z.boolean(),
  change1h_bps: z.number(),
});

const guardMcapArgSchema = z.object({
  name: z.string(),
  token_known: z.boolean(),
  token_mcap_micro: z.number(),
  floor_known: z.boolean(),
  min_mcap_micro: z.number(),
});

function oracleDowntrendGuardOutput(args: JsonValue): string {
  const { chart, mcap, combined } = z
    .object({
      chart: z.array(guardChartArgSchema).default([]),
      mcap: z.array(guardMcapArgSchema).default([]),
      combined: z.array(guardCombinedArgSchema).default([]),
    })
    .parse(args);
  const rows = [
    ...chart.map((row) => ({
      family: "chart",
      name: row.name,
      verdict: downtrendGuardVerdictBps(
        row.drawdown_known ? row.drawdown_bps : null,
        row.change24h_known ? row.change24h_bps : null,
        row.change1h_known ? row.change1h_bps : null,
        row.guard_enabled,
      ),
    })),
    ...mcap.map((row) => ({
      family: "mcap",
      name: row.name,
      verdict: mcapFloorVerdictMicro(
        row.token_known ? BigInt(row.token_mcap_micro) : null,
        row.floor_known ? BigInt(row.min_mcap_micro) : null,
      ),
    })),
    ...combined.map((row) => ({
      family: "combined",
      name: row.name,
      verdict: combinedVerdict(row),
    })),
  ];
  return JSON.stringify(rows);
}

const probeCaseArgSchema = z.object({
  name: z.string(),
  amount: z.number(),
  divisor: z.number(),
  previous: z.number(),
});

function oracleProbeOutput(args: JsonValue): string {
  const { cases } = z.object({ cases: z.array(probeCaseArgSchema) }).parse(args);
  return JSON.stringify(
    cases.map((c) => {
      const amount = BigInt(c.amount);
      const chunk = settlementProbeChunk(amount, c.divisor);
      const chunks = SETTLEMENT_IMPACT_PROBE_DIVISORS.map((d) => settlementProbeChunk(amount, d))
        .filter((probe) => isUsableProbeChunk(probe, amount, 0n))
        .map((probe) => Number(probe));
      return {
        name: c.name,
        chunk: Number(chunk),
        remainder: Number(settlementProbeRemainder(amount, chunk)),
        usable: isUsableProbeChunk(chunk, amount, BigInt(c.previous)),
        chunks,
      };
    }),
  );
}

const robinhoodFeeCaseSchema = z.object({
  name: z.string(),
  base_fee_per_gas: z.string(),
  max_priority_fee_per_gas: z.string(),
  max_fee_per_gas: z.string(),
  gas_limit: z.number(),
  fee_budget_wei: z.string(),
});

const robinhoodStockCaseSchema = z.object({
  name: z.string(),
  amount_base_units: z.string(),
  lot_size_base_units: z.string(),
  decimals: z.number(),
  whole_units: z.number(),
});

const robinhoodSessionCaseSchema = z.object({
  name: z.string(),
  now_utc_secs: z.number(),
  open_utc_secs: z.number(),
  close_utc_secs: z.number(),
  venue_always_open: z.boolean(),
});

const robinhoodDocSchema = z.object({
  fee_cases: z.array(robinhoodFeeCaseSchema),
  stock_cases: z.array(robinhoodStockCaseSchema),
  session_cases: z.array(robinhoodSessionCaseSchema),
});

function oracleRobinhoodOutput(args: JsonValue): string {
  const doc = robinhoodDocSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of doc.fee_cases) {
    const base = BigInt(c.base_fee_per_gas);
    const priority = BigInt(c.max_priority_fee_per_gas);
    const maxFee = BigInt(c.max_fee_per_gas);
    const budget = BigInt(c.fee_budget_wei);
    rows.push({
      family: "fee",
      name: c.name,
      fee_cap_ok: eip1559FeeCapOk(base, priority, maxFee),
      effective_priority_fee: eip1559EffectivePriorityFee(base, priority, maxFee).toString(),
      budget_ok: eip1559MaxTxFeeWithinBudget(BigInt(c.gas_limit), maxFee, budget),
    });
  }
  for (const c of doc.stock_cases) {
    const amount = BigInt(c.amount_base_units);
    const lot = BigInt(c.lot_size_base_units);
    const lots = stockLotFloor(amount, lot);
    const whole = stockWholeToBaseUnits(BigInt(c.whole_units), c.decimals);
    const order = stockLotOrderBaseUnits(lots, lot);
    rows.push({
      family: "stock",
      name: c.name,
      decimals_ok: stockDecimalsOk(c.decimals),
      whole_base_units: whole === null ? null : whole.toString(),
      lots: lots.toString(),
      remainder: stockLotRemainder(amount, lot).toString(),
      order_base_units: order === null ? null : order.toString(),
    });
  }
  for (const c of doc.session_cases) {
    const now = BigInt(c.now_utc_secs);
    rows.push({
      family: "session",
      name: c.name,
      weekday: unixWeekdayUtc(now),
      window_open: marketWindowOpen(now, BigInt(c.open_utc_secs), BigInt(c.close_utc_secs)),
      session_open: marketSessionOpen(
        now,
        BigInt(c.open_utc_secs),
        BigInt(c.close_utc_secs),
        c.venue_always_open,
      ),
    });
  }
  return JSON.stringify(rows);
}

const robinhoodPermissionsDocSchema = z.object({
  descriptor_cases: z.array(
    z.object({
      name: z.string(),
      network_code: z.number(),
      eip155_chain_id: z.number(),
      native_decimals: z.number(),
      stock_token_decimals: z.number(),
    }),
  ),
  permission_cases: z.array(
    z.object({
      name: z.string(),
      known: z.boolean(),
      paused: z.boolean(),
      frozen: z.boolean(),
      blacklisted: z.boolean(),
      whitelist_required: z.boolean(),
      whitelisted: z.boolean(),
      transfer_agent_blocked: z.boolean(),
      jurisdiction_blocked: z.boolean(),
    }),
  ),
});

function oracleRobinhoodPermissionsOutput(args: JsonValue): string {
  const doc = robinhoodPermissionsDocSchema.parse(args);
  const rows: unknown[] = [];
  for (const c of doc.descriptor_cases) {
    const chainId = BigInt(c.eip155_chain_id);
    rows.push({
      family: "descriptor",
      name: c.name,
      chain_id_ok: robinhoodChainIdOk(chainId),
      descriptor_ok: robinhoodDescriptorOk(
        c.network_code,
        chainId,
        c.native_decimals,
        c.stock_token_decimals,
      ),
    });
  }
  for (const c of doc.permission_cases) {
    rows.push({
      family: "permission",
      name: c.name,
      allows: robinhoodTransferRestrictionAllows({
        known: c.known,
        paused: c.paused,
        frozen: c.frozen,
        blacklisted: c.blacklisted,
        whitelistRequired: c.whitelist_required,
        whitelisted: c.whitelisted,
        transferAgentBlocked: c.transfer_agent_blocked,
        jurisdictionBlocked: c.jurisdiction_blocked,
      }),
    });
  }
  return JSON.stringify(rows);
}

const oracleOutputHandlers = new Map<string, (args: JsonValue) => string>([
  ["falling-knife", oracleFallingKnifeOutput],
  ["trailing-tp", oracleTrailingTpOutput],
  ["launch-exit", oracleLaunchExitOutput],
  ["ta-profit-floor", oracleTaProfitFloorOutput],
  ["exit-impact", oracleExitImpactOutput],
  ["fee-il", oracleFeeIlOutput],
  ["config-units", oracleConfigUnitsOutput],
  ["copy-signal", oracleCopySignalOutput],
  ["rebalance-force", oracleRebalanceForceOutput],
  ["market-stage", oracleMarketStageOutput],
  ["pool-score", oraclePoolScoreOutput],
  ["provenance", oracleProvenanceOutput],
  ["epoch", oracleEpochOutput],
  ["capital", oracleCapitalOutput],
  ["fee-decay", oracleFeeDecayOutput],
  ["tvl-threshold", oracleTvlThresholdOutput],
  ["market-gate", oracleMarketGateOutput],
  ["downtrend-guard", oracleDowntrendGuardOutput],
  ["probe", oracleProbeOutput],
  ["robinhood", oracleRobinhoodOutput],
  ["robinhood-permissions", oracleRobinhoodPermissionsOutput],
  ["analytics", oracleAnalyticsOutput],
]);

export function oraclePrimaryKernelOutputText(family: string, args: JsonValue): string | null {
  const handler = oracleOutputHandlers.get(family);
  return handler === undefined ? null : handler(args);
}
