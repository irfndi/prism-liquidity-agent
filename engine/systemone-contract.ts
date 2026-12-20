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
import type { JsonValue } from "./types.js";

export const SYSTEMONE_CONTRACT_VERSION = "2026-12-20.v3";
export const SYSTEMONE_STATE_SCHEMA_VERSION = 3;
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
      spot: "Uniform; high-volatility chop or no clear trend",
      curve: "Concentrated around active bin; calm/mean-reverting",
      bidask: "Edge-weighted; dominant directional trend",
    },
  },
  deposit_shape_clear: {
    id: "deposit_shape_clear",
    type: "noul",
    instructions:
      "Is the best deposit shape unambiguous from measured state (clear trend or calm range), not mixed/transitional?",
  },
  toxic_flow: {
    id: "toxic_flow",
    type: "noul",
    instructions:
      "Is current volume toxic directional flow LPs should avoid rather than organic fee-rich trading?",
  },
  recovery_hold: {
    id: "recovery_hold",
    type: "noul",
    instructions:
      "If out of range, is near-term mean reversion into range likely enough to hold rather than rebalance?",
  },
  oor_mean_revert: {
    id: "oor_mean_revert",
    type: "noul",
    instructions:
      "Is this out-of-range excursion likely to mean-revert into range within one holding window?",
  },
  drain_risk: {
    id: "drain_risk",
    type: "noul",
    instructions:
      "Is there active liquidity-drain or TVL-collapse risk (reserves/volume disappearing) that should pause new capital?",
  },
  wash_manipulation: {
    id: "wash_manipulation",
    type: "noul",
    instructions:
      "Does volume/fee profile suggest wash trading, manipulation, or other inorganic flow?",
  },
  spike_exhaustion: {
    id: "spike_exhaustion",
    type: "noul",
    instructions:
      "Is the fee/volume spike exhausted or mean-reverting rather than durable fee production?",
  },
  rotation_worth_churn: {
    id: "rotation_worth_churn",
    type: "noul",
    instructions:
      "After entry/exit friction and measured net APR, is churning into this candidate worth round-trip cost?",
  },
  token_legit_ambiguous: {
    id: "token_legit_ambiguous",
    type: "noul",
    instructions:
      "For an unverified token leg with freeze enabled, is it likely legitimate enough to admit rather than reject?",
  },
  proposal_sanity: {
    id: "proposal_sanity",
    type: "noul",
    instructions:
      "Is this proposal structurally sensible and consistent with risk limits/current state (not hallucinated/unsafe)?",
  },
  alert_severity: {
    id: "alert_severity",
    type: "choice",
    instructions: "Classify the operational alert's severity for operator attention.",
    criteria: {
      noise: "Informational/ignorable; no operator action",
      info: "Noteworthy context, no urgent action",
      action_needed: "Operator should review or act soon",
      critical: "Capital-safety or execution incident; immediate attention",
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

export interface SystemOneQuestionSelectionOptions {
  /** Ask proposal sanity for a candidate proposal (default false). */
  readonly includeProposal?: boolean | undefined;
  /** Ask alert severity for an operational alert (default false). */
  readonly includeAlert?: boolean | undefined;
  /** Ask rotation churn comparison when rotating candidate vs held (default false). */
  readonly includeRotation?: boolean | undefined;
}

/**
 * Context-scoped question set: only the questions whose inputs are relevant
 * to this pool's state are billed. Core regime/stress/deposit questions are
 * always asked; OOR, freeze-unverified-token, proposal, alert, and rotation
 * questions are included only when their state/consumer applies.
 */
// oxlint-disable-next-line complexity -- explicit per-question relevance rules.
export function selectSystemOneQuestionsForPool(
  pool: SystemOnePoolState,
  options: SystemOneQuestionSelectionOptions = {},
): ReadonlyArray<SystemOneQuestionId> {
  const selected: SystemOneQuestionId[] = [];
  for (const id of SYSTEMONE_POOL_QUESTION_IDS) {
    switch (id) {
      case "recovery_hold":
      case "oor_mean_revert":
        if (pool.oorState === "out_of_range") selected.push(id);
        break;
      case "token_legit_ambiguous":
        if (pool.freezeDisabled === false && pool.isVerified !== true) selected.push(id);
        break;
      case "proposal_sanity":
        if (options.includeProposal === true) selected.push(id);
        break;
      case "alert_severity":
        if (options.includeAlert === true) selected.push(id);
        break;
      case "rotation_worth_churn":
        if (options.includeRotation === true) selected.push(id);
        break;
      default:
        selected.push(id);
    }
  }
  return selected;
}

/** Deterministic token for a selected question set (order-insensitive, deduped). */
export function systemOneQuestionSetKey(questionIds: ReadonlyArray<SystemOneQuestionId>): string {
  return `q:${[...new Set(questionIds)].sort().join(",")}`;
}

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
  /** Always explicit: null means unmeasured, never modeled. */
  readonly volume24hUsd: number | null;
  /** Always explicit: null means unmeasured/modeled, never a fact. */
  readonly fees24hUsd: number | null;
  readonly statsSource: string;
  readonly feeYieldWindows?: JsonValue;
  readonly tvlVelocity?: number;
  readonly poolAgeHours?: number;
  readonly holders?: number;
  readonly isVerified?: boolean;
  readonly freezeDisabled?: boolean;
  readonly recentPoolLossStreak?: number;
  readonly cooldownActive?: boolean;
  readonly recentBinCount?: number;
  readonly oorState?: string;
  readonly rangeHalfWidthBins?: number;
  readonly exitImpactPct?: number;
  readonly measured: {
    readonly volumeAuthenticityKnown: boolean;
    readonly feeIlRatioKnown: boolean;
    readonly binUtilizationKnown: boolean;
  };
}

function finiteOrNull(value: number | null | undefined): number | null {
  return value !== undefined && value !== null && Number.isFinite(value) ? value : null;
}

function finiteOrUndefined(value: number | null | undefined): number | undefined {
  const finite = finiteOrNull(value);
  return finite === null ? undefined : finite;
}

function measuredOrNull(known: boolean, value: number | null | undefined): number | null {
  return known ? finiteOrNull(value) : null;
}

function feeWindowsPayload(
  windows: Readonly<Partial<Record<string, number>>> | null | undefined,
): JsonValue | undefined {
  if (windows === undefined || windows === null) return undefined;
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(windows)) {
    if (value !== undefined && Number.isFinite(value)) out[key] = value;
  }
  return out;
}

