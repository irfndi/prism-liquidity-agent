import {
  configEpochBucketBatch,
  epochCandidatePrecedesBatch,
  epochLookbackStartBatch,
  epochWindowContainsBatch,
} from "./blood-epoch-kernels.js";
import { summarizeClosedTradeOutcomes } from "./closed-trade-stats.js";
import { failOpenPromise } from "./promise-seam.js";
/**
 * Current-epoch regression surfacing for both epoch journals.
 *
 * Deploy epochs (`engine/deploy-epochs.ts`) compare by CLOSE time; config
 * epochs (`engine/config-history.ts`) compare by ENTRY time against applied
 * snapshots. Both feed the ONE shared threshold gate
 * (`evaluateEpochRegression`) so a per-profile config edit and a redeploy are
 * held to the same numbers. Diagnostic only: nothing here makes a trading
 * decision, and every read/write fails open. Markers live in the profile's own
 * SQLite metadata table, so each profile tracks only its own epochs.
 */
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DbApi } from "./contracts/db.js";
import type { AlertApi } from "./contracts/market-and-external.js";
import type { MemoryApi } from "./contracts/strategy-and-risk.js";
import {
  readConfigHistory,
  type ConfigHistoryChange,
  type ConfigHistoryEvent,
} from "./config-history.js";
import {
  DEPLOY_EPOCH_THRESHOLDS,
  deployEpochTradeRows,
  evaluateEpochRegression,
  NO_EPOCH_REGRESSION,
  readDeployEpochs,
  summarizeDeployEpochs,
  type CurrentEpochRegression,
  type DeployEpochClosedRow,
  type DeployEpochRegression,
  type DeployEpochRegressionReason,
  type DeployEpochThresholds,
  type DeployEpochTradeRow,
  type EpochKind,
} from "./deploy-epochs.js";

const EPOCH_REGRESSION_ALERT_PREFIX = "epoch_regression_alert:";
const EPOCH_REGRESSION_ALERT_MAX_KEYS = 200;

/** Cycles between in-process regression checks (cheap, but not every cycle). */
export const EPOCH_REGRESSION_CHECK_CYCLES = 10;

type ClosedPositionsReader = {
  readonly getClosedPositions: () => Effect.Effect<ReadonlyArray<DeployEpochClosedRow>, Error>;
  readonly getClosedPositionsSince?:
    | ((sinceMs: number) => Effect.Effect<ReadonlyArray<DeployEpochClosedRow>, Error>)
    | undefined;
};

export type EpochRegressionStatusDb = Pick<DbApi, "getMetadataByPrefix"> & ClosedPositionsReader;

type EpochRegressionWatchDb = EpochRegressionStatusDb &
  Pick<DbApi, "getMetadata" | "setMetadata" | "deleteMetadata">;

type PositionEventsReader = {
  readonly getPositionEventsByPosition: (
    positionId: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly event: string; readonly metadata: string | null }>,
    Error
  >;
};

export type EpochRegressionDetailDb = EpochRegressionStatusDb & PositionEventsReader;

/** Bounded evidence table size for the report payload. */
export const EPOCH_REGRESSION_EVIDENCE_LIMIT = 25;

interface EpochRegressionSample {
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly winRatePct: number | null;
  readonly netRealizedPnlUsd: number | null;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
}

interface EpochRegressionEpochInfo {
  readonly kind: EpochKind;
  readonly id: string;
  readonly index: number;
  readonly startedAtMs: number;
  readonly prismVersion: string | null;
  readonly gitSha: string | null;
  readonly bundleSha: string | null;
  readonly configVersion: number | null;
  readonly source: string | null;
  readonly label: string | null;
  readonly changes: ReadonlyArray<ConfigHistoryChange>;
}

interface EpochRegressionEvidenceRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly closedAtMs: number;
  readonly realizedPnlUsd: number | null;
  readonly closeReason: string | null;
}

export interface EpochRegressionDetail {
  readonly status: CurrentEpochRegression;
  readonly epoch: EpochRegressionEpochInfo | null;
  readonly metric: DeployEpochRegressionReason | null;
  readonly delta: number | null;
  readonly thresholds: DeployEpochThresholds;
  readonly current: EpochRegressionSample | null;
  readonly previous: EpochRegressionSample | null;
  readonly evidence: ReadonlyArray<EpochRegressionEvidenceRow>;
  readonly totalEvidenceRows: number;
}

