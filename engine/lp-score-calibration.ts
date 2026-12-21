/**
 * Manual Fabriq LP-score snapshot import + comparison for the internal Prism
 * LP diagnostic (#596).
 *
 * No network, payment, scraping, or secrets: operators paste a consented
 * Fabriq API response or manually transcribe the UI card into JSON/CSV and
 * pass the local file to `prism report --fabriq-snapshot <path>`. Snapshots
 * remain fixtures (no wallet address is required); tests use synthetic values.
 */
import { Schema } from "effect";
import type {
  FabriqActiveSummary,
  FabriqSnapshot,
  FabriqSnapshotCoverage,
  FabriqSnapshotEvidence,
  FabriqSnapshotFeeBreakdown,
  FabriqSnapshotProfitability,
  LpScoreCurrency,
  LpScoreDimensions,
  LpScoreSnapshotComparison,
  ReportLpScoreBlock,
} from "./lp-score-types.js";
export type {
  FabriqActiveSummary,
  FabriqSnapshot,
  FabriqSnapshotCoverage,
  FabriqSnapshotEvidence,
  FabriqSnapshotFeeBreakdown,
  FabriqSnapshotProfitability,
  LpScoreSnapshotComparison,
} from "./lp-score-types.js";

/** Parse/validation failure for a manual Fabriq snapshot file. */
class FabriqSnapshotParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FabriqSnapshotParseError";
  }
}

const CoercedNumberSchema = Schema.Union([Schema.Number, Schema.NumberFromString]);
const NullableCoercedNumberSchema = Schema.NullOr(CoercedNumberSchema);
const StringOrNumberSchema = Schema.Union([Schema.String, CoercedNumberSchema]);
const NullableStringOrNumberSchema = Schema.NullOr(StringOrNumberSchema);
const NullableStringSchema = Schema.NullOr(Schema.String);

const DimensionObjectSchema = Schema.Struct({
  score: Schema.optional(NullableCoercedNumberSchema),
  value: Schema.optional(NullableCoercedNumberSchema),
  dimensionScore: Schema.optional(NullableCoercedNumberSchema),
});
const DimensionScoreSchema = Schema.Union([
  CoercedNumberSchema,
  DimensionObjectSchema,
  Schema.Null,
]);
const DimensionsObjectSchema = Schema.Struct({
  profit_earned: Schema.optional(DimensionScoreSchema),
  profitEarned: Schema.optional(DimensionScoreSchema),
  profit: Schema.optional(DimensionScoreSchema),
  capital_efficiency: Schema.optional(DimensionScoreSchema),
  capitalEfficiency: Schema.optional(DimensionScoreSchema),
  capital: Schema.optional(DimensionScoreSchema),
  fee_efficiency: Schema.optional(DimensionScoreSchema),
  feeEfficiency: Schema.optional(DimensionScoreSchema),
  fee: Schema.optional(DimensionScoreSchema),
  consistency: Schema.optional(DimensionScoreSchema),
  loss_control: Schema.optional(DimensionScoreSchema),
  lossControl: Schema.optional(DimensionScoreSchema),
  loss: Schema.optional(DimensionScoreSchema),
});
const DimensionListItemSchema = Schema.Struct({
  name: Schema.optional(NullableStringSchema),
  key: Schema.optional(NullableStringSchema),
  dimension: Schema.optional(NullableStringSchema),
  score: Schema.optional(NullableCoercedNumberSchema),
  value: Schema.optional(NullableCoercedNumberSchema),
  dimensionScore: Schema.optional(NullableCoercedNumberSchema),
});
const DimensionsSchema = Schema.Union([
  DimensionsObjectSchema,
  Schema.Array(DimensionListItemSchema),
  Schema.Null,
]);