type MutablePoolPayload = {
  -readonly [K in keyof SystemOnePoolStatePayload]: SystemOnePoolStatePayload[K];
};

/**
 * Pool state block sent to the model. Null optional fields are omitted from
 * the wire state; MEASURED-ONLY discipline stays explicit: unmeasured/modeled
 * volume/fees are emitted as null (never facts) plus the `measured` flags.
 */
// oxlint-disable-next-line complexity -- optional-field omission checks across every state knob.
export function buildSystemOnePoolStatePayload(
  pool: SystemOnePoolState,
): SystemOnePoolStatePayload {
  const feesKnown = pool.feeIlRatioKnown === true;
  const payload: MutablePoolPayload = {
    address: pool.poolAddress,
    pair: `${pool.tokenXSymbol}/${pool.tokenYSymbol}`,
    tvlUsd: pool.tvlUsd,
    volume24hUsd: measuredOrNull(pool.volumeAuthenticityKnown === true, pool.volume24hUsd),
    fees24hUsd: measuredOrNull(feesKnown, pool.fees24hUsd),
    statsSource: pool.statsSource ?? "unknown",
    measured: {
      volumeAuthenticityKnown: pool.volumeAuthenticityKnown,
      feeIlRatioKnown: feesKnown,
      binUtilizationKnown: pool.binUtilizationKnown,
    },
  };
  const feeYieldWindows = feeWindowsPayload(pool.feeYieldWindows);
  if (feeYieldWindows !== undefined) payload.feeYieldWindows = feeYieldWindows;
  const tvlVelocity = finiteOrUndefined(pool.tvlVelocity);
  if (tvlVelocity !== undefined) payload.tvlVelocity = tvlVelocity;
  const poolAgeHours = finiteOrUndefined(pool.poolAgeHours);
  if (poolAgeHours !== undefined) payload.poolAgeHours = poolAgeHours;
  const holders = finiteOrUndefined(pool.holders);
  if (holders !== undefined) payload.holders = holders;
  if (pool.isVerified !== undefined && pool.isVerified !== null) {
    payload.isVerified = pool.isVerified;
  }
  if (pool.freezeDisabled !== undefined && pool.freezeDisabled !== null) {
    payload.freezeDisabled = pool.freezeDisabled;
  }
  if (
    pool.recentPoolLossStreak !== undefined &&
    Number.isFinite(pool.recentPoolLossStreak) &&
    pool.recentPoolLossStreak >= 0
  ) {
    payload.recentPoolLossStreak = Math.floor(pool.recentPoolLossStreak);
  }
  if (pool.cooldownActive === true) payload.cooldownActive = true;
  if (
    pool.recentBinCount !== undefined &&
    Number.isFinite(pool.recentBinCount) &&
    pool.recentBinCount > 0
  ) {
    payload.recentBinCount = Math.floor(pool.recentBinCount);
  }
  if (pool.oorState !== undefined && pool.oorState !== null && pool.oorState !== "") {
    payload.oorState = pool.oorState;
  }
  const rangeHalfWidthBins = finiteOrUndefined(pool.rangeHalfWidthBins);
  if (rangeHalfWidthBins !== undefined) payload.rangeHalfWidthBins = rangeHalfWidthBins;
  const exitImpactPct = finiteOrUndefined(pool.exitImpactPct);
  if (exitImpactPct !== undefined) payload.exitImpactPct = exitImpactPct;
  return payload;
}