interface EpochCandidate {
  readonly kind: EpochKind;
  readonly epochId: string;
  readonly epochIndex: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly attribution: "close" | "entry";
  readonly epochInfo: EpochRegressionEpochInfo;
  readonly regression: DeployEpochRegression;
  readonly metric: DeployEpochRegressionReason | null;
  readonly delta: number | null;
  readonly current: EpochRegressionSample;
  readonly previous: EpochRegressionSample | null;
}

function sampleOfRows(rows: ReadonlyArray<DeployEpochTradeRow>): EpochRegressionSample {
  let claimedFeesUsd = 0;
  let claimedRewardsUsd = 0;
  for (const row of rows) {
    if (row.realizedPnlUsd === null || !Number.isFinite(row.realizedPnlUsd)) continue;
    claimedFeesUsd += row.claimedFeesUsd;
    claimedRewardsUsd += row.claimedRewardsUsd;
  }
  const outcomes = summarizeClosedTradeOutcomes(rows);
  return {
    closedTrades: rows.length,
    pricedTrades: outcomes.pricedTrades,
    unpricedTrades: outcomes.unpricedTrades,
    wins: outcomes.wins,
    losses: outcomes.losses,
    neutrals: outcomes.neutrals,
    winRatePct: outcomes.winRatePct,
    netRealizedPnlUsd: outcomes.netRealizedPnlUsd,
    claimedFeesUsd,
    claimedRewardsUsd,
  };
}

function metricDelta(
  metric: DeployEpochRegressionReason | null,
  current: EpochRegressionSample,
  previous: EpochRegressionSample | null,
): number | null {
  if (metric === null || previous === null) return null;
  if (metric === "winrate-drop") {
    return current.winRatePct === null || previous.winRatePct === null
      ? null
      : current.winRatePct - previous.winRatePct;
  }
  return current.netRealizedPnlUsd === null || previous.netRealizedPnlUsd === null
    ? null
    : current.netRealizedPnlUsd - previous.netRealizedPnlUsd;
}

function rowsInWindow(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  startedAtMs: number,
  endedAtMs: number | null,
): Promise<ReadonlyArray<DeployEpochTradeRow>> {
  return epochWindowContainsBatch(
    rows.map((row) => ({ closedAtMs: row.closedAtMs, startedAtMs, endedAtMs })),
  ).then((flags) => rows.filter((_, index) => flags[index] === true));
}

// oxlint-disable-next-line complexity -- deploy sample extraction + candidate assembly in one pure helper.
async function deployCandidate(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  markers: Parameters<typeof summarizeDeployEpochs>[1],
): Promise<EpochCandidate | null> {
  if (markers.length === 0) return null;
  const block = await summarizeDeployEpochs(rows, markers);
  const epoch = [...block.epochs].reverse().find((entry) => entry.epochIndex > 0);
  if (epoch === undefined) return null;
  const epochPosition = block.epochs.indexOf(epoch);
  const previous = epochPosition > 0 ? block.epochs[epochPosition - 1] : undefined;
  const current = sampleOfRows(await rowsInWindow(rows, epoch.startedAtMs, epoch.endedAtMs));
  const previousSample =
    previous === undefined
      ? null
      : sampleOfRows(await rowsInWindow(rows, previous.startedAtMs, previous.endedAtMs));
  const metric = epoch.regression.reasons[0] ?? null;
  const delta =
    metric === "winrate-drop"
      ? (epoch.delta?.winRatePp ?? null)
      : metric === "net-pnl-drop"
        ? (epoch.delta?.netRealizedPnlUsd ?? null)
        : null;
  return {
    kind: "deploy",
    epochId: epoch.epochId,
    epochIndex: epoch.epochIndex,
    startedAtMs: epoch.startedAtMs,
    endedAtMs: epoch.endedAtMs,
    attribution: "close",
    epochInfo: {
      kind: "deploy",
      id: epoch.epochId,
      index: epoch.epochIndex,
      startedAtMs: epoch.startedAtMs,
      prismVersion: epoch.prismVersion,
      gitSha: epoch.gitSha,
      bundleSha: epoch.bundleSha,
      configVersion: null,
      source: null,
      label: null,
      changes: [],
    },
    regression: epoch.regression,
    metric,
    delta,
    current,
    previous: previousSample,
  };
}

