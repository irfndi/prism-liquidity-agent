import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { JsonValue } from "./types.js";
import {
  COMPANION_V1_ENVELOPE_CONTRACTS,
  COMPANION_V1_NEW_ENDPOINTS,
} from "./companion-http-contracts.js";
import type {
  EnvelopeFieldContract,
  EnvelopeFieldType,
  HarnessEnvelopeContract,
} from "./contracts/harness-envelope.js";

/**
 * Frozen multi-harness envelope contracts (M2 prep).
 *
 * Compatibility policy (1.x, additive-only):
 * - `HARNESS_ENVELOPE_SCHEMA_VERSION` pins the contract revision.
 * - Within a 1.x release, new fields may be ADDED to an envelope; existing
 *   required field names, types, and meanings never change or disappear.
 *   New fields are contracted `optional` so a payload produced before the
 *   field existed still validates against the current contract (producers
 *   always emit them; the golden suite asserts their presence).
 * - Consumers must ignore unknown fields. Any removal, rename, type change, or
 *   semantic break requires bumping the schema version (and the golden suite).
 * - MCP tool names, input schemas, and the GET-only HTTP route catalog are
 *   frozen here; no self-approval tool may ever be exposed over MCP.
 * - An older binary refuses to open a database whose `_migrations` max version
 *   is newer than `MAX_SUPPORTED_DB_MIGRATION_VERSION` (`SchemaVersionMismatchError`),
 *   so a downgraded process can never write against a forward-migrated schema.
 */

export const HARNESS_ENVELOPE_SCHEMA_VERSION = 1;

/**
 * Highest SQLite migration version this binary understands. Must stay in sync
 * with the last entry of `MIGRATIONS` in `engine/db.ts` (the golden contract
 * suite asserts a fresh database's max `_migrations` version equals this).
 */
export const MAX_SUPPORTED_DB_MIGRATION_VERSION = 73;

/**
 * Typed error raised when the schema guard cannot read `_migrations` because
 * another connection kept SQLite locked past the retry budget. Distinct from
 * `SchemaVersionMismatchError`: the database is contended, not newer, so the
 * caller should retry instead of upgrading Prism.
 */
export class DatabaseBusyError extends Schema.TaggedError<
  DatabaseBusyError,
  { readonly brand: unique symbol }
>()("DatabaseBusyError", {
  message: Schema.String,
}) {}

/** Typed error raised when a DB was migrated by a newer Prism binary. */
export class SchemaVersionMismatchError extends Schema.TaggedError<
  SchemaVersionMismatchError,
  { readonly brand: unique symbol }
>()("SchemaVersionMismatchError", {
  message: Schema.String,
  dbSchemaVersion: Schema.Number,
  binarySchemaVersion: Schema.Number,
}) {}

/**
 * Pure forward-safety check: a database whose highest applied migration is
 * newer than the binary's compiled schema must not be opened. Unknown
 * (`null`/`undefined`) means no `_migrations` table yet — a fresh DB is safe.
 * Returns the typed error to raise, or null when compatible.
 */
export function dbSchemaCompatibilityError(
  dbMaxMigrationVersion: number | null | undefined,
  binaryMaxMigrationVersion: number,
): SchemaVersionMismatchError | null {
  if (dbMaxMigrationVersion == null) return null;
  if (!Number.isFinite(dbMaxMigrationVersion) || !Number.isFinite(binaryMaxMigrationVersion)) {
    return new SchemaVersionMismatchError({
      message:
        "Database schema version could not be compared with this binary's supported schema version. " +
        "Verify the SQLite database and upgrade Prism (`prism update`) before continuing.",
      dbSchemaVersion: Number.isFinite(dbMaxMigrationVersion) ? dbMaxMigrationVersion : -1,
      binarySchemaVersion: Number.isFinite(binaryMaxMigrationVersion)
        ? binaryMaxMigrationVersion
        : -1,
    });
  }
  if (dbMaxMigrationVersion <= binaryMaxMigrationVersion) return null;
  return new SchemaVersionMismatchError({
    message:
      `Database schema version v${dbMaxMigrationVersion} was migrated by a newer Prism binary ` +
      `(this binary supports up to v${binaryMaxMigrationVersion}). Refusing to open it: ` +
      "upgrade Prism (`prism update`, or install the latest release) before using this database.",
    dbSchemaVersion: dbMaxMigrationVersion,
    binarySchemaVersion: binaryMaxMigrationVersion,
  });
}

export function assertCompatibleDbSchemaVersion(
  dbMaxMigrationVersion: number | null | undefined,
  binaryMaxMigrationVersion: number,
): Effect.Effect<void, SchemaVersionMismatchError> {
  const error = dbSchemaCompatibilityError(dbMaxMigrationVersion, binaryMaxMigrationVersion);
  return error === null ? Effect.void : Effect.fail(error);
}

// ─── Envelope contract descriptors + runtime validator ──────────────────────

export interface EnvelopeValidationResult {
  readonly ok: boolean;
  readonly issues: ReadonlyArray<string>;
}

type FieldOptions = Omit<EnvelopeFieldContract, "type">;

function field(type: EnvelopeFieldType, options: FieldOptions = {}): EnvelopeFieldContract {
  return { type, ...options };
}

const str = (options: FieldOptions = {}): EnvelopeFieldContract => field("string", options);
const num = (options: FieldOptions = {}): EnvelopeFieldContract => field("number", options);
const bool = (options: FieldOptions = {}): EnvelopeFieldContract => field("boolean", options);
const arr = (options: FieldOptions = {}): EnvelopeFieldContract => field("array", options);
const obj = (fields: Readonly<Record<string, EnvelopeFieldContract>>, options: FieldOptions = {}) =>
  field("object", { ...options, fields });
const nullable = (contract: EnvelopeFieldContract): EnvelopeFieldContract => ({
  ...contract,
  nullable: true,
});
const optional = (contract: EnvelopeFieldContract): EnvelopeFieldContract => ({
  ...contract,
  optional: true,
});

type JsonObject = { readonly [key: string]: JsonValue };

function isJsonObject(value: JsonValue): value is JsonObject {
  return (
    value !== null &&
    !Array.isArray(value) &&
    Object.prototype.toString.call(value) === "[object Object]"
  );
}

function isJsonString(value: JsonValue | undefined): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function isJsonNumber(value: JsonValue | undefined): value is number {
  if (Object.prototype.toString.call(value) !== "[object Number]") return false;
  // SAFETY: the runtime tag guard above proves a number value.
  return Number.isFinite(value as number);
}

function isJsonBoolean(value: JsonValue | undefined): value is boolean {
  return Object.prototype.toString.call(value) === "[object Boolean]";
}

