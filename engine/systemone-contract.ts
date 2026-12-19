/**
 * System One versioned judgment contract.
 *
 * Single source of truth for question ids, atomic wording/criteria,
 * thresholds, and the state schema version. Providers differ only in
 * transport/auth; every protocol carries this contract.
 */

// oxlint-disable anti-slop/no-shape-in-symbol-names -- the System One contract fixes the
// deposit_shape_clear question id and its depositShapeClearNoul projection.
import { Schema } from "effect";
import type { EntryStrategySpec } from "./types.js";
import type { JsonValue } from "./services.js";

export const SYSTEMONE_CONTRACT_VERSION = "2026-12-18.v2";
export const SYSTEMONE_STATE_SCHEMA_VERSION = 2;
export const SYSTEMONE_DEFAULT_HALVE_THRESHOLD = 0.35;
export const SYSTEMONE_DEFAULT_DAILY_BUDGET_USD = 5;
export const SYSTEMONE_MAX_DAILY_BUDGET_USD = 1_000;

/**
 * Shared daily-budget rule (env loader, DB sidecar, and the CLI report):
 * blank/invalid/negative -> null (caller keeps the finite default); an
 * explicit `0` is the only unlimited opt-in.
 */
export function parseSystemOneDailyBudgetUsd(raw: string | undefined): number | null {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) return null;
  return Math.min(SYSTEMONE_MAX_DAILY_BUDGET_USD, value);
}

export const SYSTEMONE_THRESHOLDS = {
  toxicFlowDisagree: 0.2,
  regimeStressDisagree: 0.23,
  stressHalveDefault: SYSTEMONE_DEFAULT_HALVE_THRESHOLD,
  tokenLegitAmbiguousFloor: 0.5,
  proposalSanityFloor: 0.5,
} as const;

export type SystemOneQuestionType = "noul" | "choice";
export type SystemOneAlertSeverity = "noise" | "info" | "action_needed" | "critical";

export type SystemOneQuestionId =
  | "deposit_pick"
  | "deposit_shape_clear"
  | "toxic_flow"
  | "recovery_hold"
  | "oor_mean_revert"
  | "drain_risk"
  | "wash_manipulation"
  | "spike_exhaustion"
  | "rotation_worth_churn"
  | "token_legit_ambiguous"
  | "proposal_sanity"
  | "alert_severity";

export interface SystemOneQuestionSpec {
  readonly id: SystemOneQuestionId;
  readonly type: SystemOneQuestionType;
  readonly instructions: string;
  readonly criteria?: Readonly<Record<string, string>>;
}

export const SYSTEMONE_QUESTIONS: Readonly<Record<SystemOneQuestionId, SystemOneQuestionSpec>> = {
  deposit_pick: {
    id: "deposit_pick",
    type: "choice",
    instructions: "Which DLMM deposit distribution best fits this pool regime?",
    criteria: {
      spot: "Uniform distribution; high-volatility chop or no clear trend",
      curve: "Concentrated around the active bin; calm/mean-reverting",
      bidask: "Edge-weighted; dominant directional trend",
    },
  },
  deposit_shape_clear: {
    id: "deposit_shape_clear",
    type: "noul",
    instructions:
      "Is the appropriate deposit shape unambiguous from the measured state (clear trend or calm range) rather than mixed/transitional?",
  },
  toxic_flow: {
    id: "toxic_flow",
    type: "noul",
    instructions:
      "Is current volume toxic directional flow LPs should avoid (rather than organic fee-rich trading)?",
  },
  recovery_hold: {
    id: "recovery_hold",
    type: "noul",
    instructions:
      "If out of range, is near-term mean reversion back into range likely enough to hold rather than rebalance?",
  },
  oor_mean_revert: {
    id: "oor_mean_revert",
    type: "noul",
    instructions:
      "Is the current out-of-range excursion likely to mean-revert into the position range within one holding window?",
  },
  drain_risk: {
    id: "drain_risk",
    type: "noul",
    instructions:
      "Is there active liquidity-drain or TVL-collapse risk (reserves or volume disappearing) that should pause new capital?",
  },
  wash_manipulation: {
    id: "wash_manipulation",
    type: "noul",
    instructions:
      "Does the volume/fee profile suggest wash trading, manipulation, or other inorganic flow?",
  },
  spike_exhaustion: {
    id: "spike_exhaustion",
    type: "noul",
    instructions:
      "Is the fee/volume spike exhausted or mean-reverting (spike shape) rather than durable fee production?",
  },
  rotation_worth_churn: {
    id: "rotation_worth_churn",
    type: "noul",
    instructions:
      "After entry/exit friction and measured net APR, is churning the current position into this candidate worth the round-trip cost?",
  },
  token_legit_ambiguous: {
    id: "token_legit_ambiguous",
    type: "noul",
    instructions:
      "For an unknown/unverified token leg with freeze authority enabled, is the token likely legitimate enough to admit rather than reject?",
  },
  proposal_sanity: {
    id: "proposal_sanity",
    type: "noul",
    instructions:
      "Is this incoming proposal structurally sensible and consistent with risk limits and current state (not hallucinated or unsafe)?",
  },
  alert_severity: {
    id: "alert_severity",
    type: "choice",
    instructions: "Classify the operational alert's severity for operator attention.",
    criteria: {
      noise: "Informational or ignorable; no operator action needed",
      info: "Noteworthy context, no urgent action",
      action_needed: "Operator should review or act soon",
      critical: "Capital-safety or execution incident requiring immediate attention",
    },
  },
};