interface AppliedConfigEvent extends ConfigHistoryEvent {
  readonly appliedAt: number;
}

function appliedConfigEvents(
  history: ReadonlyArray<ConfigHistoryEvent>,
): ReadonlyArray<AppliedConfigEvent> {
  return history
    .filter((event): event is AppliedConfigEvent => event.appliedAt !== null)
    .sort((left, right) =>
      left.appliedAt === right.appliedAt
        ? left.timestamp - right.timestamp
        : left.appliedAt - right.appliedAt,
    );
}

// oxlint-disable-next-line complexity -- bucket assignment + candidate assembly in one pure helper.
async function configCandidate(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  history: ReadonlyArray<ConfigHistoryEvent>,
): Promise<EpochCandidate | null> {
  const applied = appliedConfigEvents(history);
  if (applied.length === 0) return null;
  const buckets: DeployEpochTradeRow[][] = applied.map(() => []);
  const appliedAts = applied.map((event) => event.appliedAt);
  const matches = await configEpochBucketBatch(
    rows.map((row) => ({ appliedAts, openedAtMs: row.openedAtMs })),
  );
  matches.forEach((matched, index) => {
    const row = rows[index];
    if (row !== undefined && matched >= 0 && buckets[matched] !== undefined) {
      buckets[matched]!.push(row);
    }
  });
  const last = applied.length - 1;
  const current = sampleOfRows(buckets[last] ?? []);
  const previous = last > 0 ? sampleOfRows(buckets[last - 1] ?? []) : null;
  const regression = await evaluateEpochRegression(current, previous ?? undefined);
  const metric = regression.reasons[0] ?? null;
  const event = applied[last]!;
  return {
    kind: "config",
    epochId: event.id,
    epochIndex: applied.length,
    startedAtMs: event.appliedAt,
    endedAtMs: null,
    attribution: "entry",
    epochInfo: {
      kind: "config",
      id: event.id,
      index: applied.length,
      startedAtMs: event.appliedAt,
      prismVersion: event.prismVersion,
      gitSha: null,
      bundleSha: null,
      configVersion: event.configVersion,
      source: event.source,
      label: event.label,
      changes: event.changes,
    },
    regression,
    metric,
    delta: metricDelta(metric, current, previous),
    current,
    previous,
  };
}

async function selectCandidate(
  candidates: ReadonlyArray<EpochCandidate>,
): Promise<EpochCandidate | null> {
  if (candidates.length === 0) return null;
  const first = candidates[0];
  if (candidates.length === 1) return first ?? null;
  const pairs: Array<{
    readonly flaggedA: boolean;
    readonly startedAMs: number;
    readonly flaggedB: boolean;
    readonly startedBMs: number;
  }> = [];
  const pairIndex = new Map<string, number>();
  candidates.forEach((left, leftIndex) => {
    candidates.forEach((right, rightIndex) => {
      if (leftIndex === rightIndex) return;
      pairIndex.set(`${leftIndex}:${rightIndex}`, pairs.length);
      pairs.push({
        flaggedA: left.regression.flagged,
        startedAMs: left.startedAtMs,
        flaggedB: right.regression.flagged,
        startedBMs: right.startedAtMs,
      });
    });
  });
  const precedes = await epochCandidatePrecedesBatch(pairs);
  const ordered = candidates
    .map((candidate, index) => ({ candidate, index }))
    .sort((left, right) => {
      const leftFirst = precedes[pairIndex.get(`${left.index}:${right.index}`) ?? -1] === true;
      if (leftFirst) return -1;
      const rightFirst = precedes[pairIndex.get(`${right.index}:${left.index}`) ?? -1] === true;
      if (rightFirst) return 1;
      return 0;
    });
  return ordered[0]?.candidate ?? null;
}

function statusOfCandidate(candidate: EpochCandidate | null): CurrentEpochRegression {
  if (candidate === null) return NO_EPOCH_REGRESSION;
  if (!candidate.regression.flagged) {
    return {
      tripped: false,
      epoch: candidate.epochId,
      epochType: candidate.kind,
      epochIndex: candidate.epochIndex,
      metric: null,
      delta: null,
      reasons: [],
    };
  }
  return {
    tripped: true,
    epoch: candidate.epochId,
    epochType: candidate.kind,
    epochIndex: candidate.epochIndex,
    metric: candidate.metric ?? candidate.regression.reasons[0] ?? null,
    delta: candidate.delta,
    reasons: candidate.regression.reasons,
  };
}