export interface SystemOneHeuristicPayload {
  readonly feeIlRatio: number | null;
  readonly volumeAuthenticity: number;
  readonly binUtilization: number;
  readonly volatilityStddevBins: number;
  readonly netDriftBins: number | null;
  readonly binStep: number;
}

type SystemOneUnitKey = keyof typeof SYSTEMONE_STATE_UNITS;

export interface SystemOneStatePayload {
  readonly schemaVersion: number;
  readonly contractVersion: string;
  readonly pool: SystemOnePoolStatePayload;
  readonly heuristic: SystemOneHeuristicPayload;
  readonly units: Readonly<Partial<Record<SystemOneUnitKey, string>>>;
}

export const SYSTEMONE_STATE_UNITS = {
  tvlUsd: "USD",
  volume24hUsd: "USD/24h; null=unmeasured",
  fees24hUsd: "USD/24h; null=unmeasured/modeled",
  feeYieldWindows: "fee/TVL % per window",
  tvlVelocity: "fractional TVL change",
  poolAgeHours: "pool age hours",
  holders: "holder count",
  volatilityStddevBins: "active-bin stddev bins",
  netDriftBins: "net active-bin drift bins",
  binStep: "basis points per bin",
  rangeHalfWidthBins: "bins each side active",
  exitImpactPct: "fraction of spot lost",
  recentBinCount: "recent bin observations",
  recentPoolLossStreak: "consecutive pool loss closes",
} as const satisfies Readonly<Record<string, string>>;

const SYSTEMONE_STATE_UNIT_KEYS: ReadonlyArray<SystemOneUnitKey> = [
  "tvlUsd",
  "volume24hUsd",
  "fees24hUsd",
  "feeYieldWindows",
  "tvlVelocity",
  "poolAgeHours",
  "holders",
  "volatilityStddevBins",
  "netDriftBins",
  "binStep",
  "rangeHalfWidthBins",
  "exitImpactPct",
  "recentBinCount",
  "recentPoolLossStreak",
];

function unitsForPresentFields(
  records: ReadonlyArray<object>,
): Readonly<Partial<Record<SystemOneUnitKey, string>>> {
  const present = new Set<string>();
  for (const record of records) {
    for (const key of Object.keys(record)) present.add(key);
  }
  const units: Partial<Record<SystemOneUnitKey, string>> = {};
  for (const key of SYSTEMONE_STATE_UNIT_KEYS) {
    if (present.has(key)) units[key] = SYSTEMONE_STATE_UNITS[key];
  }
  return units;
}

function heuristicPayloadFor(pool: SystemOnePoolState): SystemOneHeuristicPayload {
  return {
    feeIlRatio: pool.feeIlRatioKnown ? finiteOrNull(pool.feeIlRatio) : null,
    volumeAuthenticity: finiteOrNull(pool.volumeAuthenticity) ?? 0,
    binUtilization: finiteOrNull(pool.binUtilization) ?? 0,
    volatilityStddevBins: finiteOrNull(pool.volatilityStddev) ?? 0,
    netDriftBins: finiteOrNull(pool.netDriftBins),
    binStep: pool.binStep,
  };
}