const PeriodSchema = Schema.Struct({
  from: Schema.optional(NullableStringOrNumberSchema),
  to: Schema.optional(NullableStringOrNumberSchema),
  fromMs: Schema.optional(NullableStringOrNumberSchema),
  toMs: Schema.optional(NullableStringOrNumberSchema),
  label: Schema.optional(NullableStringSchema),
});
const CoverageSchema = Schema.Struct({
  positions_scored: Schema.optional(NullableCoercedNumberSchema),
  positionsScored: Schema.optional(NullableCoercedNumberSchema),
  scored: Schema.optional(NullableCoercedNumberSchema),
  excluded_incomplete: Schema.optional(NullableCoercedNumberSchema),
  excludedIncomplete: Schema.optional(NullableCoercedNumberSchema),
  excluded_unverifiable_quality: Schema.optional(NullableCoercedNumberSchema),
  excludedUnverifiableQuality: Schema.optional(NullableCoercedNumberSchema),
  excluded_ineligible: Schema.optional(NullableCoercedNumberSchema),
  excludedIneligible: Schema.optional(NullableCoercedNumberSchema),
  excluded_dust: Schema.optional(NullableCoercedNumberSchema),
  excludedDust: Schema.optional(NullableCoercedNumberSchema),
  excluded_empty: Schema.optional(NullableCoercedNumberSchema),
  excludedEmpty: Schema.optional(NullableCoercedNumberSchema),
});
const EvidenceSchema = Schema.Struct({
  active_weeks: Schema.optional(NullableCoercedNumberSchema),
  activeWeeks: Schema.optional(NullableCoercedNumberSchema),
  required_weeks: Schema.optional(NullableCoercedNumberSchema),
  requiredWeeks: Schema.optional(NullableCoercedNumberSchema),
  factor: Schema.optional(NullableCoercedNumberSchema),
  level: Schema.optional(NullableStringSchema),
});
const ProfitabilitySchema = Schema.Struct({
  net_pnl: Schema.optional(NullableCoercedNumberSchema),
  netPnl: Schema.optional(NullableCoercedNumberSchema),
  gross_profit: Schema.optional(NullableCoercedNumberSchema),
  grossProfit: Schema.optional(NullableCoercedNumberSchema),
  gross_loss: Schema.optional(NullableCoercedNumberSchema),
  grossLoss: Schema.optional(NullableCoercedNumberSchema),
  profit_factor: Schema.optional(NullableCoercedNumberSchema),
  profitFactor: Schema.optional(NullableCoercedNumberSchema),
});
const FeeBreakdownSchema = Schema.Struct({
  fees: Schema.optional(NullableCoercedNumberSchema),
  rewards: Schema.optional(NullableCoercedNumberSchema),
  liquidity_pnl: Schema.optional(NullableCoercedNumberSchema),
  liquidityPnl: Schema.optional(NullableCoercedNumberSchema),
  retained_fee_pct: Schema.optional(NullableCoercedNumberSchema),
  retainedFeePct: Schema.optional(NullableCoercedNumberSchema),
  profit_source: Schema.optional(NullableStringSchema),
  profitSource: Schema.optional(NullableStringSchema),
});
const ActiveSummarySchema = Schema.Struct({
  positions: Schema.optional(NullableCoercedNumberSchema),
  position_count: Schema.optional(NullableCoercedNumberSchema),
  positionCount: Schema.optional(NullableCoercedNumberSchema),
  count: Schema.optional(NullableCoercedNumberSchema),
  pools: Schema.optional(NullableCoercedNumberSchema),
  pool_count: Schema.optional(NullableCoercedNumberSchema),
  poolCount: Schema.optional(NullableCoercedNumberSchema),
  deposited_usd: Schema.optional(NullableCoercedNumberSchema),
  depositedUsd: Schema.optional(NullableCoercedNumberSchema),
  total_deposited_usd: Schema.optional(NullableCoercedNumberSchema),
  totalDepositedUsd: Schema.optional(NullableCoercedNumberSchema),
  current_value_usd: Schema.optional(NullableCoercedNumberSchema),
  currentValueUsd: Schema.optional(NullableCoercedNumberSchema),
  current_position_usd: Schema.optional(NullableCoercedNumberSchema),
  currentPositionUsd: Schema.optional(NullableCoercedNumberSchema),
  withdrawn_usd: Schema.optional(NullableCoercedNumberSchema),
  withdrawnUsd: Schema.optional(NullableCoercedNumberSchema),
  total_withdrawn_usd: Schema.optional(NullableCoercedNumberSchema),
  totalWithdrawnUsd: Schema.optional(NullableCoercedNumberSchema),
  claimed_fees_usd: Schema.optional(NullableCoercedNumberSchema),
  claimedFeesUsd: Schema.optional(NullableCoercedNumberSchema),
  pending_fees_usd: Schema.optional(NullableCoercedNumberSchema),
  pendingFeesUsd: Schema.optional(NullableCoercedNumberSchema),
});