interface EpochRegressionLoad {
  readonly candidates: ReadonlyArray<EpochCandidate>;
  readonly positions: ReadonlyArray<DeployEpochClosedRow>;
  readonly status: CurrentEpochRegression;
}

function readClosedSince(
  db: ClosedPositionsReader,
  sinceMs: number,
): Effect.Effect<ReadonlyArray<DeployEpochClosedRow>, never> {
  if (db.getClosedPositionsSince !== undefined) {
    return db
      .getClosedPositionsSince(sinceMs)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<DeployEpochClosedRow>>([])));
  }
  return db.getClosedPositions().pipe(
    Effect.map((positions) =>
      positions.filter((position) => position.closedAt !== null && position.closedAt >= sinceMs),
    ),
    Effect.catch(() => Effect.succeed<ReadonlyArray<DeployEpochClosedRow>>([])),
  );
}

function loadState(db: EpochRegressionStatusDb): Effect.Effect<EpochRegressionLoad, never> {
  return Effect.gen(function* () {
    const markers = yield* readDeployEpochs(db);
    const history = yield* readConfigHistory(db);
    const [sinceMs = null] = yield* failOpenPromise(
      "epoch-regression:lookback-start",
      () =>
        epochLookbackStartBatch([
          {
            markerStartsMs: markers.map((marker) => marker.startedAtMs),
            appliedStartsMs: appliedConfigEvents(history).map((event) => event.appliedAt),
          },
        ]),
      () => [null],
    );
    const positions = sinceMs === null ? [] : yield* readClosedSince(db, sinceMs);
    const rows = deployEpochTradeRows(positions);
    const candidates: EpochCandidate[] = [];
    const deploy = yield* failOpenPromise(
      "epoch-regression:deploy-candidate",
      () => deployCandidate(rows, markers),
      () => null,
    );
    if (deploy !== null) candidates.push(deploy);
    const config = yield* failOpenPromise(
      "epoch-regression:config-candidate",
      () => configCandidate(rows, history),
      () => null,
    );
    if (config !== null) candidates.push(config);
    const selected = yield* failOpenPromise(
      "epoch-regression:select-candidate",
      () => selectCandidate(candidates),
      () => candidates[0] ?? null,
    );
    return {
      candidates,
      positions,
      status: statusOfCandidate(selected),
    };
  });
}

/** Read-only status view for `prism status` / MCP / HTTP (zero writes). */
export function readCurrentEpochRegressionStatus(
  db: EpochRegressionStatusDb,
): Effect.Effect<CurrentEpochRegression, never> {
  return loadState(db).pipe(Effect.map((loaded) => loaded.status));
}

function fixed(value: number | null, digits = 2): string {
  return value === null ? "n/a" : value.toFixed(digits);
}

function regressionSummary(candidate: EpochCandidate): string {
  const current = candidate.current;
  const previous = candidate.previous;
  const metric = candidate.metric ?? candidate.regression.reasons[0] ?? "winrate-drop";
  if (metric === "winrate-drop") {
    return `win rate fell ${Math.abs(candidate.delta ?? 0).toFixed(1)}pp to ${fixed(current.winRatePct, 1)}% (previous ${fixed(previous?.winRatePct ?? null, 1)}%)`;
  }
  return `net PnL fell $${Math.abs(candidate.delta ?? 0).toFixed(2)} to $${fixed(current.netRealizedPnlUsd)} (previous $${fixed(previous?.netRealizedPnlUsd ?? null)})`;
}

function warningContent(candidate: EpochCandidate): string {
  const thresholds = DEPLOY_EPOCH_THRESHOLDS;
  return [
    `[epoch-regression] ${candidate.kind} epoch ${candidate.epochId}: ${candidate.regression.reasons.join(", ")} — ${regressionSummary(candidate)}`,
    `priced closes ${candidate.current.pricedTrades} vs ${candidate.previous?.pricedTrades ?? 0}`,
    `thresholds: minPricedTrades=${thresholds.minPricedTrades}, winRateDropPp=${thresholds.winRateDropPp}, pnlDropRelative=${thresholds.pnlDropRelative}, pnlDropMinUsd=${thresholds.pnlDropMinUsd}`,
  ].join("; ");
}

