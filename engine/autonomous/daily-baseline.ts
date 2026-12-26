import * as Effect from "effect/Effect";
import type { DbApi } from "../services.js";

export interface DailyEquityBaselineScope {
  readonly walletAddress: string;
  readonly agentInstanceId: string;
}

export interface DailyEquityBaseline {
  readonly day: string;
  readonly equityUsd: number;
  /**
   * SOL-denominated twin of `equityUsd` (measured equity / live SOL price at
   * seed). Null/absent = unknown that day (no live SOL price or no SOL
   * realized sum at seed time) — never converted at the config fallback
   * price. Legacy persisted baselines load as null.
   */
  readonly equitySol?: number | null;
  /** Live SOL price (USD/SOL) at seed time; null/absent = unknown. */
  readonly solPriceUsd?: number | null;
}

/** Per-position USD contributions included in the baseline at seed time. */
export interface DailyBaselineSeedContributions {
  readonly day: string;
  readonly contributions: Readonly<Record<string, number>>;
}

/** Owner contract for the metadata keys of a scope's daily equity baseline. */
interface DailyBaselineKeys {
  readonly day: string;
  readonly equity: string;
  readonly equitySol: string;
  readonly solPriceUsd: string;
  readonly seedContributions: string;
}

function dailyBaselineKeys(scope: DailyEquityBaselineScope): DailyBaselineKeys {
  const prefix = `dailyBaseline:${encodeURIComponent(scope.walletAddress)}:${encodeURIComponent(scope.agentInstanceId)}`;
  return {
    day: `${prefix}:day`,
    equity: `${prefix}:equityUsd`,
    equitySol: `${prefix}:equitySol`,
    solPriceUsd: `${prefix}:solPriceUsd`,
    seedContributions: `${prefix}:seedContributions`,
  };
}

/** Parse a persisted SOL baseline figure; empty/invalid/non-positive = unknown. */
function parseBaselineSolFigure(raw: string | null, requirePositive: boolean): number | null {
  if (raw === null || raw === "") return null;
  const value = Number(raw);
  if (!Number.isFinite(value)) return null;
  return requirePositive ? (value > 0 ? value : null) : value >= 0 ? value : null;
}

export function loadDailyEquityBaseline(
  db: Pick<DbApi, "getMetadata">,
  scope: DailyEquityBaselineScope,
): Effect.Effect<DailyEquityBaseline, never> {
  return Effect.gen(function* () {
    const keys = dailyBaselineKeys(scope);
    const day = yield* db.getMetadata(keys.day).pipe(Effect.catch(() => Effect.succeed(null)));
    const equity = yield* db
      .getMetadata(keys.equity)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const equityUsd = equity === null ? 0 : Number(equity);
    const equitySolRaw = yield* db
      .getMetadata(keys.equitySol)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    const solPriceRaw = yield* db
      .getMetadata(keys.solPriceUsd)
      .pipe(Effect.catch(() => Effect.succeed(null)));
    return {
      day: day ?? "",
      equityUsd: Number.isFinite(equityUsd) && equityUsd >= 0 ? equityUsd : 0,
      equitySol: parseBaselineSolFigure(equitySolRaw, false),
      solPriceUsd: parseBaselineSolFigure(solPriceRaw, true),
    };
  });
}

interface PersistedSeedContributionEntry {
  readonly positionId: string;
  readonly usd: number;
}

interface RawSeedContributionEntry {
  readonly positionId?: unknown;
  readonly usd?: unknown;
}

interface RawSeedContributionsRecord {
  readonly day?: unknown;
  readonly entries?: unknown;
}

function parseSeedContributionEntry(
  item: RawSeedContributionEntry,
): PersistedSeedContributionEntry | null {
  const rawPositionId = item.positionId;
  const rawUsd = item.usd;
  if (Object.prototype.toString.call(rawPositionId) !== "[object String]") return null;
  if (Object.prototype.toString.call(rawUsd) !== "[object Number]") return null;
  // SAFETY: the [object String]/[object Number] guards above establish the primitive types.
  const positionId = rawPositionId as string;
  // SAFETY: the [object Number] guard above establishes a finite number after the checks below.
  const usd = rawUsd as number;
  if (!Number.isFinite(usd) || usd < 0) return null;
  return { positionId, usd };
}

function parseSeedContributions(raw: string | null): DailyBaselineSeedContributions | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Object.prototype.toString.call(parsed) !== "[object Object]") return null;
    // SAFETY: the [object Object] guard above establishes a plain object shape.
    const record = parsed as RawSeedContributionsRecord;
    if (Object.prototype.toString.call(record.day) !== "[object String]") return null;
    if (!Array.isArray(record.entries)) return null;
    // SAFETY: the [object String] guard above establishes a string day.
    const day = record.day as string;
    const contributions: Record<string, number> = {};
    for (const entry of record.entries) {
      if (Object.prototype.toString.call(entry) !== "[object Object]") continue;
      // SAFETY: the [object Object] guard above establishes a plain object shape.
      const parsedEntry = parseSeedContributionEntry(entry as RawSeedContributionEntry);
      if (parsedEntry !== null) contributions[parsedEntry.positionId] = parsedEntry.usd;
    }
    return { day, contributions };
  } catch {
    return null;
  }
}