const SnapshotSchema = Schema.Struct({
  source: Schema.optional(NullableStringSchema),
  provenance: Schema.optional(NullableStringSchema),
  snapshotSource: Schema.optional(NullableStringSchema),
  capturedAt: Schema.optional(NullableStringOrNumberSchema),
  captured_at: Schema.optional(NullableStringOrNumberSchema),
  fetchedAt: Schema.optional(NullableStringOrNumberSchema),
  fetched_at: Schema.optional(NullableStringOrNumberSchema),
  from: Schema.optional(NullableStringOrNumberSchema),
  fromDate: Schema.optional(NullableStringOrNumberSchema),
  from_date: Schema.optional(NullableStringOrNumberSchema),
  fromMs: Schema.optional(NullableStringOrNumberSchema),
  to: Schema.optional(NullableStringOrNumberSchema),
  toDate: Schema.optional(NullableStringOrNumberSchema),
  to_date: Schema.optional(NullableStringOrNumberSchema),
  toMs: Schema.optional(NullableStringOrNumberSchema),
  periodLabel: Schema.optional(NullableStringSchema),
  period_label: Schema.optional(NullableStringSchema),
  period: Schema.optional(Schema.NullOr(PeriodSchema)),
  currency: Schema.optional(NullableStringSchema),
  scoreCurrency: Schema.optional(NullableStringSchema),
  score_currency: Schema.optional(NullableStringSchema),
  status: Schema.optional(NullableStringSchema),
  score: Schema.optional(NullableCoercedNumberSchema),
  officialScore: Schema.optional(NullableCoercedNumberSchema),
  lpScore: Schema.optional(NullableCoercedNumberSchema),
  modelVersion: Schema.optional(NullableStringSchema),
  model_version: Schema.optional(NullableStringSchema),
  dimensions: Schema.optional(DimensionsSchema),
  coverage: Schema.optional(Schema.NullOr(CoverageSchema)),
  cov: Schema.optional(Schema.NullOr(CoverageSchema)),
  evidence: Schema.optional(Schema.NullOr(EvidenceSchema)),
  profitability: Schema.optional(Schema.NullOr(ProfitabilitySchema)),
  fee_breakdown: Schema.optional(Schema.NullOr(FeeBreakdownSchema)),
  feeBreakdown: Schema.optional(Schema.NullOr(FeeBreakdownSchema)),
  active_positions: Schema.optional(Schema.NullOr(ActiveSummarySchema)),
  activePositions: Schema.optional(Schema.NullOr(ActiveSummarySchema)),
  active_summary: Schema.optional(Schema.NullOr(ActiveSummarySchema)),
  activeSummary: Schema.optional(Schema.NullOr(ActiveSummarySchema)),
  active: Schema.optional(Schema.NullOr(ActiveSummarySchema)),
  notes: Schema.optional(NullableStringSchema),
  note: Schema.optional(NullableStringSchema),
});

const SnapshotsEnvelopeSchema = Schema.Struct({ snapshots: Schema.Array(SnapshotSchema) });
const SnapshotInputUnionSchema = Schema.Union([
  Schema.Array(SnapshotSchema),
  SnapshotsEnvelopeSchema,
  SnapshotSchema,
]);
const SnapshotJsonSchema = Schema.fromJsonString(SnapshotInputUnionSchema);

type SnapshotInput = Schema.Schema.Type<typeof SnapshotSchema>;
type DimensionScoreValue = Schema.Schema.Type<typeof DimensionScoreSchema>;

function firstPresent<T>(values: ReadonlyArray<T | null | undefined>): T | null {
  for (const value of values) {
    if (value !== null && value !== undefined) return value;
  }
  return null;
}