export const SYSTEMONE_POOL_QUESTION_IDS: ReadonlyArray<SystemOneQuestionId> = [
  "deposit_pick",
  "deposit_shape_clear",
  "toxic_flow",
  "recovery_hold",
  "oor_mean_revert",
  "drain_risk",
  "wash_manipulation",
  "spike_exhaustion",
  "rotation_worth_churn",
  "token_legit_ambiguous",
  "proposal_sanity",
  "alert_severity",
];

export const SYSTEMONE_DEPOSIT_CHOICES: ReadonlyArray<EntryStrategySpec> = [
  "spot",
  "curve",
  "bidask",
];
export const SYSTEMONE_ALERT_SEVERITIES: ReadonlyArray<SystemOneAlertSeverity> = [
  "noise",
  "info",
  "action_needed",
  "critical",
];

/** Pool state contract (builder inputs). Raw activeBinId is deliberately not emitted. */
export interface SystemOnePoolState {
  readonly poolAddress: string;
  readonly tokenXSymbol: string;
  readonly tokenYSymbol: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number;
  readonly fees24hUsd: number | null;
  readonly statsSource: string | undefined;
  readonly volumeAuthenticityKnown: boolean;
  readonly feeIlRatioKnown: boolean;
  readonly binUtilizationKnown: boolean;
  readonly feeIlRatio: number | null;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly volatilityStddev: number;
  readonly netDriftBins: number | null;
  /** Input-only legacy field; never emitted into the model state payload. */
  readonly activeBinId?: number | undefined;
  readonly binStep: number;
  readonly tvlVelocity?: number | null | undefined;
  readonly feeYieldWindows?: Readonly<Partial<Record<string, number>>> | null | undefined;
  readonly poolAgeHours?: number | null | undefined;
  readonly holders?: number | null | undefined;
  readonly isVerified?: boolean | null | undefined;
  readonly freezeDisabled?: boolean | null | undefined;
  readonly recentPoolLossStreak?: number | undefined;
  readonly cooldownActive?: boolean | undefined;
  readonly recentBinCount?: number | undefined;
  readonly oorState?: string | null | undefined;
  readonly rangeHalfWidthBins?: number | null | undefined;
  readonly exitImpactPct?: number | null | undefined;
}

export interface SystemOneJudgments {
  readonly depositPick: EntryStrategySpec | null;
  readonly depositConfidence: number | null;
  readonly depositShapeClearNoul: number | null;
  readonly toxicFlowNoul: number | null;
  readonly recoveryHoldNoul: number | null;
  readonly oorMeanRevertNoul: number | null;
  readonly drainRiskNoul: number | null;
  readonly washManipulationNoul: number | null;
  readonly spikeExhaustionNoul: number | null;
  /** Normalized aggregate (max of the three atomic stress Nouls). */
  readonly regimeStressNoul: number | null;
  readonly rotationWorthChurnNoul: number | null;
  readonly tokenLegitAmbiguousNoul: number | null;
  readonly proposalSanityNoul: number | null;
  readonly alertSeverity: SystemOneAlertSeverity | null;
  /** True when the call succeeded and judgments are usable for logging. */
  readonly ok: boolean;
  /** Short failure class for logs: disabled|error|timeout|rate_limited|invalid|budget|limit. */
  readonly failure: string | null;
  readonly estimatedCostUsd: number | null;
  /** True only when a provider request was actually attempted (false for
   *  disabled/budget/limit/local-breaker refusals and cache hits). */
  readonly providerAttempted: boolean;
  /** Distinct provider-request identity shared by every verdict in one batch call. */
  readonly requestId?: string | null | undefined;
  /** Timestamp when the budget reservation was charged (may precede completion). */
  readonly budgetReservedAtMs?: number | null | undefined;
}