function alertMessage(candidate: EpochCandidate): string {
  const label = candidate.kind === "deploy" ? "Deploy" : "Config";
  return `${label} epoch ${candidate.epochId} regression: ${regressionSummary(candidate)}`;
}

export interface EpochRegressionWatchDeps {
  readonly db: EpochRegressionWatchDb;
  readonly memory?: Pick<MemoryApi, "upsert"> | undefined;
  readonly alert?: Pick<AlertApi, "sendAlert"> | undefined;
}

export interface EpochRegressionWatchResult {
  readonly status: CurrentEpochRegression;
  /** Epoch kinds whose warning/alert was raised on this evaluation. */
  readonly raised: ReadonlyArray<EpochKind>;
}

/**
 * Raise ONE warning (warning memory + Telegram alert when configured) per
 * tripped epoch, keyed by epoch kind + id so re-evaluation never duplicates.
 * Diagnostic only: never reads or writes trading state.
 */
export function watchCurrentEpochRegression(
  deps: EpochRegressionWatchDeps,
): Effect.Effect<EpochRegressionWatchResult, never> {
  return Effect.gen(function* () {
    const loaded = yield* loadState(deps.db);
    const raised: EpochKind[] = [];
    for (const candidate of loaded.candidates) {
      if (!candidate.regression.flagged) continue;
      const key = `${EPOCH_REGRESSION_ALERT_PREFIX}${candidate.kind}:${candidate.epochId}`;
      const already = yield* deps.db
        .getMetadata(key)
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (already !== null) continue;
      yield* deps.db
        .setMetadata(
          key,
          JSON.stringify({
            epochType: candidate.kind,
            epoch: candidate.epochId,
            epochIndex: candidate.epochIndex,
            metric: candidate.metric,
            delta: candidate.delta,
            reasons: candidate.regression.reasons,
            createdAtMs: Date.now(),
          }),
        )
        .pipe(Effect.catch(() => Effect.void));
      if (deps.memory !== undefined) {
        yield* deps.memory
          .upsert({ category: "warning", content: warningContent(candidate) })
          .pipe(Effect.catch(() => Effect.void));
      }
      if (deps.alert !== undefined) {
        yield* deps.alert
          .sendAlert({
            type: "epoch_regression",
            severity: "warning",
            message: alertMessage(candidate),
            data: {
              epochType: candidate.kind,
              epoch: candidate.epochId,
              epochIndex: candidate.epochIndex,
              metric: candidate.metric,
              delta: candidate.delta,
              reasons: candidate.regression.reasons,
              current: {
                pricedTrades: candidate.current.pricedTrades,
                winRatePct: candidate.current.winRatePct,
                netRealizedPnlUsd: candidate.current.netRealizedPnlUsd,
              },
              previous:
                candidate.previous === null
                  ? null
                  : {
                      pricedTrades: candidate.previous.pricedTrades,
                      winRatePct: candidate.previous.winRatePct,
                      netRealizedPnlUsd: candidate.previous.netRealizedPnlUsd,
                    },
            },
          })
          .pipe(Effect.catch(() => Effect.void));
      }
      raised.push(candidate.kind);
    }
    yield* pruneAlertMetadata(deps.db);
    return { status: loaded.status, raised };
  });
}

const AlertRecordJsonSchema = Schema.fromJsonString(
  Schema.Struct({ createdAtMs: Schema.optional(Schema.Number) }),
);