export function buildSystemOneStatePayload(pool: SystemOnePoolState): SystemOneStatePayload {
  const poolPayload = buildSystemOnePoolStatePayload(pool);
  const heuristic = heuristicPayloadFor(pool);
  return {
    schemaVersion: SYSTEMONE_STATE_SCHEMA_VERSION,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
    pool: poolPayload,
    heuristic,
    units: unitsForPresentFields([poolPayload, heuristic]),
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
  readonly units: Readonly<Partial<Record<SystemOneUnitKey, string>>>;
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

function addPoolQuestions(
  questions: Record<string, JsonValue>,
  prefix: string,
  pool: SystemOnePoolState,
  options: SystemOneQuestionSelectionOptions | undefined,
): void {
  for (const id of selectSystemOneQuestionsForPool(pool, options)) {
    questions[`${prefix}${id}`] = questionPayload(SYSTEMONE_QUESTIONS[id]);
  }
}

export function buildSystemOneSingleRequest(
  pool: SystemOnePoolState,
  model: string,
  options?: SystemOneQuestionSelectionOptions,
): JsonValue {
  const questions: Record<string, JsonValue> = {};
  addPoolQuestions(questions, "", pool, options);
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
  options?: SystemOneQuestionSelectionOptions,
): JsonValue {
  const poolStates: Record<string, JsonValue> = {};
  const questions: Record<string, JsonValue> = {};
  const unitRecords: object[] = [];
  pools.forEach((pool, index) => {
    const prefix = `p${index}`;
    const poolPayload = buildSystemOnePoolStatePayload(pool);
    const heuristic = heuristicPayloadFor(pool);
    unitRecords.push(poolPayload, heuristic);
    poolStates[prefix] = toJsonValueFromJsonText(JSON.stringify({ pool: poolPayload, heuristic }));
    addPoolQuestions(questions, `${prefix}__`, pool, options);
  });
  const state: SystemOneBatchStatePayload = {
    schemaVersion: SYSTEMONE_STATE_SCHEMA_VERSION,
    contractVersion: SYSTEMONE_CONTRACT_VERSION,
    cycle: {
      generatedAtMs,
      poolCount: pools.length,
      protocol: "single-pass-batch",
    },
    units: unitsForPresentFields(unitRecords),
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
  readonly answers: Readonly<Partial<Record<SystemOneQuestionId, SystemOneDecodedAnswer>>>;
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
  return { ok: true, answers: decoded };
}

function noulOf(
  answers: Readonly<Partial<Record<SystemOneQuestionId, SystemOneDecodedAnswer>>>,
  id: SystemOneQuestionId,
): number | null {
  const answer = answers[id];
  return answer !== undefined && answer.kind === "noul" ? answer.noul : null;
}

function choiceOf(
  answers: Readonly<Partial<Record<SystemOneQuestionId, SystemOneDecodedAnswer>>>,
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

// oxlint-disable-next-line complexity -- single projection of the fixed contract; splitting hides field coverage.
export function judgmentsFromValidatedAnswers(
  answers: Readonly<Partial<Record<SystemOneQuestionId, SystemOneDecodedAnswer>>>,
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

/** Parse one single-pool answers object strictly for the requested questions. */
export function parseSystemOneJudgmentsAnswers(
  answers: { readonly [key: string]: JsonValue },
  estimatedCostUsd: number | null = null,
  questionIds: ReadonlyArray<SystemOneQuestionId> = SYSTEMONE_POOL_QUESTION_IDS,
): SystemOneJudgments {
  const validated = validateSystemOneAnswers(answers, questionIds);
  if (!validated.ok) return disabledJudgments("invalid");
  return judgmentsFromValidatedAnswers(validated.answers, estimatedCostUsd);
}

/** Parse namespaced batch answers for pool index i strictly for its requested questions. */
export function parseSystemOneBatchJudgments(
  answers: { readonly [key: string]: JsonValue },
  poolIndex: number,
  estimatedCostUsd: number | null = null,
  questionIds: ReadonlyArray<SystemOneQuestionId> = SYSTEMONE_POOL_QUESTION_IDS,
): SystemOneJudgments {
  const prefixed: Record<string, JsonValue> = {};
  const prefix = `p${poolIndex}__`;
  for (const id of questionIds) {
    const value = answers[`${prefix}${id}`];
    if (value !== undefined) prefixed[id] = value;
  }
  const validated = validateSystemOneAnswers(prefixed, questionIds);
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