export function loadDailyBaselineSeedContributions(
  db: Pick<DbApi, "getMetadata">,
  scope: DailyEquityBaselineScope,
): Effect.Effect<DailyBaselineSeedContributions | null, never> {
  const keys = dailyBaselineKeys(scope);
  return db.getMetadata(keys.seedContributions).pipe(
    Effect.map((raw) => parseSeedContributions(raw)),
    Effect.catch(() => Effect.succeed(null)),
  );
}

function serializeSeedContributions(seed: DailyBaselineSeedContributions): string {
  const entries: PersistedSeedContributionEntry[] = Object.entries(seed.contributions).map(
    ([positionId, usd]) => ({ positionId, usd }),
  );
  return JSON.stringify({ day: seed.day, entries });
}

export function persistDailyEquityBaseline(
  db: Pick<DbApi, "setMetadataBatch">,
  scope: DailyEquityBaselineScope,
  baseline: DailyEquityBaseline,
  seedContributions?: DailyBaselineSeedContributions,
): Effect.Effect<boolean, never> {
  const keys = dailyBaselineKeys(scope);
  const entries: Array<{ readonly key: string; readonly value: string }> = [
    { key: keys.day, value: baseline.day },
    { key: keys.equity, value: String(baseline.equityUsd) },
    // SOL twin is ALWAYS written (empty sentinel when unknown) so a previous
    // day's SOL baseline can never resurrect against a new day's USD
    // baseline after a rollover seed that could not price SOL.
    {
      key: keys.equitySol,
      value:
        baseline.equitySol != null && Number.isFinite(baseline.equitySol) && baseline.equitySol >= 0
          ? String(baseline.equitySol)
          : "",
    },
    {
      key: keys.solPriceUsd,
      value:
        baseline.solPriceUsd != null &&
        Number.isFinite(baseline.solPriceUsd) &&
        baseline.solPriceUsd > 0
          ? String(baseline.solPriceUsd)
          : "",
    },
  ];
  if (seedContributions !== undefined) {
    entries.push({
      key: keys.seedContributions,
      value: serializeSeedContributions(seedContributions),
    });
  }
  return db.setMetadataBatch(entries).pipe(
    Effect.as(true),
    Effect.catch(() => Effect.succeed(false)),
  );
}

export interface EmptyReapBaselineCorrection {
  readonly equityUsd: number;
  readonly adjusted: boolean;
}

/**
 * Baseline seed instant: the start of the baseline's UTC day, derived exactly
 * as the drawdown evaluator derives its day key (midnight UTC of that day).
 * Only a position whose timestamp predates this instant could have been in
 * the seeded equity.
 */
function baselineSeedInstantMs(baselineDay: string): number {
  return Date.parse(`${baselineDay}T00:00:00.000Z`);
}

function wasPresentAtBaselineSeed(positionTimestampMs: number, baselineDay: string): boolean {
  const seedMs = baselineSeedInstantMs(baselineDay);
  return (
    Number.isFinite(positionTimestampMs) && Number.isFinite(seedMs) && positionTimestampMs < seedMs
  );
}

/**
 * Excludes a reaped phantom mark from the daily drawdown baseline. A
 * zero-liquidity position's heuristic mark was seeded into the baseline at
 * rollover but never existed as wallet equity, so removing it at reap must
 * not register as drawdown. Applies ONLY to empty-reap closes on the
 * baseline's own UTC day for a position that predates the baseline seed
 * instant (start of that UTC day) — positions entered or adopted after the
 * seed were never in the seeded equity, so their marks must not be
 * subtracted (their funded closes still flow through realized PnL).
 * Funded closes keep the baseline untouched so genuine losses still count.
 * The entry-side zero-fill reap books no position row, so it never enters a
 * baseline and needs no correction.
 */
export function applyEmptyReapBaselineCorrection(input: {
  readonly baselineDay: string;
  readonly baselineEquityUsd: number;
  readonly reapDay: string;
  readonly reapMarkUsd: number;
  readonly isEmptyReap: boolean;
  readonly positionTimestampMs: number;
  /**
   * Seed-time contribution from persisted seed contributions. When present,
   * subtract this saved contribution instead of the latest reap mark (the
   * fallback mark may have changed during the day). The timestamp guard only
   * governs the legacy no-contribution fallback.
   */
  readonly seededContributionUsd?: number | undefined;
}): EmptyReapBaselineCorrection {
  const unchanged: EmptyReapBaselineCorrection = {
    equityUsd: input.baselineEquityUsd,
    adjusted: false,
  };
  if (!input.isEmptyReap || input.baselineDay !== input.reapDay) return unchanged;
  const hasSeededContribution = input.seededContributionUsd !== undefined;
  if (
    !hasSeededContribution &&
    !wasPresentAtBaselineSeed(input.positionTimestampMs, input.baselineDay)
  ) {
    return unchanged;
  }
  const mark = hasSeededContribution ? input.seededContributionUsd : input.reapMarkUsd;
  if (mark === undefined || !Number.isFinite(mark) || mark <= 0) return unchanged;
  const baseline = Number.isFinite(input.baselineEquityUsd)
    ? Math.max(input.baselineEquityUsd, 0)
    : 0;
  return { equityUsd: Math.max(baseline - mark, 0), adjusted: true };
}