export const SYSTEMONE_DISABLED: SystemOneJudgments = {
  depositPick: null,
  depositConfidence: null,
  depositShapeClearNoul: null,
  toxicFlowNoul: null,
  recoveryHoldNoul: null,
  oorMeanRevertNoul: null,
  drainRiskNoul: null,
  washManipulationNoul: null,
  spikeExhaustionNoul: null,
  regimeStressNoul: null,
  rotationWorthChurnNoul: null,
  tokenLegitAmbiguousNoul: null,
  proposalSanityNoul: null,
  alertSeverity: null,
  ok: false,
  failure: "disabled",
  estimatedCostUsd: null,
  providerAttempted: false,
};

export function disabledJudgments(
  failure: string,
  overrides: Partial<
    Pick<
      SystemOneJudgments,
      "providerAttempted" | "estimatedCostUsd" | "requestId" | "budgetReservedAtMs"
    >
  > = {},
): SystemOneJudgments {
  return { ...SYSTEMONE_DISABLED, failure, ...overrides };
}

export interface SystemOnePoolStatePayload {
  readonly address: string;
  readonly pair: string;
  readonly tvlUsd: number;
  readonly volume24hUsd: number | null;
  readonly fees24hUsd: number | null;
  readonly statsSource: string;
  readonly feeYieldWindows: JsonValue;
  readonly tvlVelocity: number | null;
  readonly poolAgeHours: number | null;
  readonly holders: number | null;
  readonly isVerified: boolean | null;
  readonly freezeDisabled: boolean | null;
  readonly recentPoolLossStreak: number | null;
  readonly cooldownActive: boolean;
  readonly recentBinCount: number;
  readonly oorState: string | null;
  readonly rangeHalfWidthBins: number | null;
  readonly exitImpactPct: number | null;
  readonly measured: {
    readonly volumeAuthenticityKnown: boolean;
    readonly feeIlRatioKnown: boolean;
    readonly binUtilizationKnown: boolean;
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== undefined && value !== null && Number.isFinite(value) ? value : null;
}

function measuredOrNull(known: boolean, value: number | null | undefined): number | null {
  return known ? finiteOrNull(value) : null;
}

function feeWindowsPayload(
  windows: Readonly<Partial<Record<string, number>>> | null | undefined,
): JsonValue {
  if (windows === undefined || windows === null) return null;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(windows)) {
    if (value !== undefined && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/**
 * Pool state block sent to the model. MEASURED-ONLY discipline: modeled or
 * unmeasured fees (feeIlRatioKnown=false) are emitted as null, never as facts.
 */
export function buildSystemOnePoolStatePayload(
  pool: SystemOnePoolState,
): SystemOnePoolStatePayload {
  const feesKnown = pool.feeIlRatioKnown === true;
  return {
    address: pool.poolAddress,
    pair: `${pool.tokenXSymbol}/${pool.tokenYSymbol}`,
    tvlUsd: pool.tvlUsd,
    volume24hUsd: measuredOrNull(pool.volumeAuthenticityKnown === true, pool.volume24hUsd),
    fees24hUsd: measuredOrNull(feesKnown, pool.fees24hUsd),
    statsSource: pool.statsSource ?? "unknown",
    feeYieldWindows: feeWindowsPayload(pool.feeYieldWindows),
    tvlVelocity: finiteOrNull(pool.tvlVelocity),
    poolAgeHours: finiteOrNull(pool.poolAgeHours),
    holders: finiteOrNull(pool.holders),
    isVerified: pool.isVerified ?? null,
    freezeDisabled: pool.freezeDisabled ?? null,
    recentPoolLossStreak:
      pool.recentPoolLossStreak !== undefined &&
      Number.isFinite(pool.recentPoolLossStreak) &&
      pool.recentPoolLossStreak >= 0
        ? Math.floor(pool.recentPoolLossStreak)
        : null,
    cooldownActive: pool.cooldownActive === true,
    recentBinCount: pool.recentBinCount ?? 0,
    oorState: pool.oorState ?? null,
    rangeHalfWidthBins: finiteOrNull(pool.rangeHalfWidthBins),
    exitImpactPct: finiteOrNull(pool.exitImpactPct),
    measured: {
      volumeAuthenticityKnown: pool.volumeAuthenticityKnown,
      feeIlRatioKnown: feesKnown,
      binUtilizationKnown: pool.binUtilizationKnown,
    },
  };
}

export interface SystemOneHeuristicPayload {
  readonly feeIlRatio: number | null;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly volatilityStddevBins: number;
  readonly netDriftBins: number | null;
  readonly binStep: number;
}

export interface SystemOneStatePayload {
  readonly schemaVersion: number;
  readonly contractVersion: string;
  readonly pool: SystemOnePoolStatePayload;
  readonly heuristic: SystemOneHeuristicPayload;
  readonly units: Readonly<Record<string, string>>;
}

export const SYSTEMONE_STATE_UNITS = {
  tvlUsd: "USD",
  volume24hUsd: "USD per 24h (null when modeled/unmeasured)",
  fees24hUsd: "USD per 24h (null when fees are modeled/unmeasured)",
  feeYieldWindows: "fee/TVL percent per rolling window",
  tvlVelocity: "fractional TVL change since previous snapshot",
  poolAgeHours: "hours since pool creation",
  holders: "holder count",
  volatilityStddevBins: "standard deviation of active bin over lookback",
  netDriftBins: "net active-bin drift over recent history",
  binStep: "basis points per bin",
  rangeHalfWidthBins: "bins each side of active",
  exitImpactPct: "fraction of spot lost on worst-case exit",
  recentBinCount: "number of recent bin observations",
  recentPoolLossStreak: "consecutive priced losing closes on this pool (null when unknown)",
} as const satisfies Readonly<Record<string, string>>;

export function buildSystemOneStatePayload(pool: SystemOnePoolState): SystemOneStatePayload {
  return {
    schemaVersion: SYSTEMONE_STATE_SCHEMA_VERSION,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
    pool: buildSystemOnePoolStatePayload(pool),
    heuristic: {
      feeIlRatio: pool.feeIlRatioKnown ? finiteOrNull(pool.feeIlRatio) : null,
      volumeAuthenticity: finiteOrNull(pool.volumeAuthenticity) ?? 0,
      binUtilization: finiteOrNull(pool.binUtilization) ?? 0,
      volatilityStddevBins: finiteOrNull(pool.volatilityStddev) ?? 0,
      netDriftBins: finiteOrNull(pool.netDriftBins),
      binStep: pool.binStep,
    },
    units: SYSTEMONE_STATE_UNITS,
  };
}

export interface SystemOneBatchPoolStatePayload {
  readonly pool: SystemOnePoolStatePayload;
  readonly heuristic: SystemOneHeuristicPayload;
}

export interface SystemOneBatchStatePayload {
  readonly schemaVersion: number;
  readonly contractVersion: string;
  readonly cycle: {
    readonly generatedAtMs: number;
    readonly poolCount: number;
    readonly protocol: "single-pass-batch";
  };
  readonly units: Readonly<Record<string, string>>;
  readonly pools: Readonly<Record<string, SystemOneBatchPoolStatePayload>>;
}

function questionPayload(spec: SystemOneQuestionSpec): {
  readonly type: SystemOneQuestionType;
  readonly instructions: string;
  readonly criteria?: Readonly<Record<string, string>>;
} {
  return spec.criteria === undefined
    ? { type: spec.type, instructions: spec.instructions }
    : { type: spec.type, instructions: spec.instructions, criteria: spec.criteria };
}

function toJsonValueFromJsonText(jsonText: string): JsonValue {
  // SAFETY: JSON.stringify + JSON.parse round-trip of a plain object built in
  // this module (no bigint/cycles) yields a valid JsonValue graph.
  const parsed: JsonValue = JSON.parse(jsonText);
  return parsed;
}

export function buildSystemOneSingleRequest(pool: SystemOnePoolState, model: string): JsonValue {
  const questions: Record<string, JsonValue> = {};
  for (const id of SYSTEMONE_POOL_QUESTION_IDS) {
    questions[id] = questionPayload(SYSTEMONE_QUESTIONS[id]);
  }
  const state = buildSystemOneStatePayload(pool);
  return toJsonValueFromJsonText(
    JSON.stringify({
      model,
      state: {
        schemaVersion: state.schemaVersion,
        contractVersion: state.contractVersion,
        pool: state.pool,
        heuristic: state.heuristic,
        units: state.units,
      },
      questions,
    }),
  );
}

export function buildSystemOneBatchRequest(
  pools: ReadonlyArray<SystemOnePoolState>,
  model: string,
  generatedAtMs: number,
): JsonValue {
  const poolStates: Record<string, JsonValue> = {};
  const questions: Record<string, JsonValue> = {};
  pools.forEach((pool, index) => {
    const prefix = `p${index}`;
    const state = buildSystemOneStatePayload(pool);
    poolStates[prefix] = toJsonValueFromJsonText(
      JSON.stringify({ pool: state.pool, heuristic: state.heuristic }),
    );
    for (const id of SYSTEMONE_POOL_QUESTION_IDS) {
      questions[`${prefix}__${id}`] = questionPayload(SYSTEMONE_QUESTIONS[id]);
    }
  });
  const state: SystemOneBatchStatePayload = {
    schemaVersion: SYSTEMONE_STATE_SCHEMA_VERSION,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
    cycle: {
      generatedAtMs,
      poolCount: pools.length,
      protocol: "single-pass-batch",
    },
    units: SYSTEMONE_STATE_UNITS,
    pools: {},
  };
  return toJsonValueFromJsonText(
    JSON.stringify({ model, state: { ...state, pools: poolStates }, questions }),
  );
}

/** Prefix used for per-pool questions in a single-pass batch. */
export function systemOneBatchQuestionId(index: number, questionId: SystemOneQuestionId): string {
  return `p${index}__${questionId}`;
}

// ─── Strict response validation (Effect Schema) ─────────────────────────────

const NoulScoreSchema = Schema.Number.pipe(
  Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
);
const ConfidenceSchema = Schema.Number.pipe(
  Schema.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
);
const NoulAnswerSchema = Schema.Struct({
  type: Schema.optional(Schema.Literals(["noul"])),
  noul: NoulScoreSchema,
});
const DepositChoiceAnswerSchema = Schema.Struct({
  type: Schema.optional(Schema.Literals(["choice"])),
  choice: Schema.Literals(["spot", "curve", "bidask"]),
  confidence: Schema.optional(ConfidenceSchema),
});
const AlertSeverityAnswerSchema = Schema.Struct({
  type: Schema.optional(Schema.Literals(["choice"])),
  choice: Schema.Literals(["noise", "info", "action_needed", "critical"]),
  confidence: Schema.optional(ConfidenceSchema),
});

export type SystemOneDecodedAnswer =
  | { readonly kind: "noul"; readonly noul: number }
  | {
      readonly kind: "choice";
      readonly choice: string;
      readonly confidence: number | null;
    };

function decodeNoulAnswer(raw: JsonValue): number | null {
  try {
    const decoded = Schema.decodeUnknownSync(NoulAnswerSchema)(raw);
    return Number.isFinite(decoded.noul) ? decoded.noul : null;
  } catch {
    return null;
  }
}

function decodeChoiceAnswer(
  raw: JsonValue,
  id: "deposit_pick" | "alert_severity",
): { readonly choice: string; readonly confidence: number | null } | null {
  try {
    if (id === "deposit_pick") {
      const decoded = Schema.decodeUnknownSync(DepositChoiceAnswerSchema)(raw);
      return { choice: decoded.choice, confidence: decoded.confidence ?? null };
    }
    const decoded = Schema.decodeUnknownSync(AlertSeverityAnswerSchema)(raw);
    return { choice: decoded.choice, confidence: decoded.confidence ?? null };
  } catch {
    return null;
  }
}

export interface SystemOneValidatedAnswers {
  readonly ok: true;
  readonly answers: Readonly<Record<SystemOneQuestionId, SystemOneDecodedAnswer>>;
}
export interface SystemOneInvalidAnswers {
  readonly ok: false;
  readonly failure: "invalid";
}
export type SystemOneAnswerValidationResult = SystemOneValidatedAnswers | SystemOneInvalidAnswers;

function decodeAnswerForQuestion(
  id: SystemOneQuestionId,
  raw: JsonValue | undefined,
): SystemOneDecodedAnswer | null {
  if (raw === undefined) return null;
  const spec = SYSTEMONE_QUESTIONS[id];
  if (spec.type === "noul") {
    const noul = decodeNoulAnswer(raw);
    return noul === null ? null : { kind: "noul", noul };
  }
  const choice = decodeChoiceAnswer(raw, id === "deposit_pick" ? "deposit_pick" : "alert_severity");
  if (choice === null) return null;
  return { kind: "choice", choice: choice.choice, confidence: choice.confidence };
}

/** Strictly decode every required question; any missing/malformed -> invalid. */
export function validateSystemOneAnswers(
  answers: { readonly [key: string]: JsonValue },
  questionIds: ReadonlyArray<SystemOneQuestionId>,
): SystemOneAnswerValidationResult {
  const decoded: Partial<Record<SystemOneQuestionId, SystemOneDecodedAnswer>> = {};
  for (const id of questionIds) {
    const value = answers[id];
    if (value === undefined) return { ok: false, failure: "invalid" };
    const result = decodeAnswerForQuestion(id, value);
    if (result === null) return { ok: false, failure: "invalid" };
    decoded[id] = result;
  }
  // SAFETY: the loop above validated every required question id before this
  // point, so all keys of the full question set are populated.
  return {
    ok: true,
    answers: decoded as Record<SystemOneQuestionId, SystemOneDecodedAnswer>,
  };
}

function noulOf(
  answers: Readonly<Record<string, SystemOneDecodedAnswer>>,
  id: SystemOneQuestionId,
): number | null {
  const answer = answers[id];
  return answer !== undefined && answer.kind === "noul" ? answer.noul : null;
}

function choiceOf(
  answers: Readonly<Record<string, SystemOneDecodedAnswer>>,
  id: SystemOneQuestionId,
): { readonly choice: string; readonly confidence: number | null } | null {
  const answer = answers[id];
  return answer !== undefined && answer.kind === "choice"
    ? { choice: answer.choice, confidence: answer.confidence }
    : null;
}

/** Normalized aggregate stress: max of the three atomic stress Nouls. */
export function aggregateRegimeStress(
  drainRisk: number | null,
  washManipulation: number | null,
  spikeExhaustion: number | null,
): number | null {
  const values = [drainRisk, washManipulation, spikeExhaustion].filter(
    (value): value is number => value !== null && Number.isFinite(value),
  );
  if (values.length === 0) return null;
  return Math.max(...values);
}

// oxlint-disable-next-line complexity -- single projection of the full fixed contract; splitting hides field coverage.
export function judgmentsFromValidatedAnswers(
  answers: Readonly<Record<SystemOneQuestionId, SystemOneDecodedAnswer>>,
  estimatedCostUsd: number | null,
): SystemOneJudgments {
  const deposit = choiceOf(answers, "deposit_pick");
  const alert = choiceOf(answers, "alert_severity");
  const depositPick =
    deposit !== null &&
    (deposit.choice === "spot" || deposit.choice === "curve" || deposit.choice === "bidask")
      ? deposit.choice
      : null;
  const alertSeverity =
    alert !== null &&
    (alert.choice === "noise" ||
      alert.choice === "info" ||
      alert.choice === "action_needed" ||
      alert.choice === "critical")
      ? alert.choice
      : null;
  const drainRiskNoul = noulOf(answers, "drain_risk");
  const washManipulationNoul = noulOf(answers, "wash_manipulation");
  const spikeExhaustionNoul = noulOf(answers, "spike_exhaustion");
  return {
    depositPick,
    depositConfidence: deposit?.confidence ?? null,
    depositShapeClearNoul: noulOf(answers, "deposit_shape_clear"),
    toxicFlowNoul: noulOf(answers, "toxic_flow"),
    recoveryHoldNoul: noulOf(answers, "recovery_hold"),
    oorMeanRevertNoul: noulOf(answers, "oor_mean_revert"),
    drainRiskNoul,
    washManipulationNoul,
    spikeExhaustionNoul,
    regimeStressNoul: aggregateRegimeStress(
      drainRiskNoul,
      washManipulationNoul,
      spikeExhaustionNoul,
    ),
    rotationWorthChurnNoul: noulOf(answers, "rotation_worth_churn"),
    tokenLegitAmbiguousNoul: noulOf(answers, "token_legit_ambiguous"),
    proposalSanityNoul: noulOf(answers, "proposal_sanity"),
    alertSeverity,
    ok: true,
    failure: null,
    estimatedCostUsd,
    providerAttempted: true,
  };
}

/** Parse one single-pool answers object strictly. */
export function parseSystemOneJudgmentsAnswers(
  answers: { readonly [key: string]: JsonValue },
  estimatedCostUsd: number | null = null,
): SystemOneJudgments {
  const validated = validateSystemOneAnswers(answers, SYSTEMONE_POOL_QUESTION_IDS);
  if (!validated.ok) return disabledJudgments("invalid");
  return judgmentsFromValidatedAnswers(validated.answers, estimatedCostUsd);
}

/** Parse namespaced batch answers for pool index i strictly. */
export function parseSystemOneBatchJudgments(
  answers: { readonly [key: string]: JsonValue },
  poolIndex: number,
  estimatedCostUsd: number | null = null,
): SystemOneJudgments {
  const prefixed: Record<string, JsonValue> = {};
  const prefix = `p${poolIndex}__`;
  for (const id of SYSTEMONE_POOL_QUESTION_IDS) {
    const value = answers[`${prefix}${id}`];
    if (value !== undefined) prefixed[id] = value;
  }
  const validated = validateSystemOneAnswers(prefixed, SYSTEMONE_POOL_QUESTION_IDS);
  if (!validated.ok) return disabledJudgments("invalid");
  return judgmentsFromValidatedAnswers(validated.answers, estimatedCostUsd);
}

// ─── Companion helpers ──────────────────────────────────────────────────────

export interface SystemOneProposalSanityInput {
  readonly action: string;
  readonly confidence: number;
  readonly positionSizeUsd?: number | null | undefined;
  readonly portfolioValueUsd?: number | null | undefined;
  readonly maxEntrySizeUsd?: number | null | undefined;
  readonly reasoning?: string | undefined;
}

/** Build the compact, side-effect-free state for a proposal sanity question. */
export function buildSystemOneProposalSanityState(input: SystemOneProposalSanityInput): JsonValue {
  return {
    action: input.action,
    confidence: input.confidence,
    positionSizeUsd: finiteOrNull(input.positionSizeUsd),
    portfolioValueUsd: finiteOrNull(input.portfolioValueUsd),
    maxEntrySizeUsd: finiteOrNull(input.maxEntrySizeUsd),
    reasoning: (input.reasoning ?? "").slice(0, 500),
  };
}

export interface SystemOneProposalSanityAnnotation {
  readonly proposalSanityNoul: number | null;
  readonly threshold: number;
  readonly advisory: boolean;
  readonly annotation: string;
}

/** Advisory annotation only — never blocks or alters an incoming proposal. */
export function annotateSystemOneProposalSanity(input: {
  readonly proposalSanityNoul: number | null;
  readonly threshold?: number | undefined;
}): SystemOneProposalSanityAnnotation {
  const threshold = input.threshold ?? SYSTEMONE_THRESHOLDS.proposalSanityFloor;
  const score = input.proposalSanityNoul;
  if (score === null || !Number.isFinite(score)) {
    return {
      proposalSanityNoul: null,
      threshold,
      advisory: true,
      annotation: "[systemone-proposal-sanity] unavailable",
    };
  }
  const advisory = score < threshold;
  return {
    proposalSanityNoul: score,
    threshold,
    advisory,
    annotation: advisory
      ? `[systemone-proposal-sanity] low sanity ${score.toFixed(2)} < ${threshold.toFixed(2)} — advisory review recommended`
      : `[systemone-proposal-sanity] sanity ${score.toFixed(2)} >= ${threshold.toFixed(2)}`,
  };
}

/** Alias kept explicit for callers that prefer the long form. */
export const systemOneProposalSanityAnnotation = annotateSystemOneProposalSanity;