function nullableText(value: string | null | undefined): string | null {
  if (value == null) return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function textOrNumber(value: string | number | null | undefined): string | null {
  if (value == null) return null;
  const text = String(value).trim();
  return text.length > 0 ? text : null;
}

function nullableNumber(value: number | null | undefined): number | null {
  return value == null ? null : value;
}

function parseDateMs(value: string | number | null | undefined, endOfDay: boolean): number | null {
  if (value == null) return null;
  if (Schema.is(Schema.Number)(value)) return Number.isFinite(value) ? value : null;
  const trimmed = value.trim();
  if (trimmed.length === 0) return null;
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return Date.parse(`${trimmed}T${endOfDay ? "23:59:59.999" : "00:00:00.000"}Z`);
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

function dimensionScore(value: DimensionScoreValue | undefined): number | null {
  if (value == null) return null;
  if (Schema.is(DimensionObjectSchema)(value)) {
    return value.score ?? value.value ?? value.dimensionScore ?? null;
  }
  return value;
}

function firstDimension(values: ReadonlyArray<DimensionScoreValue | undefined>): number | null {
  return firstPresent(values.map((value) => dimensionScore(value)));
}

function dimensionFromObject(
  dimensions: Schema.Schema.Type<typeof DimensionsObjectSchema>,
): LpScoreDimensions {
  return {
    profitEarned: firstDimension([
      dimensions.profit_earned,
      dimensions.profitEarned,
      dimensions.profit,
    ]),
    capitalEfficiency: firstDimension([
      dimensions.capital_efficiency,
      dimensions.capitalEfficiency,
      dimensions.capital,
    ]),
    feeEfficiency: firstDimension([
      dimensions.fee_efficiency,
      dimensions.feeEfficiency,
      dimensions.fee,
    ]),
    consistency: dimensionScore(dimensions.consistency),
    lossControl: firstDimension([dimensions.loss_control, dimensions.lossControl, dimensions.loss]),
  };
}

function normalizeDimensionName(value: string): string {
  return value.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
}

function dimensionsFromList(
  items: ReadonlyArray<Schema.Schema.Type<typeof DimensionListItemSchema>>,
): LpScoreDimensions {
  const found = new Map<string, number | null>();
  for (const item of items) {
    const name = nullableText(item.name ?? item.key ?? item.dimension);
    if (name === null) continue;
    found.set(normalizeDimensionName(name), dimensionScore(item));
  }
  return {
    profitEarned: firstPresent([
      found.get(normalizeDimensionName("profit_earned")),
      found.get("profit"),
    ]),
    capitalEfficiency: firstPresent([
      found.get(normalizeDimensionName("capital_efficiency")),
      found.get("capital"),
    ]),
    feeEfficiency: firstPresent([
      found.get(normalizeDimensionName("fee_efficiency")),
      found.get("fee"),
    ]),
    consistency: found.get(normalizeDimensionName("consistency")) ?? null,
    lossControl: firstPresent([
      found.get(normalizeDimensionName("loss_control")),
      found.get("loss"),
    ]),
  };
}

function parseDimensions(value: SnapshotInput["dimensions"]): LpScoreDimensions {
  if (value == null) {
    return {
      profitEarned: null,
      capitalEfficiency: null,
      feeEfficiency: null,
      consistency: null,
      lossControl: null,
    };
  }
  if (Schema.is(DimensionsObjectSchema)(value)) return dimensionFromObject(value);
  if (Schema.is(Schema.Array(DimensionListItemSchema))(value)) return dimensionsFromList(value);
  return dimensionFromObject({
    profit_earned: dimensionScore(value),
    capital_efficiency: null,
    fee_efficiency: null,
    consistency: null,
    loss_control: null,
  });
}

function parseCoverage(value: SnapshotInput["coverage"]): FabriqSnapshotCoverage | null {
  if (value == null) return null;
  return {
    positionsScored: nullableNumber(
      firstPresent([value.positions_scored, value.positionsScored, value.scored]),
    ),
    excludedIncomplete: nullableNumber(
      firstPresent([value.excluded_incomplete, value.excludedIncomplete]),
    ),
    excludedUnverifiableQuality: nullableNumber(
      firstPresent([value.excluded_unverifiable_quality, value.excludedUnverifiableQuality]),
    ),
    excludedIneligible: nullableNumber(
      firstPresent([value.excluded_ineligible, value.excludedIneligible]),
    ),
    excludedDust: nullableNumber(firstPresent([value.excluded_dust, value.excludedDust])),
    excludedEmpty: nullableNumber(firstPresent([value.excluded_empty, value.excludedEmpty])),
  };
}

function parseEvidence(value: SnapshotInput["evidence"]): FabriqSnapshotEvidence | null {
  if (value == null) return null;
  return {
    activeWeeks: nullableNumber(firstPresent([value.active_weeks, value.activeWeeks])),
    requiredWeeks: nullableNumber(firstPresent([value.required_weeks, value.requiredWeeks])),
    factor: nullableNumber(value.factor),
    level: nullableText(value.level),
  };
}

function parseProfitability(
  value: SnapshotInput["profitability"],
): FabriqSnapshotProfitability | null {
  if (value == null) return null;
  return {
    netPnl: nullableNumber(firstPresent([value.net_pnl, value.netPnl])),
    grossProfit: nullableNumber(firstPresent([value.gross_profit, value.grossProfit])),
    grossLoss: nullableNumber(firstPresent([value.gross_loss, value.grossLoss])),
    profitFactor: nullableNumber(firstPresent([value.profit_factor, value.profitFactor])),
  };
}

function parseFeeBreakdown(
  value: SnapshotInput["fee_breakdown"],
): FabriqSnapshotFeeBreakdown | null {
  if (value == null) return null;
  return {
    fees: nullableNumber(value.fees),
    rewards: nullableNumber(value.rewards),
    liquidityPnl: nullableNumber(firstPresent([value.liquidity_pnl, value.liquidityPnl])),
    retainedFeePct: nullableNumber(firstPresent([value.retained_fee_pct, value.retainedFeePct])),
    profitSource: nullableText(firstPresent([value.profit_source, value.profitSource])),
  };
}

function parseActiveSummary(value: SnapshotInput["active_positions"]): FabriqActiveSummary | null {
  if (value == null) return null;
  return {
    positions: nullableNumber(
      firstPresent([value.positions, value.position_count, value.positionCount, value.count]),
    ),
    pools: nullableNumber(firstPresent([value.pools, value.pool_count, value.poolCount])),
    depositedUsd: nullableNumber(
      firstPresent([
        value.deposited_usd,
        value.depositedUsd,
        value.total_deposited_usd,
        value.totalDepositedUsd,
      ]),
    ),
    currentValueUsd: nullableNumber(
      firstPresent([
        value.current_value_usd,
        value.currentValueUsd,
        value.current_position_usd,
        value.currentPositionUsd,
      ]),
    ),
    withdrawnUsd: nullableNumber(
      firstPresent([
        value.withdrawn_usd,
        value.withdrawnUsd,
        value.total_withdrawn_usd,
        value.totalWithdrawnUsd,
      ]),
    ),
    claimedFeesUsd: nullableNumber(firstPresent([value.claimed_fees_usd, value.claimedFeesUsd])),
    pendingFeesUsd: nullableNumber(firstPresent([value.pending_fees_usd, value.pendingFeesUsd])),
  };
}

function snapshotCurrency(raw: SnapshotInput, index: number): LpScoreCurrency {
  const currencyRaw = nullableText(
    firstPresent([raw.currency, raw.scoreCurrency, raw.score_currency]),
  );
  const currency = currencyRaw?.toLowerCase();
  if (currency !== "usd" && currency !== "sol") {
    throw new FabriqSnapshotParseError(
      `snapshot[${index}].currency must be "usd" or "sol" (got ${String(currencyRaw)})`,
    );
  }
  return currency;
}

interface SnapshotPeriodDates {
  readonly fromRaw: string | number | null;
  readonly toRaw: string | number | null;
  readonly label: string | null;
}

function snapshotPeriodDates(raw: SnapshotInput): SnapshotPeriodDates {
  const period = raw.period ?? null;
  return {
    fromRaw: firstPresent([
      raw.from,
      raw.fromDate,
      raw.from_date,
      raw.fromMs,
      period?.from,
      period?.fromMs,
    ]),
    toRaw: firstPresent([raw.to, raw.toDate, raw.to_date, raw.toMs, period?.to, period?.toMs]),
    label: nullableText(firstPresent([raw.periodLabel, raw.period_label, period?.label])),
  };
}

function normalizeSnapshot(raw: SnapshotInput, index: number): FabriqSnapshot {
  const currency = snapshotCurrency(raw, index);
  const dates = snapshotPeriodDates(raw);
  return {
    source:
      nullableText(firstPresent([raw.source, raw.provenance, raw.snapshotSource])) ?? "manual",
    capturedAt: textOrNumber(
      firstPresent([raw.capturedAt, raw.captured_at, raw.fetchedAt, raw.fetched_at]),
    ),
    periodLabel: dates.label,
    fromMs: parseDateMs(dates.fromRaw, false),
    toMs: parseDateMs(dates.toRaw, true),
    currency,
    status: nullableText(raw.status),
    officialModelVersion: nullableText(firstPresent([raw.modelVersion, raw.model_version])),
    officialScore: nullableNumber(firstPresent([raw.score, raw.officialScore, raw.lpScore])),
    dimensions: parseDimensions(raw.dimensions),
    evidence: parseEvidence(raw.evidence),
    coverage: parseCoverage(firstPresent([raw.coverage, raw.cov])),
    profitability: parseProfitability(raw.profitability),
    feeBreakdown: parseFeeBreakdown(firstPresent([raw.fee_breakdown, raw.feeBreakdown])),
    activeSummary: parseActiveSummary(
      firstPresent([
        raw.active_positions,
        raw.activePositions,
        raw.active_summary,
        raw.activeSummary,
        raw.active,
      ]),
    ),
    notes: nullableText(firstPresent([raw.notes, raw.note])),
  };
}

function decodeJsonSnapshots(input: string): ReadonlyArray<FabriqSnapshot> {
  let decoded: Schema.Schema.Type<typeof SnapshotInputUnionSchema>;
  try {
    decoded = Schema.decodeUnknownSync(SnapshotJsonSchema)(input);
  } catch (error) {
    throw new FabriqSnapshotParseError(
      `invalid snapshot JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (Schema.is(Schema.Array(SnapshotSchema))(decoded)) {
    return decoded.map((item, index) => normalizeSnapshot(item, index));
  }
  if (Schema.is(SnapshotsEnvelopeSchema)(decoded)) {
    return decoded.snapshots.map((item, index) => normalizeSnapshot(item, index));
  }
  return [normalizeSnapshot(decoded, 0)];
}

function normalizeCsvHeader(header: string): string {
  return header
    .trim()
    .replace(/^"|"$/g, "")
    .replace(/[^a-zA-Z0-9]/g, "")
    .toLowerCase();
}

function splitCsvLine(line: string): ReadonlyArray<string> {
  return line.split(",").map((cell) => cell.trim().replace(/^"|"$/g, ""));
}

interface CsvRows {
  readonly headers: ReadonlyMap<string, number>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

function parseCsvRows(input: string): CsvRows {
  const lines = input
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  const headerLine = lines[0];
  if (headerLine === undefined) throw new FabriqSnapshotParseError("CSV snapshot is empty");
  const headerCells = splitCsvLine(headerLine);
  const headers = new Map<string, number>();
  headerCells.forEach((header, index) => headers.set(normalizeCsvHeader(header), index));
  const rows = lines.slice(1).map(splitCsvLine);
  if (rows.length === 0) throw new FabriqSnapshotParseError("CSV snapshot has no data rows");
  return { headers, rows };
}

function csvCell(
  row: ReadonlyArray<string>,
  headers: ReadonlyMap<string, number>,
  names: ReadonlyArray<string>,
): string {
  for (const name of names) {
    const index = headers.get(normalizeCsvHeader(name));
    if (index === undefined) continue;
    const value = row[index];
    if (value !== undefined) return value.trim();
  }
  return "";
}

function csvNullableNumber(
  row: ReadonlyArray<string>,
  headers: ReadonlyMap<string, number>,
  names: ReadonlyArray<string>,
): number | null {
  const raw = csvCell(row, headers, names);
  if (raw.length === 0 || raw.toLowerCase() === "null" || raw.toLowerCase() === "n/a") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new FabriqSnapshotParseError(`invalid numeric CSV value "${raw}"`);
  }
  return parsed;
}

function csvNullableString(
  row: ReadonlyArray<string>,
  headers: ReadonlyMap<string, number>,
  names: ReadonlyArray<string>,
): string | null {
  const raw = csvCell(row, headers, names);
  return raw.length > 0 && raw.toLowerCase() !== "null" && raw.toLowerCase() !== "n/a" ? raw : null;
}

function csvDraft(row: ReadonlyArray<string>, headers: ReadonlyMap<string, number>) {
  return {
    source: csvNullableString(row, headers, ["source", "provenance"]) ?? "csv-manual",
    capturedAt: csvNullableString(row, headers, ["capturedAt", "captured_at"]),
    from: csvNullableString(row, headers, ["from", "fromDate"]),
    to: csvNullableString(row, headers, ["to", "toDate"]),
    currency: csvNullableString(row, headers, ["currency"]),
    status: csvNullableString(row, headers, ["status"]),
    score: csvNullableNumber(row, headers, ["score", "officialScore"]),
    modelVersion: csvNullableString(row, headers, ["modelVersion", "model_version"]),
    dimensions: {
      profitEarned: csvNullableNumber(row, headers, [
        "dimensions.profit_earned",
        "profit_earned",
        "profitEarned",
      ]),
      capitalEfficiency: csvNullableNumber(row, headers, [
        "dimensions.capital_efficiency",
        "capital_efficiency",
        "capitalEfficiency",
      ]),
      feeEfficiency: csvNullableNumber(row, headers, [
        "dimensions.fee_efficiency",
        "fee_efficiency",
        "feeEfficiency",
      ]),
      consistency: csvNullableNumber(row, headers, ["dimensions.consistency", "consistency"]),
      lossControl: csvNullableNumber(row, headers, [
        "dimensions.loss_control",
        "loss_control",
        "lossControl",
      ]),
    },
    coverage: {
      positionsScored: csvNullableNumber(row, headers, [
        "coverage.positions_scored",
        "positionsScored",
      ]),
      excludedIncomplete: csvNullableNumber(row, headers, [
        "coverage.excluded_incomplete",
        "excludedIncomplete",
      ]),
      excludedUnverifiableQuality: csvNullableNumber(row, headers, [
        "coverage.excluded_unverifiable_quality",
        "excludedUnverifiableQuality",
      ]),
      excludedIneligible: csvNullableNumber(row, headers, [
        "coverage.excluded_ineligible",
        "excludedIneligible",
      ]),
      excludedDust: csvNullableNumber(row, headers, ["coverage.excluded_dust", "excludedDust"]),
      excludedEmpty: csvNullableNumber(row, headers, ["coverage.excluded_empty", "excludedEmpty"]),
    },
    activeSummary: {
      positions: csvNullableNumber(row, headers, ["active_positions.positions", "activePositions"]),
      pools: csvNullableNumber(row, headers, ["active_positions.pools", "activePools"]),
      depositedUsd: csvNullableNumber(row, headers, [
        "active_positions.deposited_usd",
        "activeDepositedUsd",
      ]),
      currentValueUsd: csvNullableNumber(row, headers, [
        "active_positions.current_value_usd",
        "activeCurrentValueUsd",
      ]),
      withdrawnUsd: csvNullableNumber(row, headers, [
        "active_positions.withdrawn_usd",
        "activeWithdrawnUsd",
      ]),
      claimedFeesUsd: csvNullableNumber(row, headers, [
        "active_positions.claimed_fees_usd",
        "activeClaimedFeesUsd",
      ]),
      pendingFeesUsd: csvNullableNumber(row, headers, [
        "active_positions.pending_fees_usd",
        "activePendingFeesUsd",
      ]),
    },
  };
}

function decodeCsvSnapshots(input: string): ReadonlyArray<FabriqSnapshot> {
  const { headers, rows } = parseCsvRows(input);
  return rows.map((row, index) => {
    let decoded: SnapshotInput;
    try {
      decoded = Schema.decodeUnknownSync(SnapshotSchema)(csvDraft(row, headers));
    } catch (error) {
      throw new FabriqSnapshotParseError(
        `invalid CSV snapshot row ${index + 1}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return normalizeSnapshot(decoded, index);
  });
}

/** Parse one or more manual Fabriq snapshots from JSON or header-row CSV. */
export function parseFabriqSnapshots(
  input: string,
  format?: "json" | "csv",
): ReadonlyArray<FabriqSnapshot> {
  const trimmed = input.trim();
  if (trimmed.length === 0) throw new FabriqSnapshotParseError("snapshot input is empty");
  const useCsv = format === "csv" || (!trimmed.startsWith("{") && !trimmed.startsWith("["));
  return useCsv ? decodeCsvSnapshots(input) : decodeJsonSnapshots(input);
}

function deltaOrNull(prism: number | null | undefined, external: number | null): number | null {
  if (prism == null || !Number.isFinite(prism) || external === null) return null;
  const delta = prism - external;
  return Number.isFinite(delta) ? Math.round(delta * 100) / 100 : null;
}

/** Compare the Prism diagnostic result against one imported Fabriq snapshot. */
function compareLpScoreToSnapshot(
  block: ReportLpScoreBlock,
  snapshot: FabriqSnapshot,
): LpScoreSnapshotComparison {
  const prism = snapshot.currency === "sol" ? block.sol : block.usd;
  const overlaps =
    snapshot.fromMs !== null && snapshot.toMs !== null
      ? snapshot.fromMs <= block.period.toMs && snapshot.toMs >= block.period.fromMs
      : null;
  const notes: string[] = [
    "Prism's diagnostic is official:false with heuristic curves; deltas are calibration signals, not errors against a published formula.",
    "Prism realized PnL includes modeled close costs (entry overhead, swap/settlement slippage, gas); Fabriq excludes network fees — reconcile ledger scope before treating deltas as curve error.",
    "Fabriq policy coverage (Jupiter-verified token + organic score > 30) is not persisted by Prism; compare local coverage with the snapshot's policy counters.",
  ];
  if (snapshot.coverage === null) {
    notes.push("Snapshot has no coverage counters; local coverage is shown alone.");
  }
  if (overlaps === false) {
    notes.push(
      "Snapshot period does not overlap the Prism month-to-date period; treat deltas as out-of-period.",
    );
  }
  if (snapshot.status !== null && snapshot.status !== "ready") {
    notes.push(`Snapshot status is "${snapshot.status}" (not ready).`);
  }
  return {
    source: snapshot.source,
    capturedAt: snapshot.capturedAt,
    currency: snapshot.currency,
    snapshot,
    prism: {
      modelVersion: prism.modelVersion,
      official: false,
      status: prism.status,
      scope: prism.scope,
      score: prism.score,
      dimensions: prism.dimensions,
      metrics: prism.metrics,
      coverage: prism.coverage,
      evidence: prism.evidence,
    },
    scoreDelta: deltaOrNull(prism.score, snapshot.officialScore),
    dimensionDeltas: {
      profitEarned: deltaOrNull(prism.dimensions.profitEarned, snapshot.dimensions.profitEarned),
      capitalEfficiency: deltaOrNull(
        prism.dimensions.capitalEfficiency,
        snapshot.dimensions.capitalEfficiency,
      ),
      feeEfficiency: deltaOrNull(prism.dimensions.feeEfficiency, snapshot.dimensions.feeEfficiency),
      consistency: deltaOrNull(prism.dimensions.consistency, snapshot.dimensions.consistency),
      lossControl: deltaOrNull(prism.dimensions.lossControl, snapshot.dimensions.lossControl),
    },
    periodComparison: {
      prismFromMs: block.period.fromMs,
      prismToMs: block.period.toMs,
      snapshotFromMs: snapshot.fromMs,
      snapshotToMs: snapshot.toMs,
      overlaps,
    },
    coverageComparison: {
      local: prism.coverage,
      snapshot: snapshot.coverage,
      policyNote: block.policyCoverage.note,
    },
    activeScopeComparison: {
      local: block.activeScope,
      snapshot: snapshot.activeSummary,
    },
    notes,
  };
}

/** Attach imported snapshot comparisons to a report LP-score block (additive). */
export function attachLpScoreSnapshots(
  block: ReportLpScoreBlock,
  snapshots: ReadonlyArray<FabriqSnapshot>,
): ReportLpScoreBlock {
  if (snapshots.length === 0) return block;
  return {
    ...block,
    snapshotComparisons: snapshots.map((snapshot) => compareLpScoreToSnapshot(block, snapshot)),
  };
}

function formatScore(value: number | null): string {
  return value === null ? "n/a" : value.toFixed(1);
}

function formatDelta(value: number | null): string {
  return value === null ? "n/a" : `${value >= 0 ? "+" : ""}${value.toFixed(1)}`;
}

function formatDimensionComparison(comparison: LpScoreSnapshotComparison): string {
  const external = comparison.snapshot.dimensions;
  const prism = comparison.prism.dimensions;
  const delta = comparison.dimensionDeltas;
  return (
    `      dimensions (Fabriq/Prism/Δ): ` +
    `profit ${formatScore(external.profitEarned)}/${formatScore(prism.profitEarned)}/${formatDelta(delta.profitEarned)} · ` +
    `capital ${formatScore(external.capitalEfficiency)}/${formatScore(prism.capitalEfficiency)}/${formatDelta(delta.capitalEfficiency)} · ` +
    `fee ${formatScore(external.feeEfficiency)}/${formatScore(prism.feeEfficiency)}/${formatDelta(delta.feeEfficiency)} · ` +
    `consistency ${formatScore(external.consistency)}/${formatScore(prism.consistency)}/${formatDelta(delta.consistency)} · ` +
    `loss ${formatScore(external.lossControl)}/${formatScore(prism.lossControl)}/${formatDelta(delta.lossControl)}`
  );
}

function formatCoverageComparison(comparison: LpScoreSnapshotComparison): string {
  const local = comparison.coverageComparison.local;
  const snapshot = comparison.coverageComparison.snapshot;
  return (
    `      coverage: Prism scored ${local.scored}/${local.closedInPeriod} closed` +
    `; Fabriq scored ${snapshot?.positionsScored ?? "n/a"}` +
    `, policy-excluded ${snapshot?.excludedIneligible ?? "n/a"}/${snapshot?.excludedUnverifiableQuality ?? "n/a"}`
  );
}

function formatActiveComparison(comparison: LpScoreSnapshotComparison): string {
  const local = comparison.activeScopeComparison.local;
  const snapshot = comparison.activeScopeComparison.snapshot;
  return (
    `      active positions: Prism ${local.positions} (deposited ${local.depositedUsd ?? "n/a"}, now ${local.currentValueUsd ?? "n/a"})` +
    `; Fabriq ${snapshot?.positions ?? "n/a"} (deposited ${snapshot?.depositedUsd ?? "n/a"}, now ${snapshot?.currentValueUsd ?? "n/a"})`
  );
}

function formatOneComparison(comparison: LpScoreSnapshotComparison): string[] {
  const header =
    `    ${comparison.currency.toUpperCase()} ${comparison.snapshot.source}` +
    (comparison.capturedAt !== null ? ` captured ${comparison.capturedAt}` : "") +
    ` — score Fabriq ${formatScore(comparison.snapshot.officialScore)} vs Prism ${formatScore(comparison.prism.score)} (Δ ${formatDelta(comparison.scoreDelta)})`;
  return [
    header,
    formatDimensionComparison(comparison),
    formatCoverageComparison(comparison),
    formatActiveComparison(comparison),
  ];
}

/** Format comparison lines for the human `prism report` output. */
export function formatLpScoreSnapshotComparisons(
  comparisons: ReadonlyArray<LpScoreSnapshotComparison>,
): string[] {
  const lines: string[] = ["  External Fabriq snapshot comparison (manual fixture; no network)"];
  for (const comparison of comparisons) lines.push(...formatOneComparison(comparison));
  return lines;
}