function alertRecordCreatedAt(raw: string): number {
  try {
    const parsed = Schema.decodeUnknownSync(AlertRecordJsonSchema)(raw);
    return parsed.createdAtMs ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Scoped, idempotent prune: keeps at most EPOCH_REGRESSION_ALERT_MAX_KEYS
 * warning-dedupe rows by age. Deletes ONLY keys under the alert prefix.
 */
function pruneAlertMetadata(
  db: Pick<DbApi, "getMetadataByPrefix" | "deleteMetadata">,
): Effect.Effect<void, never> {
  return Effect.gen(function* () {
    const rows = yield* db
      .getMetadataByPrefix(EPOCH_REGRESSION_ALERT_PREFIX)
      .pipe(Effect.catch(() => Effect.succeed(new Map<string, string>())));
    if (rows.size <= EPOCH_REGRESSION_ALERT_MAX_KEYS) return;
    const entries = [...rows.entries()]
      .map(([key, raw]) => ({ key, createdAtMs: alertRecordCreatedAt(raw) }))
      .sort((left, right) =>
        left.createdAtMs === right.createdAtMs
          ? left.key.localeCompare(right.key)
          : left.createdAtMs - right.createdAtMs,
      );
    const excess = entries.slice(0, entries.length - EPOCH_REGRESSION_ALERT_MAX_KEYS);
    yield* Effect.forEach(
      excess,
      (entry) => db.deleteMetadata(entry.key).pipe(Effect.catch(() => Effect.void)),
      { discard: true },
    );
  });
}

const ExitReasonMetadataJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    exitReason: Schema.optional(Schema.String),
    reasoning: Schema.optional(Schema.String),
    reason: Schema.optional(Schema.String),
  }),
);

function parseCloseReason(metadata: string | null): string | null {
  if (metadata === null) return null;
  try {
    const parsed = Schema.decodeUnknownSync(ExitReasonMetadataJsonSchema)(metadata);
    const reason = parsed.exitReason ?? parsed.reasoning ?? parsed.reason ?? "";
    return reason.trim().length > 0 ? reason.trim().slice(0, 200) : null;
  } catch {
    return null;
  }
}

function evidenceForCandidate(
  db: PositionEventsReader & ClosedPositionsReader,
  candidate: EpochCandidate,
  positions: ReadonlyArray<DeployEpochClosedRow>,
): Effect.Effect<
  { readonly evidence: ReadonlyArray<EpochRegressionEvidenceRow>; readonly total: number },
  never
> {
  const matching = positions.filter((position) => {
    if (candidate.attribution === "close") {
      const closedAt = position.closedAt;
      if (closedAt === null || !Number.isFinite(closedAt)) return false;
      if (closedAt < candidate.startedAtMs) return false;
      return candidate.endedAtMs === null || closedAt < candidate.endedAtMs;
    }
    return position.timestamp >= candidate.startedAtMs;
  });
  const sorted = [...matching].sort(
    (left, right) => (right.closedAt ?? right.timestamp) - (left.closedAt ?? left.timestamp),
  );
  const bounded = sorted.slice(0, EPOCH_REGRESSION_EVIDENCE_LIMIT);
  return Effect.forEach(bounded, (position) =>
    Effect.gen(function* () {
      const events = yield* db
        .getPositionEventsByPosition(position.positionId)
        .pipe(Effect.catch(() => Effect.succeed([])));
      const exitEvent = [...events].reverse().find((event) => event.event === "EXIT");
      return {
        positionId: position.positionId,
        poolAddress: position.poolAddress,
        closedAtMs: position.closedAt ?? position.timestamp,
        realizedPnlUsd: position.realizedPnlUsd ?? null,
        closeReason: parseCloseReason(exitEvent?.metadata ?? null),
      };
    }),
  ).pipe(Effect.map((evidence) => ({ evidence, total: matching.length })));
}

/** Full evidence + numbers for the current epoch regression (read-only). */
export function readEpochRegressionDetail(
  db: EpochRegressionDetailDb,
): Effect.Effect<EpochRegressionDetail, never> {
  return Effect.gen(function* () {
    const loaded = yield* loadState(db);
    const candidate = yield* failOpenPromise(
      "epoch-regression:select-candidate-detail",
      () => selectCandidate(loaded.candidates),
      () => loaded.candidates[0] ?? null,
    );
    if (candidate === null) {
      return {
        status: NO_EPOCH_REGRESSION,
        epoch: null,
        metric: null,
        delta: null,
        thresholds: DEPLOY_EPOCH_THRESHOLDS,
        current: null,
        previous: null,
        evidence: [],
        totalEvidenceRows: 0,
      };
    }
    const { evidence, total } = yield* evidenceForCandidate(db, candidate, loaded.positions);
    return {
      status: statusOfCandidate(candidate),
      epoch: candidate.epochInfo,
      metric: candidate.metric,
      delta: candidate.delta,
      thresholds: DEPLOY_EPOCH_THRESHOLDS,
      current: candidate.current,
      previous: candidate.previous,
      evidence,
      totalEvidenceRows: total,
    };
  });
}