function isJsonArray(value: JsonValue): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function hasOwn(value: JsonObject, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function valueTypeLabel(value: JsonValue): string {
  if (value === null) return "null";
  if (isJsonArray(value)) return "array";
  if (isJsonString(value)) return "string";
  if (isJsonNumber(value)) return "number";
  if (isJsonBoolean(value)) return "boolean";
  return "object";
}

function validateLiteral(
  value: string | number | boolean,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (contract.literal === undefined || value === contract.literal) return;
  issues.push(
    `${path}: expected literal ${JSON.stringify(contract.literal)}, got ${JSON.stringify(value)}`,
  );
}

function validateStringField(
  value: JsonValue,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (!isJsonString(value)) {
    issues.push(`${path}: expected string, got ${valueTypeLabel(value)}`);
    return;
  }
  validateLiteral(value, contract, path, issues);
  if (contract.enum !== undefined && !contract.enum.includes(value)) {
    issues.push(
      `${path}: expected one of ${JSON.stringify(contract.enum)}, got ${JSON.stringify(value)}`,
    );
  }
}

function validateNumberField(
  value: JsonValue,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (!isJsonNumber(value)) {
    issues.push(`${path}: expected finite number, got ${valueTypeLabel(value)}`);
    return;
  }
  validateLiteral(value, contract, path, issues);
  if (contract.integer === true && !Number.isInteger(value)) {
    issues.push(`${path}: expected integer, got ${value}`);
  }
  if (contract.minimum !== undefined && value < contract.minimum) {
    issues.push(`${path}: expected >= ${contract.minimum}, got ${value}`);
  }
  if (contract.maximum !== undefined && value > contract.maximum) {
    issues.push(`${path}: expected <= ${contract.maximum}, got ${value}`);
  }
}

function validateBooleanField(
  value: JsonValue,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (!isJsonBoolean(value)) {
    issues.push(`${path}: expected boolean, got ${valueTypeLabel(value)}`);
    return;
  }
  validateLiteral(value, contract, path, issues);
}

function validateArrayField(
  value: JsonValue,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (!isJsonArray(value)) {
    issues.push(`${path}: expected array, got ${valueTypeLabel(value)}`);
    return;
  }
  const items = contract.items;
  if (items === undefined) return;
  value.forEach((item, index) => {
    validateFieldValue(item, items, `${path}[${index}]`, issues);
  });
}

function validateObjectField(
  value: JsonValue,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (!isJsonObject(value)) {
    issues.push(`${path}: expected object, got ${valueTypeLabel(value)}`);
    return;
  }
  if (contract.fields !== undefined) validateFields(value, contract.fields, path, issues);
  if (contract.additionalProperties !== undefined) {
    const fields = contract.fields;
    for (const [key, entry] of Object.entries(value)) {
      if (fields !== undefined && Object.hasOwn(fields, key)) continue;
      validateFieldValue(entry, contract.additionalProperties, `${path}.${key}`, issues);
    }
  }
}

function validateFieldValue(
  value: JsonValue,
  contract: EnvelopeFieldContract,
  path: string,
  issues: string[],
): void {
  if (value === null) {
    if (contract.nullable === true || contract.type === "null") return;
    issues.push(`${path}: expected ${contract.type}, got null`);
    return;
  }
  switch (contract.type) {
    case "string":
      validateStringField(value, contract, path, issues);
      return;
    case "number":
      validateNumberField(value, contract, path, issues);
      return;
    case "boolean":
      validateBooleanField(value, contract, path, issues);
      return;
    case "array":
      validateArrayField(value, contract, path, issues);
      return;
    case "object":
      validateObjectField(value, contract, path, issues);
      return;
    case "null":
      issues.push(`${path}: expected null, got ${valueTypeLabel(value)}`);
      return;
  }
}

function validateFields(
  value: JsonObject,
  fields: Readonly<Record<string, EnvelopeFieldContract>>,
  path: string,
  issues: string[],
): void {
  for (const [key, contract] of Object.entries(fields)) {
    if (!hasOwn(value, key)) {
      if (contract.optional !== true) issues.push(`${path}.${key}: missing required field`);
      continue;
    }
    const fieldValue = value[key];
    if (fieldValue === undefined) {
      if (contract.optional !== true) issues.push(`${path}.${key}: missing required field`);
      continue;
    }
    validateFieldValue(fieldValue, contract, `${path}.${key}`, issues);
  }
}

function validateForbiddenFields(
  value: JsonObject,
  forbiddenFields: ReadonlyArray<string> | undefined,
  path: string,
  issues: string[],
): void {
  if (forbiddenFields === undefined) return;
  for (const forbidden of forbiddenFields) {
    if (hasOwn(value, forbidden)) issues.push(`${path}.${forbidden}: forbidden field present`);
  }
}

function validateSchemaVersion(
  contract: HarnessEnvelopeContract,
  value: JsonObject,
  issues: string[],
): void {
  if (contract.schemaVersion === undefined) return;
  if (value.schemaVersion === contract.schemaVersion) return;
  issues.push(
    `$.schemaVersion: expected ${contract.schemaVersion}, got ${JSON.stringify(value.schemaVersion)}`,
  );
}

/** Validate one JSON envelope against a frozen top-level contract (extra fields allowed). */
export function validateHarnessEnvelope(
  contract: HarnessEnvelopeContract,
  value: JsonValue,
): EnvelopeValidationResult {
  if (!isJsonObject(value)) {
    return { ok: false, issues: ["$: expected envelope object"] };
  }
  const issues: string[] = [];
  validateSchemaVersion(contract, value, issues);
  validateFields(value, contract.fields, "$", issues);
  validateForbiddenFields(value, contract.forbidFields, "$", issues);
  return { ok: issues.length === 0, issues };
}

// ─── Shared field blocks ────────────────────────────────────────────────────

const portfolioSummaryFields = {
  totalDepositedUsd: num(),
  totalCurrentValueUsd: num(),
  totalUnrealizedPnlUsd: num(),
  totalUnrealizedPnlPct: num(),
  totalFeesClaimedUsd: num(),
  totalRewardsClaimedUsd: num(),
  positionCount: num(),
  walletBalanceUsd: nullable(num()),
  totalEquityUsd: num(),
  walletKnown: bool(),
  totalRealizedPnlSol: optional(nullable(num())),
  solPriceUsd: optional(nullable(num())),
  walletBalanceSol: optional(nullable(num())),
  totalEquitySol: optional(nullable(num())),
  realizedPnlUsd: num(),
  netIfClosedUsd: num(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const capitalDeploymentPlanFields = {
  known: bool(),
  equityUsd: nullable(num()),
  cashUsd: nullable(num()),
  deployedUsd: nullable(num()),
  slotsMax: nullable(num()),
  slotsUsed: nullable(num()),
  slotsRemaining: nullable(num()),
  referencePoolTvlUsd: nullable(num()),
  entrySizingMode: str(),
  minTicketUsd: nullable(num()),
  maxTicketUsd: nullable(num()),
  staticMaxUsd: nullable(num()),
  perTicketCapUsd: nullable(num()),
  bindingConstraint: str(),
  bindingConstraints: arr(),
  tvlFractionCapUsd: nullable(num()),
  walletFractionCapUsd: nullable(num()),
  perPoolAllocationCapUsd: nullable(num()),
  equityPctCapUsd: nullable(num()),
  structuralMaxDeployedUsd: nullable(num()),
  structuralDeploymentPct: nullable(num()),
  idleCashUnderCapsUsd: nullable(num()),
  // Retired with the idle-redeploy lane, but envelope v1 may only ADD
  // fields: it stays contracted and always null until a 2.0 bump.
  idleRedeployEnabled: nullable(bool()),
  additionalCapacityUsd: nullable(num()),
  tvlRequiredForMaxTicketUsd: nullable(num()),
  tvlRequiredForMinTicketUsd: nullable(num()),
  warnings: arr(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const capitalEfficiencyFields = {
  deployedUsd: num(),
  idleCashUsd: nullable(num()),
  totalEquityUsd: num(),
  deploymentPct: nullable(num()),
  slotsUsed: num(),
  slotsMax: num(),
  slotUtilizationPct: nullable(num()),
  largestPositionSharePct: nullable(num()),
  deploymentPlan: optional(obj(capitalDeploymentPlanFields)),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const solEquityFields = {
  priceUsd: nullable(num()),
  equitySol: nullable(num()),
  baselineDay: nullable(str()),
  baselineSol: nullable(num()),
  dailyDrawdownPctSol: nullable(num()),
  gateEnabled: bool(),
  maxDailyDrawdownPctSol: num(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const paperFidelityFields = {
  isParity: bool(),
  mode: str(),
  banner: str(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const safetyPauseFields = {
  active: bool(),
  reason: str(),
  triggeredAt: str(),
  resolvedAt: nullable(str()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const settlementsSummaryFields = {
  pendingCount: num(),
  pendingNotionalUsd: nullable(num()),
  pendingUnpricedCount: num(),
  totalCount: num(),
  readFailed: bool(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lastCycleFields = {
  timestamp: nullable(str()),
  timestampMs: nullable(num()),
  budgetSkipped: num(),
  rpc429s: num(),
  rpcFailovers: optional(num()),
  rpcBudgetExhausted: optional(num()),
  rpcDegraded: optional(bool()),
  stale: bool(),
  staleAfterMs: num(),
  scanCount: nullable(num()),
  source: str(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const autonomousFields = {
  mode: str(),
  walletAddress: nullable(str()),
  agentInstanceId: str(),
  candidates: arr(),
  operations: arr(),
  settlements: arr(),
  safetyPause: nullable(obj(safetyPauseFields)),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportCoverageFields = {
  indexedPools: num(),
  omittedPools: num(),
  omittedClosedPositions: num(),
  omittedOpenPositions: num(),
  rangeCapOmittedOpenPositions: num(),
  maxPools: num(),
  maxOpenPositions: num(),
  complete: bool(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const capitalTimeFields = {
  windowStartMs: num(),
  windowEndMs: num(),
  windowDays: num({ minimum: 0 }),
  averageDeployedUsd: nullable(num()),
  capitalDays: nullable(num()),
  timeInMarketPct: nullable(num({ minimum: 0, maximum: 100 })),
  totalPnlUsd: nullable(num()),
  returnOnCapitalDaysPct: nullable(num()),
  capitalDaysSol: nullable(num()),
  totalPnlSol: nullable(num()),
  returnOnCapitalDaysPctSol: nullable(num()),
  // Additive in schema v1: optional so pre-change payloads still validate.
  totalIntervals: optional(num({ minimum: 0, integer: true })),
  pricedIntervalsUsd: optional(num({ minimum: 0, integer: true })),
  pricedIntervalsSol: optional(num({ minimum: 0, integer: true })),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportLaneFields = {
  lane: str(),
  closedTrades: num({ minimum: 0, integer: true }),
  pricedTrades: num({ minimum: 0, integer: true }),
  unpricedTrades: num({ minimum: 0, integer: true }),
  wins: num({ minimum: 0, integer: true }),
  losses: num({ minimum: 0, integer: true }),
  neutrals: num({ minimum: 0, integer: true }),
  solPricedTrades: num({ minimum: 0, integer: true }),
  netRealizedPnlUsd: nullable(num()),
  netRealizedPnlSol: nullable(num()),
  totalDepositedUsd: num(),
  avgTicketUsd: nullable(num()),
  claimedFeesUsd: num(),
  claimedRewardsUsd: num(),
  liquidityPnlUsd: nullable(num()),
  retainedFeePct: nullable(num({ minimum: 0, maximum: 100 })),
  modeledCloseCostsUsd: num(),
  modeledCloseCostsTrades: num({ minimum: 0, integer: true }),
  // Additive in schema v1: fee efficiency per lane (issue #590).
  netAfterCostPnlUsd: optional(nullable(num())),
  netAfterCostPnlPct: optional(nullable(num())),
  grossFeeYieldOnDeployedPct: optional(nullable(num())),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportQuoteMintFields = {
  quoteMint: str({ enum: ["SOL", "USDC", "USDT", "EURC", "PYUSD", "OTHER"] }),
  trades: num({ minimum: 0, integer: true }),
  wins: num({ minimum: 0, integer: true }),
  losses: num({ minimum: 0, integer: true }),
  winRatePct: nullable(num({ minimum: 0, maximum: 100 })),
  netPnlUsd: nullable(num()),
  feesUsd: num(),
  depositedUsd: num(),
  unclampedFeeRetentionPct: nullable(num()),
  avgHoldHours: nullable(num({ minimum: 0 })),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportEquityCurvePointFields = {
  closedAt: num(),
  cumulativeNetPnlUsd: num(),
  deltaPnlUsd: num(),
  symbol: str(),
  quoteSymbol: str({ enum: ["SOL", "USDC", "USDT", "EURC", "PYUSD", "OTHER"] }),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportPerformanceFields = {
  closedTrades: num({ minimum: 0, integer: true }),
  pricedTrades: num({ minimum: 0, integer: true }),
  unpricedTrades: num({ minimum: 0, integer: true }),
  wins: num({ minimum: 0, integer: true }),
  losses: num({ minimum: 0, integer: true }),
  // Additive in schema v1: optional so pre-change payloads still validate.
  neutrals: optional(num({ minimum: 0, integer: true })),
  winRatePct: nullable(num({ minimum: 0, maximum: 100 })),
  profitFactor: nullable(num({ minimum: 0 })),
  grossProfitUsd: num(),
  grossLossUsd: num({ minimum: 0 }),
  totalDepositedUsd: num(),
  netRealizedPnlUsd: nullable(num()),
  netRealizedPnlPct: nullable(num()),
  netRealizedPnlSol: nullable(num()),
  netRealizedPnlSolPct: nullable(num()),
  solPricedTrades: optional(num({ minimum: 0, integer: true })),
  solBasisTrades: optional(num({ minimum: 0, integer: true })),
  claimedFeesUsd: num(),
  claimedRewardsUsd: num(),
  netIlAdjustedPnlUsd: nullable(num()),
  topLane: nullable(str()),
  topBinStep: nullable(num()),
  byLane: optional(arr({ items: obj(reportLaneFields) })),
  // Additive in schema v1: quote cohorts, streaks, hold time, retention, equity curve.
  byQuoteMint: optional(arr({ items: obj(reportQuoteMintFields) })),
  maxWinStreak: optional(num({ minimum: 0, integer: true })),
  currentWinStreak: optional(num({ minimum: 0, integer: true })),
  avgHoldHours: optional(nullable(num({ minimum: 0 }))),
  unclampedFeeRetentionPct: optional(nullable(num())),
  retainedFeePct: optional(nullable(num({ minimum: 0, maximum: 100 }))),
  bestWinUsd: optional(nullable(num())),
  equityCurve: optional(arr({ items: obj(reportEquityCurvePointFields) })),
  // Additive in schema v1: measurement-only LP health KPIs
  // (`engine/lp-health-kpis.ts`). Optional so frozen pre-change payloads and
  // the committed golden fixtures still validate unchanged.
  feeRetentionRatio: optional(nullable(num())),
  roundtripRate: optional(nullable(num({ minimum: 0, maximum: 1 }))),
  roundtripTrades: optional(num({ minimum: 0, integer: true })),
  // Additive in schema v1: optional so pre-change payloads still validate.
  quarantinedTrades: optional(num({ minimum: 0, integer: true })),
  quarantinedByReason: optional(field("object")),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lpScoreDimensionFields = {
  profitEarned: nullable(num({ minimum: 0, maximum: 100 })),
  capitalEfficiency: nullable(num({ minimum: 0, maximum: 100 })),
  feeEfficiency: nullable(num({ minimum: 0, maximum: 100 })),
  consistency: nullable(num({ minimum: 0, maximum: 100 })),
  lossControl: nullable(num({ minimum: 0, maximum: 100 })),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lpScoreMetricFields = {
  netPnl: nullable(num()),
  grossProfit: nullable(num({ minimum: 0 })),
  grossLoss: nullable(num({ minimum: 0 })),
  profitFactor: nullable(num({ minimum: 0 })),
  totalDeposits: nullable(num({ minimum: 0 })),
  capitalAtWorkUsd: optional(nullable(num({ minimum: 0 }))),
  capitalEfficiencyReturnPct: optional(nullable(num())),
  returnOnCapitalPct: nullable(num()),
  winRatePct: nullable(num({ minimum: 0, maximum: 100 })),
  fees: nullable(num({ minimum: 0 })),
  rewards: nullable(num({ minimum: 0 })),
  liquidityPnl: nullable(num()),
  retainedFeePct: nullable(num({ minimum: 0, maximum: 100 })),
  feeShareOfProfit: nullable(num({ minimum: 0, maximum: 100 })),
  profitSource: str({ enum: ["fees", "liquidity", "rewards", "mixed", "no_profit"] }),
  worstLossPctOfCapital: nullable(num({ minimum: 0 })),
  maxDrawdownPctOfCapital: nullable(num({ minimum: 0 })),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lpScoreCoverageFields = {
  closedInPeriod: num({ minimum: 0, integer: true }),
  scored: num({ minimum: 0, integer: true }),
  excludedDust: num({ minimum: 0, integer: true }),
  excludedIncomplete: num({ minimum: 0, integer: true }),
  excludedOpen: num({ minimum: 0, integer: true }),
  includedOpen: optional(num({ minimum: 0, integer: true })),
  excludedOutsidePeriod: num({ minimum: 0, integer: true }),
  // Additive in schema v1: optional so pre-change payloads still validate.
  excludedRentUnaccounted: optional(num({ minimum: 0, integer: true })),
  // Additive in schema v1: optional so pre-change payloads still validate.
  excludedQuarantined: optional(num({ minimum: 0, integer: true })),
  quarantinedByReason: optional(field("object")),
  coverageComplete: optional(bool()),
  incompleteSharePct: optional(nullable(num({ minimum: 0, maximum: 100 }))),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lpScoreEvidenceFields = {
  activeWeeks: num({ minimum: 0, integer: true }),
  requiredWeeks: num({ minimum: 0, integer: true }),
  factor: num({ minimum: 0, maximum: 1 }),
  level: str({ enum: ["limited", "developing", "full"] }),
  qualifyingProfitThreshold: optional(num({ minimum: 0 })),
  qualifyingProfitMet: optional(bool()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lpScoreResultFields = {
  // Literal pins the current diagnostic model: a model bump must update this
  // frozen contract deliberately (the golden suite catches drift either way).
  modelVersion: str({ literal: "prism-lp-diagnostic-v2" }),
  official: bool({ literal: false }),
  status: str({ enum: ["ready", "provisional", "insufficient_data"] }),
  scope: optional(str({ enum: ["closed-only", "closed-plus-open-diagnostic"] })),
  currency: str({ enum: ["usd", "sol"] }),
  fromMs: nullable(num()),
  toMs: nullable(num()),
  score: nullable(num({ minimum: 0, maximum: 100 })),
  dimensions: obj(lpScoreDimensionFields),
  metrics: obj(lpScoreMetricFields),
  coverage: obj(lpScoreCoverageFields),
  evidence: obj(lpScoreEvidenceFields),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const lpScoreFields = {
  modelVersion: str(),
  official: bool({ literal: false }),
  note: str(),
  period: obj({
    label: str({ literal: "month-to-date-utc" }),
    fromMs: num(),
    toMs: num(),
  }),
  sol: obj(lpScoreResultFields),
  usd: obj(lpScoreResultFields),
  // Additive in schema v1: optional so pre-change payloads still validate.
  windows: optional(field("object")),
  activeScope: optional(field("object")),
  policyCoverage: optional(field("object")),
  calibration: optional(field("object")),
  // Additive in schema v1: per-dimension lever audit + ranked backlog.
  levers: optional(field("object")),
  snapshotComparisons: optional(arr()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const strategyTimelineFields = {
  events: arr(),
  epochs: arr(),
  pendingEvents: num({ minimum: 0, integer: true }),
  note: str(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const deployEpochThresholdFields = {
  minPricedTrades: num({ minimum: 0, integer: true }),
  winRateDropPp: num({ minimum: 0 }),
  pnlDropRelative: num({ minimum: 0 }),
  pnlDropMinUsd: num({ minimum: 0 }),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportSyntheticSettlementBreakdownFields = {
  totalJobs: num({ minimum: 0, integer: true }),
  confirmedJobs: num({ minimum: 0, integer: true }),
  recoveredProceedsUsd: num({ minimum: 0 }),
  swapSpreadUsd: num({ minimum: 0 }),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportEconomicAccountingFields = {
  closedTradeNetRealizedUsd: nullable(num()),
  unbookedSyntheticSettlementSpreadUsd: num({ minimum: 0 }),
  economicNetIncludingSettlementSpreadUsd: nullable(num()),
  syntheticSettlements: obj({
    ...reportSyntheticSettlementBreakdownFields,
    rollback: obj(reportSyntheticSettlementBreakdownFields),
    orphan: obj(reportSyntheticSettlementBreakdownFields),
    rollbackOperations: obj({
      total: num({ minimum: 0, integer: true }),
      failed: num({ minimum: 0, integer: true }),
      retryable: num({ minimum: 0, integer: true }),
    }),
    provenance: str(),
  }),
  note: str(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const reportFields = {
  schemaVersion: num({ literal: HARNESS_ENVELOPE_SCHEMA_VERSION }),
  generatedAtMs: num(),
  markouts: obj({
    horizons: arr(),
    entryCohorts: arr(),
    exitCohorts: arr(),
    entryRows: num(),
    exitRows: num(),
    coverage: obj(reportCoverageFields),
  }),
  capitalTime: obj(capitalTimeFields),
  charts: obj({
    pnlSparkline: str(),
    dailyHeatmap: str(),
    positionRangeBars: arr(),
  }),
  meteoraHistory: obj({
    available: bool(),
    // Additive in schema v1: distinguishes never-requested from fetch-empty.
    fetched: optional(bool()),
    reason: optional(str({ enum: ["not-requested", "no-wallet", "fetched", "fetch-empty"] })),
    provenance: str(),
    portfolioTotal: nullable(field("object")),
    portfolio: nullable(field("object")),
    note: str(),
  }),
  performance: obj(reportPerformanceFields),
  lpScore: obj(lpScoreFields),
  // Additive in schema v1: optional so pre-change payloads still validate.
  strategyTimeline: optional(obj(strategyTimelineFields)),
  deployEpochs: optional(
    obj({
      epochs: arr(),
      markers: num({ minimum: 0, integer: true }),
      thresholds: obj(deployEpochThresholdFields),
      note: str(),
    }),
  ),
  economicAccounting: optional(obj(reportEconomicAccountingFields)),
  // Additive in schema v1: fee-disposition summary from position_events.
  feeDisposition: optional(
    obj({
      claimedFeesUsd: num({ minimum: 0 }),
      exitSweptFeesUsd: num({ minimum: 0 }),
      compoundedFeesUsd: num({ minimum: 0 }),
      convertedToSolUsd: num({ minimum: 0 }),
      convertedToQuoteUsd: num({ minimum: 0 }),
      convertedFeesBookedUsd: num({ minimum: 0 }),
      conversionShortfallUsd: num({ minimum: 0 }),
      idleFeeTokensUsd: num({ minimum: 0 }),
      conversionFailureEvents: num({ minimum: 0, integer: true }),
      conversionUnresolvedEvents: num({ minimum: 0, integer: true }),
      feeRetentionPct: nullable(num({ minimum: 0, maximum: 100 })),
      feeEfficiencyPct: nullable(num({ minimum: 0, maximum: 100 })),
      note: str(),
    }),
  ),
  // Additive in schema v1: fee-efficiency summary (issue #590).
  feeEfficiency: optional(
    obj({
      capitalDeployedPct: nullable(num()),
      equityUsd: nullable(num()),
      averageDeployedUsd: nullable(num()),
      grossFeeYieldOnDeployedPct: nullable(num()),
      netAfterCostPnlUsd: nullable(num()),
      netAfterCostPnlPct: nullable(num()),
      byLane: arr(),
      byTicketBucket: arr(),
      note: str(),
    }),
  ),
  // Additive in schema v1: shadow market-stage classification + history.
  marketStage: optional(nullable(field("object"))),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

function readModelFields(portfolioFields: Readonly<Record<string, EnvelopeFieldContract>>) {
  return {
    ok: bool(),
    instanceId: str(),
    paperTrading: bool(),
    running: bool(),
    stale: bool(),
    dbPath: str(),
    timestamp: str(),
    proposals: obj({
      mode: str(),
      pending: num(),
      approved: num(),
      pendingSummary: arr(),
    }),
    portfolio: obj(portfolioFields),
    capitalEfficiency: obj(capitalEfficiencyFields),
    solEquity: obj(solEquityFields),
    paperFidelity: obj(paperFidelityFields),
    positions: arr(),
    recentDecisions: arr(),
    diagnostics: arr(),
    safetyPause: nullable(obj(safetyPauseFields)),
    safetyPauseReadFailed: bool(),
    positionsReadFailed: bool(),
    settlements: obj(settlementsSummaryFields),
    lastCycle: obj(lastCycleFields),
    // Additive in schema v1: shadow market-stage classification + history.
    marketStage: optional(nullable(field("object"))),
    managedPools: arr(),
    autonomous: obj(autonomousFields),
    realizedPnlUsd: num(),
    netIfClosedUsd: num(),
    currentEpochRegression: obj({
      tripped: bool(),
      epoch: nullable(str()),
      epochType: nullable(str({ enum: ["deploy", "config"] })),
      epochIndex: nullable(num({ minimum: 1, integer: true })),
      metric: nullable(str({ enum: ["winrate-drop", "net-pnl-drop"] })),
      delta: nullable(num()),
      reasons: arr(),
    }),
    analytics: optional(field("object")),
  };
}

// ─── CLI JSON envelopes ─────────────────────────────────────────────────────

export type CliEnvelopeCommand = "status" | "portfolio" | "proposals" | "audit-pnl" | "report";

export const CLI_ENVELOPE_CONTRACTS: Readonly<Record<CliEnvelopeCommand, HarnessEnvelopeContract>> =
  {
    status: {
      name: "prism status --json",
      fields: {
        ...readModelFields(portfolioSummaryFields),
        systemOne: obj({
          enabled: bool(),
          provider: str(),
          model: str(),
          callsToday: num(),
          estimatedSpendUsd: num(),
          breakerOpen: nullable(bool()),
        }),
      },
    },
    portfolio: {
      name: "prism portfolio --json",
      fields: {
        wallet: obj({
          balanceUsd: nullable(num()),
          balanceSol: nullable(num()),
          known: bool(),
        }),
        equity: obj({
          totalDepositedUsd: num(),
          totalCurrentValueUsd: num(),
          totalUnrealizedPnlUsd: num(),
          totalUnrealizedPnlPct: num(),
          totalFeesClaimedUsd: num(),
          totalRewardsClaimedUsd: num(),
          positionCount: num(),
          walletBalanceUsd: nullable(num()),
          totalEquityUsd: num(),
          walletKnown: bool(),
          totalRealizedPnlSol: optional(nullable(num())),
          solPriceUsd: optional(nullable(num())),
          walletBalanceSol: optional(nullable(num())),
          totalEquitySol: optional(nullable(num())),
        }),
        positions: arr(),
      },
    },
    proposals: {
      name: "prism proposals --json",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        proposals: arr(),
      },
    },
    "audit-pnl": {
      name: "prism audit-pnl --json",
      fields: {
        closedCount: num(),
        findings: arr(),
        counts: obj({
          ok: num(),
          drift: num(),
          unpriced: num(),
          "rent-unaccounted": num(),
        }),
        rentBackfill: arr(),
        reportedUsd: num(),
        adjustedUsd: num(),
        applied: num(),
        // Actualized-residual segregation (F5): forced vs independently
        // verified rows, negative residuals, and the sale-vs-withdrawal
        // cross-check. Additive — the frame document is unchanged.
        actualization: optional(
          obj({
            actualizedRows: num(),
            negativeResidualRows: num(),
            residualForcedRows: num(),
            independentlyVerifiedRows: num(),
            actualizedUsd: num(),
            negativeResidualUsd: num(),
            independentlyVerifiedUsd: num(),
            lineageRows: num(),
            lineageBookedUsd: num(),
            crossCheckedRows: num(),
            crossCheckMismatches: num(),
            maxSaleExcessUsd: optional(nullable(num())),
          }),
        ),
      },
    },
    report: {
      name: "prism report --json",
      schemaVersion: HARNESS_ENVELOPE_SCHEMA_VERSION,
      fields: reportFields,
    },
  };

/** Failure envelope shared by the proposal-queue CLI commands (`ok: false` + `code`). */
export const CLI_ERROR_ENVELOPE_CONTRACT: HarnessEnvelopeContract = {
  name: "CLI error envelope",
  fields: {
    ok: bool({ literal: false }),
    instanceId: str(),
    paperTrading: bool(),
    code: str(),
    error: str(),
    message: str(),
    remediation: str(),
    conflict: optional(field("object")),
  },
};

export function validateCliEnvelope(
  command: CliEnvelopeCommand,
  value: JsonValue,
): EnvelopeValidationResult {
  const primary = validateHarnessEnvelope(CLI_ENVELOPE_CONTRACTS[command], value);
  if (primary.ok) return primary;
  if (isJsonObject(value) && value.ok === false && hasOwn(value, "code")) {
    return validateHarnessEnvelope(CLI_ERROR_ENVELOPE_CONTRACT, value);
  }
  return primary;
}

// ─── MCP stdio tool catalog + input/response contracts ──────────────────────

export const MCP_TOOL_NAMES = [
  "prism_status",
  "prism_positions",
  "prism_report",
  "prism_decisions",
  "prism_policy",
  "prism_propose",
  "prism_pending_proposals",
  "prism_diagnostics",
  "prism_health",
  "prism_settlements",
  "prism_managed_pools",
  "prism_scan_diag",
  "prism_paper_drift",
  "prism_feedback",
  "prism_epoch_regression",
  "prism_epoch_regression_file",
] as const;

export type McpToolName = (typeof MCP_TOOL_NAMES)[number];

/** Tools that must never be registered (approval is a human CLI boundary). */
export const MCP_NEVER_EXPOSED_TOOL_NAMES = [
  "prism_approve",
  "prism_approve_proposal",
  "prism_approve_proposals",
  "prism_reject",
  "prism_close",
  "prism_execute",
] as const;

export interface McpInputFieldContract {
  readonly type: "string" | "number" | "integer" | "boolean" | "object";
  readonly enum?: ReadonlyArray<string> | undefined;
  readonly minimum?: number | undefined;
  readonly maximum?: number | undefined;
  readonly minLength?: number | undefined;
  readonly maxLength?: number | undefined;
  readonly properties?: Readonly<Record<string, McpInputFieldContract>> | undefined;
  readonly required?: ReadonlyArray<string> | undefined;
}

export interface McpToolContract {
  readonly name: McpToolName;
  readonly annotations: Readonly<Record<string, boolean>>;
  readonly inputFields: Readonly<Record<string, McpInputFieldContract>>;
  readonly required: ReadonlyArray<string>;
  readonly response?: HarnessEnvelopeContract | undefined;
}

const readOnly = { readOnlyHint: true } as const;

export const MCP_TOOL_CONTRACTS: ReadonlyArray<McpToolContract> = [
  {
    name: "prism_status",
    annotations: readOnly,
    inputFields: { limit: { type: "integer", minimum: 1, maximum: 100 } },
    required: [],
    response: {
      name: "mcp prism_status",
      fields: {
        ...readModelFields(portfolioSummaryFields),
        proposalMode: str(),
        openPositions: num(),
        maxOpenPositions: num(),
        pendingProposals: num(),
        approvedProposals: num(),
      },
    },
  },
  {
    name: "prism_positions",
    annotations: readOnly,
    inputFields: {
      pool: { type: "string" },
      poolAddress: { type: "string" },
    },
    required: [],
    response: {
      name: "mcp prism_positions",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        positionsReadFailed: bool(),
        positions: arr(),
      },
    },
  },
  {
    name: "prism_report",
    annotations: readOnly,
    inputFields: {
      wallet: { type: "string" },
      includeHistory: { type: "boolean" },
    },
    required: [],
    response: {
      name: "mcp prism_report",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        report: obj(reportFields),
      },
    },
  },
  {
    name: "prism_decisions",
    annotations: readOnly,
    inputFields: {
      pool: { type: "string" },
      poolAddress: { type: "string" },
      action: { type: "string" },
      limit: { type: "integer", minimum: 1, maximum: 100 },
    },
    required: [],
    response: {
      name: "mcp prism_decisions",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        decisions: arr(),
        count: num(),
      },
    },
  },
  {
    name: "prism_policy",
    annotations: readOnly,
    inputFields: {},
    required: [],
    response: {
      name: "mcp prism_policy",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        mode: str(),
        hardCaps: obj({
          maxPositionSizePct: num(),
          maxRebalanceRangeBins: num(),
          minProposalConfidence: num(),
          proposalStaleMs: num(),
        }),
        maxQueueSize: num(),
        sourceAgent: str(),
      },
    },
  },
  {
    name: "prism_propose",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputFields: {
      action: { type: "string", enum: ["ENTER", "EXIT", "REBALANCE", "HOLD"] },
      poolAddress: { type: "string", minLength: 1 },
      confidence: { type: "number", minimum: 0, maximum: 1 },
      positionSizeUsd: { type: "number", minimum: 0 },
      rebalanceParams: {
        type: "object",
        properties: {
          lowerBinId: { type: "integer" },
          upperBinId: { type: "integer" },
        },
        required: ["lowerBinId", "upperBinId"],
      },
      reasoning: { type: "string" },
      proposalId: { type: "string" },
      sourceAgent: { type: "string", minLength: 1, maxLength: 64 },
    },
    required: ["action", "poolAddress", "confidence"],
    response: {
      name: "mcp prism_propose",
      fields: {
        ok: bool(),
        proposalId: str(),
        status: str(),
        instanceId: str(),
        paperTrading: bool(),
        idempotent: optional(bool()),
        notice: optional(str()),
        sourceAgent: optional(nullable(str())),
        replacedIds: optional(arr()),
      },
    },
  },
  {
    name: "prism_pending_proposals",
    annotations: readOnly,
    inputFields: {
      pool: { type: "string" },
      poolAddress: { type: "string" },
    },
    required: [],
    response: {
      name: "mcp prism_pending_proposals",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        proposals: arr(),
      },
    },
  },
  {
    name: "prism_diagnostics",
    annotations: readOnly,
    inputFields: {},
    required: [],
    response: {
      name: "mcp prism_diagnostics",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        stale: bool(),
        safetyPause: nullable(obj(safetyPauseFields)),
        diagnostics: arr(),
        lastCycle: obj(lastCycleFields),
      },
    },
  },
  {
    name: "prism_health",
    annotations: readOnly,
    inputFields: {},
    required: [],
    response: {
      name: "mcp prism_health",
      fields: {
        ok: bool(),
        healthy: bool(),
        dbReadable: bool(),
        readFailed: bool(),
        safetyPauseReadFailed: bool(),
        settlementsReadFailed: bool(),
        positionsReadFailed: bool(),
        version: str(),
        instanceId: str(),
        paperTrading: bool(),
        running: bool(),
        stale: bool(),
        lastCycle: obj(lastCycleFields),
        safetyPause: nullable(obj(safetyPauseFields)),
      },
    },
  },
  {
    name: "prism_settlements",
    annotations: readOnly,
    inputFields: { status: { type: "string" } },
    required: [],
    response: {
      name: "mcp prism_settlements",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        summary: obj(settlementsSummaryFields),
        settlements: arr(),
      },
    },
  },
  {
    name: "prism_managed_pools",
    annotations: readOnly,
    inputFields: {},
    required: [],
    response: {
      name: "mcp prism_managed_pools",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        pools: arr(),
        laneFlags: obj({
          marketScanEnabled: bool(),
          launchScanEnabled: bool(),
          hotWindowEnabled: bool(),
          autonomousTokenMode: str(),
        }),
      },
    },
  },
  {
    name: "prism_scan_diag",
    annotations: readOnly,
    inputFields: {
      pages: { type: "integer", minimum: 1, maximum: 10 },
      top: { type: "integer", minimum: 1, maximum: 50 },
    },
    required: [],
  },
  {
    name: "prism_paper_drift",
    annotations: readOnly,
    inputFields: {
      paperDbPath: { type: "string", minLength: 1, maxLength: 4096 },
      liveDbPath: { type: "string", minLength: 1, maxLength: 4096 },
      windowDays: { type: "integer", minimum: 1, maximum: 365 },
      top: { type: "integer", minimum: 1, maximum: 50 },
    },
    required: ["paperDbPath"],
  },
  {
    name: "prism_feedback",
    annotations: readOnly,
    inputFields: {
      category: {
        type: "string",
        enum: ["bug", "improvement", "profitability", "ux", "ax"],
      },
      title: { type: "string", minLength: 1 },
      body: { type: "string" },
      includeConfig: { type: "boolean" },
    },
    required: ["category", "title"],
    response: {
      name: "mcp prism_feedback",
      fields: {
        ok: bool(),
        instanceId: str(),
        paperTrading: bool(),
        category: str(),
        title: str(),
        body: str(),
        markdown: str(),
        url: str(),
        prefilledUrl: str(),
        submitted: bool(),
        mode: str(),
        issueUrl: nullable(str()),
        diagnostics: field("object"),
        reason: optional(str()),
      },
    },
  },
  {
    name: "prism_epoch_regression",
    annotations: readOnly,
    inputFields: {},
    required: [],
    response: {
      name: "mcp prism_epoch_regression",
      fields: {
        ok: bool(),
        status: obj({
          tripped: bool(),
          epoch: nullable(str()),
          epochType: nullable(str({ enum: ["deploy", "config"] })),
          epochIndex: nullable(num({ minimum: 1, integer: true })),
          metric: nullable(str({ enum: ["winrate-drop", "net-pnl-drop"] })),
          delta: nullable(num()),
          reasons: arr(),
        }),
        epoch: nullable(field("object")),
        metric: nullable(str({ enum: ["winrate-drop", "net-pnl-drop"] })),
        delta: nullable(num()),
        thresholds: obj(deployEpochThresholdFields),
        current: nullable(field("object")),
        previous: nullable(field("object")),
        evidence: arr(),
        totalEvidenceRows: num({ minimum: 0, integer: true }),
      },
    },
  },
  {
    name: "prism_epoch_regression_file",
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    inputFields: { dryRun: { type: "boolean" } },
    required: [],
    response: {
      name: "mcp prism_epoch_regression_file",
      fields: {
        ok: bool(),
        filed: bool(),
        mode: str(),
        issueUrl: nullable(str()),
        reason: optional(str()),
        remediation: optional(str()),
        payload: obj({
          dedupeKey: str(),
          marker: str(),
          title: str(),
          body: str(),
          evidenceRows: num({ minimum: 0, integer: true }),
          totalEvidenceRows: num({ minimum: 0, integer: true }),
          truncatedEvidence: bool(),
        }),
      },
    },
  },
];

function sortedEqual(left: ReadonlyArray<string>, right: ReadonlyArray<string>): boolean {
  if (left.length !== right.length) return false;
  return left.every((value, index) => value === right[index]);
}

function toStringArray(value: JsonValue | undefined): string[] {
  if (value === undefined || !isJsonArray(value)) return [];
  return value.filter(isJsonString).sort();
}

function asJsonObjectOrEmpty(value: JsonValue | undefined) {
  return value !== undefined && isJsonObject(value) ? value : {};
}

function validateMcpEnum(
  actual: JsonObject,
  expected: McpInputFieldContract,
  path: string,
  issues: string[],
): void {
  if (expected.enum === undefined) return;
  const enumValue = actual.enum;
  const actualEnum = enumValue !== undefined && isJsonArray(enumValue) ? enumValue : [];
  if (JSON.stringify(actualEnum) === JSON.stringify(expected.enum)) return;
  issues.push(
    `${path}.enum: expected ${JSON.stringify(expected.enum)}, got ${JSON.stringify(actualEnum)}`,
  );
}

const MCP_CONSTRAINT_KEYS = ["minimum", "maximum", "minLength", "maxLength"] as const;

function validateMcpConstraints(
  actual: JsonObject,
  expected: McpInputFieldContract,
  path: string,
  issues: string[],
): void {
  for (const key of MCP_CONSTRAINT_KEYS) {
    const expectedValue = expected[key];
    if (expectedValue === undefined || actual[key] === expectedValue) continue;
    issues.push(`${path}.${key}: expected ${expectedValue}, got ${JSON.stringify(actual[key])}`);
  }
}

function validateMcpRequired(
  actual: JsonObject,
  expected: McpInputFieldContract,
  path: string,
  issues: string[],
): void {
  if (expected.required === undefined) return;
  const actualRequired = toStringArray(actual.required);
  const expectedRequired = [...expected.required].sort();
  if (sortedEqual(actualRequired, expectedRequired)) return;
  issues.push(
    `${path}.required: expected ${JSON.stringify(expectedRequired)}, got ${JSON.stringify(actualRequired)}`,
  );
}

function validateMcpNestedProperties(
  actual: JsonObject,
  expected: McpInputFieldContract,
  path: string,
  issues: string[],
): void {
  if (expected.properties === undefined) return;
  const actualProperties = asJsonObjectOrEmpty(actual.properties);
  const expectedKeys = Object.keys(expected.properties).sort();
  const actualKeys = Object.keys(actualProperties).sort();
  if (!sortedEqual(actualKeys, expectedKeys)) {
    issues.push(
      `${path}.properties: expected keys ${JSON.stringify(expectedKeys)}, got ${JSON.stringify(actualKeys)}`,
    );
  }
  for (const [key, child] of Object.entries(expected.properties)) {
    validateMcpInputField(actualProperties[key], child, `${path}.properties.${key}`, issues);
  }
  validateMcpRequired(actual, expected, path, issues);
}

function validateMcpInputField(
  actual: JsonValue | undefined,
  expected: McpInputFieldContract,
  path: string,
  issues: string[],
): void {
  if (actual === undefined || !isJsonObject(actual)) {
    issues.push(`${path}: input property schema missing`);
    return;
  }
  if (actual.type !== expected.type) {
    issues.push(`${path}.type: expected ${expected.type}, got ${JSON.stringify(actual.type)}`);
  }
  validateMcpEnum(actual, expected, path, issues);
  validateMcpConstraints(actual, expected, path, issues);
  if (expected.properties !== undefined) {
    validateMcpNestedProperties(actual, expected, path, issues);
  }
}

function validateMcpAnnotations(
  actual: JsonObject,
  expected: McpToolContract,
  issues: string[],
): void {
  const annotations = asJsonObjectOrEmpty(actual.annotations);
  const actualKeys = Object.keys(annotations).sort();
  const expectedKeys = Object.keys(expected.annotations).sort();
  if (!sortedEqual(actualKeys, expectedKeys)) {
    issues.push(
      `${expected.name}.annotations: expected keys ${JSON.stringify(expectedKeys)}, got ${JSON.stringify(actualKeys)}`,
    );
  }
  for (const [key, value] of Object.entries(expected.annotations)) {
    if (annotations[key] === value) continue;
    issues.push(
      `${expected.name}.annotations.${key}: expected ${value}, got ${JSON.stringify(annotations[key])}`,
    );
  }
}

function validateMcpInputSchema(
  actual: JsonObject,
  expected: McpToolContract,
  issues: string[],
): void {
  const schemaValue = actual.inputSchema;
  if (schemaValue === undefined || !isJsonObject(schemaValue)) {
    issues.push(`${expected.name}.inputSchema: expected object schema`);
    return;
  }
  if (schemaValue.type !== "object") {
    issues.push(
      `${expected.name}.inputSchema.type: expected object, got ${JSON.stringify(schemaValue.type)}`,
    );
  }
  const properties = asJsonObjectOrEmpty(schemaValue.properties);
  const expectedKeys = Object.keys(expected.inputFields).sort();
  const actualKeys = Object.keys(properties).sort();
  if (!sortedEqual(actualKeys, expectedKeys)) {
    issues.push(
      `${expected.name}.inputSchema.properties: expected keys ${JSON.stringify(expectedKeys)}, got ${JSON.stringify(actualKeys)}`,
    );
  }
  for (const [key, contract] of Object.entries(expected.inputFields)) {
    validateMcpInputField(
      properties[key],
      contract,
      `${expected.name}.inputSchema.properties.${key}`,
      issues,
    );
  }
  const actualRequired = toStringArray(schemaValue.required);
  const expectedRequired = [...expected.required].sort();
  if (!sortedEqual(actualRequired, expectedRequired)) {
    issues.push(
      `${expected.name}.inputSchema.required: expected ${JSON.stringify(expectedRequired)}, got ${JSON.stringify(actualRequired)}`,
    );
  }
}

function validateMcpToolContract(
  actual: JsonObject,
  expected: McpToolContract,
  issues: string[],
): void {
  validateMcpAnnotations(actual, expected, issues);
  validateMcpInputSchema(actual, expected, issues);
}

function validateToolNameSafety(name: string, issues: string[]): void {
  if (MCP_NEVER_EXPOSED_TOOL_NAMES.some((forbidden) => forbidden === name)) {
    issues.push(`tools.${name}: forbidden self-approval/execution tool exposed`);
  }
  if (/approve/i.test(name)) {
    issues.push(`tools.${name}: approve-like tool must never be exposed over MCP`);
  }
}

function validateCatalogNames(tools: ReadonlyArray<JsonValue>, issues: string[]): string[] {
  const names: string[] = [];
  for (const tool of tools) {
    if (tool === null || !isJsonObject(tool) || !isJsonString(tool.name)) {
      issues.push("tools: every tool entry must carry a string name");
      continue;
    }
    names.push(tool.name);
    validateToolNameSafety(tool.name, issues);
  }
  return names;
}

function validateCatalogMembership(names: ReadonlyArray<string>, issues: string[]): void {
  if (
    sortedEqual([...names].sort(), [...MCP_TOOL_NAMES].sort()) &&
    names.length === MCP_TOOL_NAMES.length
  ) {
    return;
  }
  issues.push(
    `tools: expected exact catalog ${JSON.stringify([...MCP_TOOL_NAMES])}, got ${JSON.stringify(names)}`,
  );
}

function validateCatalogTool(
  tools: ReadonlyArray<JsonValue>,
  expected: McpToolContract,
  issues: string[],
): void {
  const actual = tools.find(
    (tool): tool is JsonObject => isJsonObject(tool) && tool.name === expected.name,
  );
  if (actual === undefined) {
    issues.push(`tools.${expected.name}: missing from registered catalog`);
    return;
  }
  validateMcpToolContract(actual, expected, issues);
}

/** Validate the live `tools/list` catalog against the frozen catalog + safety invariants. */
export function validateMcpToolCatalog(tools: JsonValue): EnvelopeValidationResult {
  if (!isJsonArray(tools)) return { ok: false, issues: ["tools: expected array"] };
  const issues: string[] = [];
  const names = validateCatalogNames(tools, issues);
  validateCatalogMembership(names, issues);
  for (const expected of MCP_TOOL_CONTRACTS) validateCatalogTool(tools, expected, issues);
  return { ok: issues.length === 0, issues };
}

/** Failure envelope emitted by MCP tools (`isError: true`, `ok: false` + `code`). */
export const MCP_ERROR_ENVELOPE_CONTRACT: HarnessEnvelopeContract = {
  name: "MCP error envelope",
  fields: {
    ok: bool({ literal: false }),
    code: str(),
    error: str(),
    message: str(),
    remediation: str(),
    instanceId: str(),
    paperTrading: bool(),
    conflict: optional(field("object")),
  },
};

/** Validate one MCP tool response payload against its frozen envelope contract. */
export function validateMcpResponseEnvelope(
  toolName: string,
  value: JsonValue,
): EnvelopeValidationResult {
  const contract = MCP_TOOL_CONTRACTS.find((entry) => entry.name === toolName)?.response;
  if (contract === undefined) {
    return { ok: false, issues: [`tools.${toolName}: no frozen response contract`] };
  }
  const primary = validateHarnessEnvelope(contract, value);
  if (primary.ok) return primary;
  if (isJsonObject(value) && value.ok === false && hasOwn(value, "code")) {
    return validateHarnessEnvelope(MCP_ERROR_ENVELOPE_CONTRACT, value);
  }
  return primary;
}

// ─── HTTP status API GET endpoints + error envelope ─────────────────────────

export const HTTP_STATUS_ENDPOINTS = [
  "/health",
  "/status",
  "/positions",
  "/decisions",
  "/config",
  "/agent-policy",
  "/proposals",
  "/diagnostics",
  "/settlements",
  "/v1/summary",
  "/v1/positions",
  "/v1/scan/latest",
  ...COMPANION_V1_NEW_ENDPOINTS,
] as const;

/** The one streaming (SSE) route; not part of the JSON envelope catalog. */
export const HTTP_STATUS_STREAM_ENDPOINT = "/v1/events/stream";

export type HttpStatusEndpoint = (typeof HTTP_STATUS_ENDPOINTS)[number];

/** Fields that must never appear in a HTTP response (secrets/RPC/keys). */
export const HTTP_FORBIDDEN_SECRET_FIELDS = [
  "walletPrivateKey",
  "WALLET_PRIVATE_KEY",
  "heliusApiKey",
  "HELIUS_API_KEY",
  "solanaRpcUrl",
  "SOLANA_RPC_URL",
  "solanaRpcFallbackUrl",
  "SOLANA_RPC_FALLBACK_URL",
  "githubToken",
  "GITHUB_TOKEN",
  "cloudflareApiToken",
  "CLOUDFLARE_API_TOKEN",
  "telegramBotToken",
  "TELEGRAM_BOT_TOKEN",
  "botApiSecret",
  "BOT_API_SECRET",
  "telegramWebhookSecret",
  "TELEGRAM_WEBHOOK_SECRET",
  "anthropicApiKey",
  "ANTHROPIC_API_KEY",
  "openaiApiKey",
  "OPENAI_API_KEY",
  "credentials",
] as const;

export const HTTP_DISALLOWED_WRITE_METHODS = ["POST", "PUT", "DELETE", "PATCH"] as const;

const httpPortfolioFields = {
  ...portfolioSummaryFields,
  totalValueUsd: num(),
  unrealizedPnlUsd: num(),
  openPositions: num(),
  maxPositions: num(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const agentPolicyFields = {
  mode: str(),
  proposalsQueued: num(),
  lastProposalAt: nullable(num()),
  hardCaps: obj({
    maxPositionSizePct: num(),
    maxRebalanceRangeBins: num(),
    minProposalConfidence: num(),
    proposalStaleMs: num(),
  }),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const companionPositionFields = {
  positionId: str(),
  poolAddress: str(),
  pair: str(),
  lane: str({ enum: ["normal", "hot-window", "launch", "fallen-angel"] }),
  inRange: nullable(bool()),
  oorSide: nullable(str({ enum: ["above", "below"] })),
  openedAt: nullable(str()),
  ageMinutes: nullable(num()),
  entryUsd: num(),
  currentUsd: num(),
  accruedFeesUsd: num(),
  unrealizedPnlUsd: num(),
  unrealizedPnlPct: num(),
  lowerBinId: nullable(num()),
  upperBinId: nullable(num()),
  activeBinId: nullable(num()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const companionPnlPeriodFields = {
  closedPositions: num({ minimum: 0, integer: true }),
  winRatePct: num({ minimum: 0, maximum: 100 }),
  realizedPnlUsd: num(),
  realizedPnlPct: num(),
  capitalDeployedUsd: num({ minimum: 0 }),
  feesEarnedUsd: num({ minimum: 0 }),
  bestTradeUsd: num(),
  worstTradeUsd: num(),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

const companionScanPoolFields = {
  poolAddress: str(),
  action: str(),
  confidence: num(),
  executed: bool(),
  cycleId: str(),
  timestamp: str(),
  reasoning: str(),
  gates: arr(),
  ruleIds: arr(),
  error: nullable(str()),
} satisfies Readonly<Record<string, EnvelopeFieldContract>>;

export const HTTP_ENVELOPE_CONTRACTS: Readonly<
  Record<HttpStatusEndpoint, HarnessEnvelopeContract>
> = {
  "/health": {
    name: "GET /health",
    fields: {
      ok: bool(),
      healthy: bool(),
      dbReadable: bool(),
      stale: bool(),
      readFailed: bool(),
      safetyPauseReadFailed: bool(),
      settlementsReadFailed: bool(),
      positionsReadFailed: bool(),
      uptimeMs: num(),
      version: str(),
      instanceId: str(),
      paperTrading: bool(),
      running: bool(),
      lastCycle: obj(lastCycleFields),
      safetyPause: nullable(obj(safetyPauseFields)),
      source: str(),
    },
  },
  "/status": {
    name: "GET /status",
    fields: {
      ...readModelFields(httpPortfolioFields),
      uptimeMs: num(),
      scanCount: num(),
      lastCycleAt: nullable(num()),
    },
  },
  "/positions": {
    name: "GET /positions",
    fields: {
      ok: bool(),
      instanceId: str(),
      paperTrading: bool(),
      positionsReadFailed: bool(),
      positions: arr(),
    },
  },
  "/decisions": {
    name: "GET /decisions",
    fields: {
      ok: bool(),
      instanceId: str(),
      paperTrading: bool(),
      decisions: arr(),
    },
  },
  "/config": {
    name: "GET /config",
    forbidFields: HTTP_FORBIDDEN_SECRET_FIELDS,
    fields: {
      paperTrading: bool(),
      scanIntervalMs: num(),
      minPoolTvlUsd: num(),
      minFeeIlRatio: num(),
      tvlDropExitPct: num(),
      volumeAuthThreshold: num(),
      confidenceThreshold: num(),
      paperPortfolioUsd: num(),
      minBinUtilization: num(),
      maxRebalanceRangeBins: num(),
      maxOpenPositions: num(),
      stopLossPct: num(),
      trailingStopPct: num(),
      agentHttpPort: num(),
      agentProposalMode: str(),
      agentProposalStaleMs: num(),
    },
  },
  "/agent-policy": {
    name: "GET /agent-policy",
    fields: agentPolicyFields,
  },
  "/proposals": {
    name: "GET /proposals",
    fields: {
      ok: bool(),
      instanceId: str(),
      paperTrading: bool(),
      mode: str(),
      pending: num(),
      approved: num(),
      pendingSummary: arr(),
      proposals: arr(),
    },
  },
  "/diagnostics": {
    name: "GET /diagnostics",
    fields: {
      ok: bool(),
      instanceId: str(),
      paperTrading: bool(),
      stale: bool(),
      safetyPause: nullable(obj(safetyPauseFields)),
      diagnostics: arr(),
      lastCycle: obj(lastCycleFields),
    },
  },
  "/settlements": {
    name: "GET /settlements",
    fields: {
      ok: bool(),
      instanceId: str(),
      paperTrading: bool(),
      summary: obj(settlementsSummaryFields),
      settlements: arr(),
    },
  },
  "/v1/summary": {
    name: "GET /v1/summary",
    schemaVersion: 1,
    fields: {
      schemaVersion: num(),
      timestamp: str(),
      version: str(),
      paperTrading: bool(),
      running: bool(),
      healthy: bool(),
      dbReadable: bool(),
      positionsReadFailed: bool(),
      safetyPause: nullable(obj(safetyPauseFields)),
      walletUsd: nullable(num()),
      deployedUsd: num(),
      equityUsd: num(),
      realizedPnlUsd: num(),
      realizedPnlSol: nullable(num()),
      openCount: num(),
      maxOpenPositions: num(),
      // Additive in schema v1: closed-trade performance for companion PnL cards.
      // Only present when the caller asks for it (`?include=pnl`).
      pnl: optional(
        obj({
          periods: obj({
            "all-time": obj(companionPnlPeriodFields),
            "7d": obj(companionPnlPeriodFields),
            "30d": obj(companionPnlPeriodFields),
            "90d": obj(companionPnlPeriodFields),
          }),
        }),
      ),
    },
  },
  "/v1/positions": {
    name: "GET /v1/positions",
    schemaVersion: 1,
    fields: {
      schemaVersion: num(),
      timestamp: str(),
      dbReadable: bool(),
      positionsReadFailed: bool(),
      count: num(),
      totalValueUsd: num(),
      totalUnrealizedPnlUsd: num(),
      totalAccruedFeesUsd: num(),
      positions: arr({ items: obj(companionPositionFields) }),
    },
  },
  "/v1/scan/latest": {
    name: "GET /v1/scan/latest",
    schemaVersion: 1,
    fields: {
      schemaVersion: num(),
      timestamp: str(),
      lastCycleAt: nullable(str()),
      slots: obj({
        open: num(),
        max: num(),
        byLane: obj({
          normal: num(),
          "hot-window": num(),
          launch: num(),
          "fallen-angel": num(),
        }),
      }),
      pools: arr({ items: obj(companionScanPoolFields) }),
    },
  },
  ...COMPANION_V1_ENVELOPE_CONTRACTS,
};

export const HTTP_ERROR_ENVELOPE_CONTRACT: HarnessEnvelopeContract = {
  name: "HTTP error envelope",
  fields: {
    ok: bool({ literal: false }),
    code: str(),
    error: str(),
    message: str(),
  },
};

function httpContractFor(pathname: string): HarnessEnvelopeContract | null {
  for (const endpoint of HTTP_STATUS_ENDPOINTS) {
    if (endpoint === pathname) return HTTP_ENVELOPE_CONTRACTS[endpoint];
  }
  return null;
}

export function validateHttpStatusEnvelope(
  pathname: string,
  value: JsonValue,
): EnvelopeValidationResult {
  const contract = httpContractFor(pathname);
  if (contract === null) {
    return { ok: false, issues: [`${pathname}: unknown HTTP status endpoint`] };
  }
  return validateHarnessEnvelope(contract, value);
}
