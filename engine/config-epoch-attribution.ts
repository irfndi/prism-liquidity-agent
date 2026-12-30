/**
 * Read-only epoch attribution over the EXISTING `deploy_epoch:` and
 * `config_history:` metadata journals (no duplicate journal, no startup write).
 *
 * Deploy epochs come from `deploy_epoch:` markers. Config epochs are derived
 * from APPLIED `config_history:` events (`appliedAt !== null`), sorted in
 * creation order (`timestamp ASC, id ASC`); a backward pass drops any event
 * superseded by a newer-created applied event (`appliedAt >= minLaterAppliedAt`,
 * covering hot-reloads that landed before a restart stamped an older pending
 * edit). Consecutive survivors carrying the same `configHash` fold into one
 * epoch anchored at the first survivor, and each later epoch's `{ key, from,
 * to }[]` diff is computed against the previous effective epoch's snapshot.
 *
 * Attribution is diagnostic only and read-only: closed positions are assigned
 * to the deploy/config epoch active at CLOSE time over half-open windows
 * `[startedAtMs, nextStartedAtMs)`, with explicit pre-marker buckets for closes
 * before the first marker. An unpriced close (`realized_pnl_usd` NULL or
 * non-finite) is never zero-filled: every monetary metric is `null` when a
 * window (or exit tag) has no priced closes.
 */
import { statSync } from "node:fs";
import { Database } from "bun:sqlite";
import { scrubCompanionText } from "./bug-bundle.js";
import { isEnvOnlyConfigKey, isSecretConfigKey } from "./config/fields.js";
import {
  CONFIG_HISTORY_METADATA_PREFIX,
  parseConfigHistoryEvent,
  type ConfigHistoryEvent,
} from "./config-history.js";
import { redactConfigValue } from "./config-toml.js";
import {
  DEPLOY_EPOCH_METADATA_PREFIX,
  parseDeployEpochMarker,
  type DeployEpochMarker,
} from "./deploy-epochs.js";
import { exitReasonTag } from "./exit-reason.js";

const AUDIT_POSITION_ID_CHUNK_SIZE = 500;
const MAX_DATE_MS = 8.64e15;
const WSS_URL_PATTERN = /wss?:\/\/[^\s"'<>]+/gi;
const EPOCH_ATTRIBUTION_NOTE =
  "diagnostic only — closed positions are attributed to the deploy/config epoch active at CLOSE time over half-open windows [startedAtMs, nextStartedAtMs); closes before the first marker are reported in preMarkerDeploy/preMarkerConfig; realized_pnl_usd NULL/non-finite closes are unpriced and never zero-filled; monetary metrics are priced-only (null when pricedCount is 0) and feeRetentionPct = 100 * netPnlUsd / grossFeesUsd, null when gross fees are zero or there are no priced closes";

function isValidTimestamp(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

function resolveGeneratedAtMs(value: number | undefined): number {
  if (value === undefined) return Date.now();
  if (!isValidTimestamp(value)) throw new RangeError("Invalid generatedAtMs timestamp");
  return value;
}

function scrubText(text: string): string {
  return scrubCompanionText(text).replace(WSS_URL_PATTERN, "[url]");
}

function scrubConfigValue(key: string, value: string): string {
  return scrubText(redactConfigValue(key, value));
}

function scrubNullableConfigValue(key: string, value: string | null): string | null {
  return value === null ? null : scrubConfigValue(key, value);
}

function isForbiddenConfigKey(key: string): boolean {
  return isSecretConfigKey(key) || isEnvOnlyConfigKey(key);
}

export interface ConfigEpochChange {
  readonly key: string;
  readonly from: string | null;
  readonly to: string | null;
}

interface DerivedConfigEpoch {
  readonly epochId: string;
  readonly startedAtMs: number;
  readonly prismVersion: string;
  readonly source: string;
  readonly label: string | null;
  readonly configHash: string;
  readonly changes: ReadonlyArray<ConfigEpochChange>;
  readonly snapshot: Readonly<Record<string, string>>;
}

function sanitizeConfigChanges(changes: ReadonlyArray<ConfigEpochChange>): ConfigEpochChange[] {
  const cleaned: ConfigEpochChange[] = [];
  for (const change of changes) {
    if (isForbiddenConfigKey(change.key)) continue;
    cleaned.push({
      key: change.key,
      from: scrubNullableConfigValue(change.key, change.from),
      to: scrubNullableConfigValue(change.key, change.to),
    });
  }
  cleaned.sort((left, right) => left.key.localeCompare(right.key));
  return cleaned;
}

function sanitizeConfigSnapshot(snapshot: Readonly<Record<string, string>>) {
  const clean: Record<string, string> = {};
  for (const key of Object.keys(snapshot).sort()) {
    if (isForbiddenConfigKey(key)) continue;
    const value = snapshot[key];
    if (value === undefined) continue;
    clean[key] = scrubConfigValue(key, value);
  }
  return clean;
}

interface AppliedConfigEvent {
  readonly event: ConfigHistoryEvent;
  readonly appliedAt: number;
}

function compareAppliedConfigEvents(left: AppliedConfigEvent, right: AppliedConfigEvent): number {
  return left.event.timestamp === right.event.timestamp
    ? left.event.id.localeCompare(right.event.id)
    : left.event.timestamp - right.event.timestamp;
}

function diffSanitizedSnapshots(
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): ConfigEpochChange[] {
  const keys = new Set<string>([...Object.keys(previous), ...Object.keys(next)]);
  const changes: ConfigEpochChange[] = [];
  for (const key of [...keys].sort()) {
    const from = previous[key] ?? null;
    const to = next[key] ?? null;
    if (from === to) continue;
    changes.push({ key, from, to });
  }
  return sanitizeConfigChanges(changes);
}

function collectAppliedConfigEvents(
  events: ReadonlyArray<ConfigHistoryEvent>,
): AppliedConfigEvent[] {
  const applied: AppliedConfigEvent[] = [];
  for (const event of events) {
    if (event.appliedAt === null || !isValidTimestamp(event.appliedAt)) continue;
    if (!isValidTimestamp(event.timestamp)) continue;
    applied.push({ event, appliedAt: event.appliedAt });
  }
  applied.sort(compareAppliedConfigEvents);
  return applied;
}

function dropSupersededAppliedConfigEvents(
  sorted: ReadonlyArray<AppliedConfigEvent>,
): AppliedConfigEvent[] {
  const survivors: AppliedConfigEvent[] = [];
  let minLaterAppliedAt = Number.POSITIVE_INFINITY;
  for (let index = sorted.length - 1; index >= 0; index -= 1) {
    const entry = sorted[index];
    if (entry === undefined) continue;
    if (entry.appliedAt >= minLaterAppliedAt) continue;
    survivors.push(entry);
    minLaterAppliedAt = entry.appliedAt;
  }
  survivors.reverse();
  return survivors;
}

function deriveConfigEpochs(events: ReadonlyArray<ConfigHistoryEvent>): DerivedConfigEpoch[] {
  const survivors = dropSupersededAppliedConfigEvents(collectAppliedConfigEvents(events));
  const epochs: DerivedConfigEpoch[] = [];
  let lastHash: string | null = null;
  for (const entry of survivors) {
    if (entry.event.configHash === lastHash) continue;
    lastHash = entry.event.configHash;
    const snapshot = sanitizeConfigSnapshot(entry.event.snapshot);
    const previous = epochs.at(-1);
    epochs.push({
      epochId: entry.event.id,
      startedAtMs: entry.appliedAt,
      prismVersion: entry.event.prismVersion,
      source: entry.event.source,
      label: entry.event.label === null ? null : scrubText(entry.event.label),
      configHash: entry.event.configHash,
      changes:
        previous === undefined
          ? sanitizeConfigChanges(entry.event.changes)
          : diffSanitizedSnapshots(previous.snapshot, snapshot),
      snapshot,
    });
  }
  return epochs;
}

export interface ExitTagBreakdownEntry {
  readonly tag: string;
  readonly count: number;
  readonly pricedCount: number;
  readonly wins: number;
  readonly netPnlUsd: number | null;
  /** Priced-only fee sum; null when the tag has no priced closes (never a fabricated $0.00). */
  readonly feesUsd: number | null;
}

export interface RepeatLoserPoolEntry {
  readonly poolAddress: string;
  readonly losingCloses: number;
  readonly totalCloses: number;
  readonly netPnlUsd: number;
  readonly grossFeesUsd: number;
}

export interface EpochAttributionMetrics {
  readonly closedCount: number;
  readonly pricedCount: number;
  readonly unpricedCount: number;
  readonly wins: number;
  readonly winRatePct: number | null;
  readonly netPnlUsd: number | null;
  readonly grossFeesUsd: number | null;
  readonly priceIlDragUsd: number | null;
  readonly feeRetentionPct: number | null;
  readonly exitTagBreakdown: ReadonlyArray<ExitTagBreakdownEntry>;
  readonly repeatLoserPools: ReadonlyArray<RepeatLoserPoolEntry>;
}

export interface DeployEpochAttribution extends EpochAttributionMetrics {
  readonly epochId: string;
  readonly epochIndex: number;
  readonly prismVersion: string;
  readonly gitSha: string | null;
  readonly bundleSha: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
}

export interface ConfigEpochAttribution extends EpochAttributionMetrics {
  readonly epochId: string;
  readonly epochIndex: number;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly prismVersion: string;
  readonly source: string;
  readonly label: string | null;
  readonly configHash: string;
  readonly changes: ReadonlyArray<ConfigEpochChange>;
  readonly snapshot: Readonly<Record<string, string>>;
}

export interface EpochAttributionReport {
  readonly generatedAtMs: number;
  readonly preMarkerDeploy: EpochAttributionMetrics;
  readonly preMarkerConfig: EpochAttributionMetrics;
  readonly deployEpochs: ReadonlyArray<DeployEpochAttribution>;
  readonly configEpochs: ReadonlyArray<ConfigEpochAttribution>;
  readonly note: string;
}

export interface EpochAttributionPositionRow {
  readonly positionId: string | null;
  readonly poolAddress: string | null;
  readonly closedAtMs: number;
  readonly realizedPnlUsd: number | null;
  readonly cumulativeFeesClaimedUsd: number;
}

export interface EpochAttributionAuditRow {
  readonly positionId: string | null;
  readonly action: string;
  readonly reasoning: string;
  readonly timestamp: number;
  readonly executed: boolean;
}

export interface EpochAttributionRowsInput {
  readonly kind: "rows";
  readonly deployEpochs: ReadonlyArray<DeployEpochMarker>;
  readonly configHistoryEvents: ReadonlyArray<ConfigHistoryEvent>;
  readonly positions: ReadonlyArray<EpochAttributionPositionRow>;
  readonly auditRows: ReadonlyArray<EpochAttributionAuditRow>;
  readonly generatedAtMs?: number | undefined;
}

export interface EpochAttributionSqliteInput {
  readonly kind: "sqlite";
  readonly dbPath: string;
  readonly generatedAtMs?: number | undefined;
}

export type EpochAttributionInput = EpochAttributionRowsInput | EpochAttributionSqliteInput;

export type EpochAttributionReadErrorCode = "not_found" | "unreadable";

/** Structured, safe-message error thrown when a SQLite attribution read cannot proceed. */
export class EpochAttributionReadError extends Error {
  readonly code: EpochAttributionReadErrorCode;

  constructor(code: EpochAttributionReadErrorCode, message: string) {
    super(message);
    this.name = "EpochAttributionReadError";
    this.code = code;
  }
}

interface ClosedPositionRow {
  readonly positionId: string | null;
  readonly poolAddress: string | null;
  readonly closedAtMs: number;
  readonly realizedPnlUsd: number | null;
  readonly feesUsd: number;
}

interface TagAccumulator {
  count: number;
  pricedCount: number;
  wins: number;
  netPnlUsd: number | null;
  feesUsd: number | null;
}

interface PoolAccumulator {
  totalCloses: number;
  losingCloses: number;
  netPnlUsd: number;
  grossFeesUsd: number;
}

interface EpochAccumulator {
  closedCount: number;
  pricedCount: number;
  wins: number;
  netPnlUsd: number | null;
  grossFeesUsd: number | null;
  readonly tags: Map<string, TagAccumulator>;
  readonly pools: Map<string, PoolAccumulator>;
}

function finiteNumberOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null;
}

function finiteNumberOrZero(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : 0;
}

function validateRowClosedAtMs(row: EpochAttributionPositionRow): EpochAttributionPositionRow {
  if (!isValidTimestamp(row.closedAtMs)) {
    throw new RangeError("Invalid closedAtMs timestamp");
  }
  return row;
}

function toClosedPositions(
  positions: ReadonlyArray<EpochAttributionPositionRow>,
): ClosedPositionRow[] {
  return positions.map((position) => ({
    positionId: position.positionId,
    poolAddress: position.poolAddress,
    closedAtMs: position.closedAtMs,
    realizedPnlUsd: finiteNumberOrNull(position.realizedPnlUsd),
    feesUsd: finiteNumberOrZero(position.cumulativeFeesClaimedUsd),
  }));
}

interface ExitTagCandidate {
  readonly tag: string;
  readonly executed: boolean;
  readonly timestamp: number;
}

function shouldReplaceExitTag(current: ExitTagCandidate, next: EpochAttributionAuditRow): boolean {
  if (current.executed !== next.executed) return next.executed;
  return next.timestamp >= current.timestamp;
}

function buildExitTagIndex(
  auditRows: ReadonlyArray<EpochAttributionAuditRow>,
): ReadonlyMap<string, string> {
  const selected = new Map<string, ExitTagCandidate>();
  for (const row of auditRows) {
    if (row.action !== "EXIT") continue;
    if (row.positionId === null || row.positionId.length === 0) continue;
    const current = selected.get(row.positionId);
    if (current !== undefined && !shouldReplaceExitTag(current, row)) continue;
    selected.set(row.positionId, {
      tag: scrubText(exitReasonTag(row.reasoning)),
      executed: row.executed,
      timestamp: Number.isFinite(row.timestamp) ? row.timestamp : 0,
    });
  }
  const tags = new Map<string, string>();
  for (const [positionId, candidate] of selected) tags.set(positionId, candidate.tag);
  return tags;
}

function emptyEpochAccumulator(): EpochAccumulator {
  return {
    closedCount: 0,
    pricedCount: 0,
    wins: 0,
    netPnlUsd: null,
    grossFeesUsd: null,
    tags: new Map<string, TagAccumulator>(),
    pools: new Map<string, PoolAccumulator>(),
  };
}

function tagAccumulatorFor(acc: EpochAccumulator, tag: string): TagAccumulator {
  const existing = acc.tags.get(tag);
  if (existing !== undefined) return existing;
  const created: TagAccumulator = {
    count: 0,
    pricedCount: 0,
    wins: 0,
    netPnlUsd: null,
    feesUsd: null,
  };
  acc.tags.set(tag, created);
  return created;
}

function poolAccumulatorFor(acc: EpochAccumulator, poolAddress: string): PoolAccumulator {
  const existing = acc.pools.get(poolAddress);
  if (existing !== undefined) return existing;
  const created: PoolAccumulator = {
    totalCloses: 0,
    losingCloses: 0,
    netPnlUsd: 0,
    grossFeesUsd: 0,
  };
  acc.pools.set(poolAddress, created);
  return created;
}

function resolvePositionTag(
  positionId: string | null,
  tagIndex: ReadonlyMap<string, string>,
): string {
  if (positionId === null || positionId.length === 0) return "unknown";
  return tagIndex.get(positionId) ?? "unknown";
}

function accumulatePricedMetrics(
  acc: EpochAccumulator,
  tagAcc: TagAccumulator,
  poolAcc: PoolAccumulator | null,
  pnl: number,
  feesUsd: number,
): void {
  acc.pricedCount += 1;
  acc.netPnlUsd = (acc.netPnlUsd ?? 0) + pnl;
  acc.grossFeesUsd = (acc.grossFeesUsd ?? 0) + feesUsd;
  if (pnl > 0) {
    acc.wins += 1;
    tagAcc.wins += 1;
  }
  tagAcc.pricedCount += 1;
  tagAcc.netPnlUsd = (tagAcc.netPnlUsd ?? 0) + pnl;
  tagAcc.feesUsd = (tagAcc.feesUsd ?? 0) + feesUsd;
  if (poolAcc !== null) {
    poolAcc.netPnlUsd += pnl;
    poolAcc.grossFeesUsd += feesUsd;
    if (pnl < 0) poolAcc.losingCloses += 1;
  }
}

function accumulateClosedPosition(
  acc: EpochAccumulator,
  position: ClosedPositionRow,
  tagIndex: ReadonlyMap<string, string>,
): void {
  acc.closedCount += 1;
  const tagAcc = tagAccumulatorFor(acc, resolvePositionTag(position.positionId, tagIndex));
  tagAcc.count += 1;
  const poolAddress = position.poolAddress?.trim() ?? "";
  const poolAcc = poolAddress.length > 0 ? poolAccumulatorFor(acc, poolAddress) : null;
  if (poolAcc !== null) poolAcc.totalCloses += 1;
  const pnl = position.realizedPnlUsd;
  if (pnl === null) return;
  accumulatePricedMetrics(acc, tagAcc, poolAcc, pnl, position.feesUsd);
}

function exitTagBreakdownOf(acc: EpochAccumulator): ExitTagBreakdownEntry[] {
  return [...acc.tags.entries()]
    .map(([tag, entry]) => ({
      tag,
      count: entry.count,
      pricedCount: entry.pricedCount,
      wins: entry.wins,
      netPnlUsd: entry.netPnlUsd,
      feesUsd: entry.feesUsd,
    }))
    .sort((left, right) =>
      left.count === right.count ? left.tag.localeCompare(right.tag) : right.count - left.count,
    );
}

function repeatLoserPoolsOf(acc: EpochAccumulator): RepeatLoserPoolEntry[] {
  return [...acc.pools.entries()]
    .filter(([, entry]) => entry.losingCloses >= 2)
    .map(([poolAddress, entry]) => ({
      poolAddress,
      losingCloses: entry.losingCloses,
      totalCloses: entry.totalCloses,
      netPnlUsd: entry.netPnlUsd,
      grossFeesUsd: entry.grossFeesUsd,
    }))
    .sort((left, right) =>
      left.netPnlUsd === right.netPnlUsd
        ? left.poolAddress.localeCompare(right.poolAddress)
        : left.netPnlUsd - right.netPnlUsd,
    );
}

function metricsOf(acc: EpochAccumulator): EpochAttributionMetrics {
  const hasPriced = acc.pricedCount > 0;
  const netPnlUsd = hasPriced ? acc.netPnlUsd : null;
  const grossFeesUsd = hasPriced ? acc.grossFeesUsd : null;
  const priceIlDragUsd =
    netPnlUsd === null || grossFeesUsd === null ? null : netPnlUsd - grossFeesUsd;
  const feeRetentionPct =
    netPnlUsd === null || grossFeesUsd === null || grossFeesUsd <= 0
      ? null
      : (100 * netPnlUsd) / grossFeesUsd;
  return {
    closedCount: acc.closedCount,
    pricedCount: acc.pricedCount,
    unpricedCount: acc.closedCount - acc.pricedCount,
    wins: acc.wins,
    winRatePct: hasPriced ? (acc.wins / acc.pricedCount) * 100 : null,
    netPnlUsd,
    grossFeesUsd,
    priceIlDragUsd,
    feeRetentionPct,
    exitTagBreakdown: exitTagBreakdownOf(acc),
    repeatLoserPools: repeatLoserPoolsOf(acc),
  };
}

function closedInWindow(closedAtMs: number, startMs: number, endMs: number | null): boolean {
  if (closedAtMs < startMs) return false;
  return endMs === null || closedAtMs < endMs;
}

function aggregateWindow(
  positions: ReadonlyArray<ClosedPositionRow>,
  tagIndex: ReadonlyMap<string, string>,
  startMs: number,
  endMs: number | null,
): EpochAttributionMetrics {
  const acc = emptyEpochAccumulator();
  for (const position of positions) {
    if (!closedInWindow(position.closedAtMs, startMs, endMs)) continue;
    accumulateClosedPosition(acc, position, tagIndex);
  }
  return metricsOf(acc);
}

function preMarkerMetrics(
  firstStartMs: number | null,
  positions: ReadonlyArray<ClosedPositionRow>,
  tagIndex: ReadonlyMap<string, string>,
): EpochAttributionMetrics {
  if (firstStartMs === null) return metricsOf(emptyEpochAccumulator());
  return aggregateWindow(positions, tagIndex, Number.NEGATIVE_INFINITY, firstStartMs);
}

function attributeDeployEpochs(
  markers: ReadonlyArray<DeployEpochMarker>,
  positions: ReadonlyArray<ClosedPositionRow>,
  tagIndex: ReadonlyMap<string, string>,
): DeployEpochAttribution[] {
  const sorted = markers
    .filter((marker) => isValidTimestamp(marker.startedAtMs))
    .sort((left, right) =>
      left.startedAtMs === right.startedAtMs
        ? left.epochId.localeCompare(right.epochId)
        : left.startedAtMs - right.startedAtMs,
    );
  return sorted.map((marker, index) => {
    const endMs = sorted[index + 1]?.startedAtMs ?? null;
    return {
      epochId: marker.epochId,
      epochIndex: index + 1,
      prismVersion: marker.prismVersion,
      gitSha: marker.gitSha,
      bundleSha: marker.bundleSha,
      startedAtMs: marker.startedAtMs,
      endedAtMs: endMs,
      ...aggregateWindow(positions, tagIndex, marker.startedAtMs, endMs),
    };
  });
}

function attributeConfigEpochs(
  epochs: ReadonlyArray<DerivedConfigEpoch>,
  positions: ReadonlyArray<ClosedPositionRow>,
  tagIndex: ReadonlyMap<string, string>,
): ConfigEpochAttribution[] {
  return epochs.map((epoch, index) => {
    const endMs = epochs[index + 1]?.startedAtMs ?? null;
    return {
      epochId: epoch.epochId,
      epochIndex: index + 1,
      startedAtMs: epoch.startedAtMs,
      endedAtMs: endMs,
      prismVersion: epoch.prismVersion,
      source: epoch.source,
      label: epoch.label,
      configHash: epoch.configHash,
      changes: epoch.changes,
      snapshot: epoch.snapshot,
      ...aggregateWindow(positions, tagIndex, epoch.startedAtMs, endMs),
    };
  });
}

function tableExists(db: Database, table: string): boolean {
  // SAFETY: sqlite_master rows carry the projected integer `present` column.
  const row = db
    .query("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(table) as { present?: number } | null;
  return row?.present === 1;
}

function hasColumn(db: Database, table: string, column: string): boolean {
  // SAFETY: PRAGMA table_info rows always carry a `name` TEXT column.
  const rows = db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
  return rows.some((row) => row.name === column);
}

function columnExpr(db: Database, table: string, column: string): string {
  return hasColumn(db, table, column) ? column : "NULL";
}

function assertReadableDatabasePath(dbPath: string): void {
  let stats;
  try {
    stats = statSync(dbPath);
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined;
    if (code === "ENOENT" || code === "ENOTDIR") {
      throw new EpochAttributionReadError(
        "not_found",
        `epoch attribution database not found: ${dbPath}`,
      );
    }
    throw new EpochAttributionReadError(
      "unreadable",
      `epoch attribution database is unreadable: ${dbPath}`,
    );
  }
  if (!stats.isFile()) {
    throw new EpochAttributionReadError(
      "unreadable",
      `epoch attribution database is not a regular file: ${dbPath}`,
    );
  }
}

function openReadonlyDatabase(dbPath: string): Database {
  assertReadableDatabasePath(dbPath);
  let db: Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true });
    db.exec("PRAGMA busy_timeout = 5000;");
    return db;
  } catch {
    db?.close();
    throw new EpochAttributionReadError(
      "unreadable",
      `epoch attribution database is unreadable: ${dbPath}`,
    );
  }
}

interface MetadataSqlRow {
  readonly key: string;
  readonly value: string;
}

function metadataUpperBound(prefix: string): string {
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

function readMetadataRows(db: Database, prefix: string): Map<string, string> {
  const rows = new Map<string, string>();
  if (
    !tableExists(db, "metadata") ||
    !hasColumn(db, "metadata", "key") ||
    !hasColumn(db, "metadata", "value")
  ) {
    return rows;
  }
  const upperBound = metadataUpperBound(prefix);
  // SAFETY: metadata rows carry TEXT key/value columns; the SELECT projects them verbatim.
  const selected = db
    .query("SELECT key, value FROM metadata WHERE key >= ? AND key < ?")
    .all(prefix, upperBound) as MetadataSqlRow[];
  for (const row of selected) {
    if (!row.key.startsWith(prefix)) continue;
    rows.set(row.key, row.value);
  }
  return rows;
}

function parseDeployEpochsFromRows(rows: ReadonlyMap<string, string>): DeployEpochMarker[] {
  const markers: DeployEpochMarker[] = [];
  for (const raw of rows.values()) {
    const parsed = parseDeployEpochMarker(raw);
    if (parsed !== null) markers.push(parsed);
  }
  return markers;
}

function parseConfigHistoryEventsFromRows(rows: ReadonlyMap<string, string>): ConfigHistoryEvent[] {
  const events: ConfigHistoryEvent[] = [];
  for (const raw of rows.values()) {
    const parsed = parseConfigHistoryEvent(raw);
    if (parsed !== null) events.push(parsed);
  }
  return events;
}

interface ClosedColumnSql {
  readonly expr: string;
  readonly condition: string;
}

function closedColumnSql(db: Database): ClosedColumnSql | null {
  const hasClosed = hasColumn(db, "positions", "closed_at");
  const hasPaperExited = hasColumn(db, "positions", "paper_exited_at");
  if (!hasClosed && !hasPaperExited) return null;
  if (hasClosed && hasPaperExited) {
    return {
      expr: "COALESCE(closed_at, paper_exited_at)",
      condition: "(closed_at IS NOT NULL OR paper_exited_at IS NOT NULL)",
    };
  }
  const column = hasClosed ? "closed_at" : "paper_exited_at";
  return { expr: column, condition: `${column} IS NOT NULL` };
}

interface PositionSqlRow {
  readonly position_id: string | null;
  readonly pool_address: string | null;
  readonly closed_at: number | null;
  readonly realized_pnl_usd: number | null;
  readonly cumulative_fees_claimed_usd: number | null;
}

function readAttributionPositions(db: Database): EpochAttributionPositionRow[] {
  if (
    !tableExists(db, "positions") ||
    !hasColumn(db, "positions", "position_id") ||
    !hasColumn(db, "positions", "pool_address")
  ) {
    return [];
  }
  const closed = closedColumnSql(db);
  if (closed === null) return [];
  const hasTimestamp = hasColumn(db, "positions", "timestamp");
  const orderBy = hasTimestamp
    ? `${closed.expr} ASC, timestamp ASC, rowid ASC`
    : `${closed.expr} ASC`;
  const sql = `SELECT position_id, pool_address,
        ${closed.expr} AS closed_at,
        ${columnExpr(db, "positions", "realized_pnl_usd")} AS realized_pnl_usd,
        ${columnExpr(db, "positions", "cumulative_fees_claimed_usd")} AS cumulative_fees_claimed_usd
      FROM positions
      WHERE ${closed.condition}
      ORDER BY ${orderBy}`;
  // SAFETY: the SELECT list is fixed and matches PositionSqlRow field-for-field (or NULL literals).
  const rows = db.query(sql).all() as PositionSqlRow[];
  const positions: EpochAttributionPositionRow[] = [];
  for (const row of rows) {
    if (row.closed_at === null || !Number.isFinite(row.closed_at)) continue;
    positions.push({
      positionId: row.position_id,
      poolAddress: row.pool_address,
      closedAtMs: row.closed_at,
      realizedPnlUsd: finiteNumberOrNull(row.realized_pnl_usd),
      cumulativeFeesClaimedUsd: finiteNumberOrZero(row.cumulative_fees_claimed_usd),
    });
  }
  return positions;
}

interface AuditSqlRow {
  readonly position_id: string | null;
  readonly action: string | null;
  readonly reasoning: string | null;
  readonly timestamp: number | null;
  readonly executed: number | boolean | null;
}

function readAttributionAuditRows(
  db: Database,
  positionIds: ReadonlyArray<string | null>,
): EpochAttributionAuditRow[] {
  const uniqueIds = [
    ...new Set(positionIds.filter((id): id is string => id !== null && id.length > 0)),
  ];
  if (uniqueIds.length === 0) return [];
  if (
    !tableExists(db, "audit") ||
    !hasColumn(db, "audit", "action") ||
    !hasColumn(db, "audit", "position_id")
  ) {
    return [];
  }
  const selectColumns = [
    "position_id",
    "action",
    columnExpr(db, "audit", "reasoning"),
    columnExpr(db, "audit", "timestamp"),
    columnExpr(db, "audit", "executed"),
  ].join(", ");
  const rows: AuditSqlRow[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += AUDIT_POSITION_ID_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + AUDIT_POSITION_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const sql = `SELECT ${selectColumns}
      FROM audit
      WHERE position_id IN (${placeholders}) AND action = 'EXIT'`;
    // SAFETY: the SELECT list is fixed and matches AuditSqlRow field-for-field (or NULL literals).
    const chunkRows = db.query(sql).all(...chunk) as AuditSqlRow[];
    rows.push(...chunkRows);
  }
  return rows.map((row) => ({
    positionId: row.position_id,
    action: row.action ?? "",
    reasoning: row.reasoning ?? "",
    timestamp: finiteNumberOrZero(row.timestamp),
    executed: Boolean(row.executed),
  }));
}

interface EpochAttributionRowsData {
  readonly deployEpochs: ReadonlyArray<DeployEpochMarker>;
  readonly configHistoryEvents: ReadonlyArray<ConfigHistoryEvent>;
  readonly positions: ReadonlyArray<EpochAttributionPositionRow>;
  readonly auditRows: ReadonlyArray<EpochAttributionAuditRow>;
}

function readEpochAttributionRows(dbPath: string): EpochAttributionRowsData {
  const db = openReadonlyDatabase(dbPath);
  try {
    const deployEpochs = parseDeployEpochsFromRows(
      readMetadataRows(db, DEPLOY_EPOCH_METADATA_PREFIX),
    );
    const configHistoryEvents = parseConfigHistoryEventsFromRows(
      readMetadataRows(db, CONFIG_HISTORY_METADATA_PREFIX),
    );
    const positions = readAttributionPositions(db);
    const auditRows = readAttributionAuditRows(
      db,
      positions.map((position) => position.positionId),
    );
    return { deployEpochs, configHistoryEvents, positions, auditRows };
  } catch (error) {
    if (error instanceof EpochAttributionReadError) throw error;
    throw new EpochAttributionReadError(
      "unreadable",
      `epoch attribution database is unreadable: ${dbPath}`,
    );
  } finally {
    db.close();
  }
}

/**
 * Build the read-only epoch attribution report. Accepts either a SQLite path
 * (opened `readonly: true`, never migrated or mutated) or pure in-memory rows.
 */
export function buildEpochAttributionReport(input: EpochAttributionInput): EpochAttributionReport {
  const rows: EpochAttributionRowsData =
    input.kind === "sqlite"
      ? readEpochAttributionRows(input.dbPath)
      : {
          deployEpochs: input.deployEpochs,
          configHistoryEvents: input.configHistoryEvents,
          positions: input.positions.map(validateRowClosedAtMs),
          auditRows: input.auditRows,
        };
  const positions = toClosedPositions(rows.positions);
  const tagIndex = buildExitTagIndex(rows.auditRows);
  const deployEpochs = attributeDeployEpochs(rows.deployEpochs, positions, tagIndex);
  const configEpochs = attributeConfigEpochs(
    deriveConfigEpochs(rows.configHistoryEvents),
    positions,
    tagIndex,
  );
  return {
    generatedAtMs: resolveGeneratedAtMs(input.generatedAtMs),
    preMarkerDeploy: preMarkerMetrics(deployEpochs[0]?.startedAtMs ?? null, positions, tagIndex),
    preMarkerConfig: preMarkerMetrics(configEpochs[0]?.startedAtMs ?? null, positions, tagIndex),
    deployEpochs,
    configEpochs,
    note: EPOCH_ATTRIBUTION_NOTE,
  };
}

function formatUsd(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatPct(value: number | null, digits = 1): string {
  if (value === null || !Number.isFinite(value)) return "n/a";
  return `${value.toFixed(digits)}%`;
}

function formatTimestamp(ms: number | null): string {
  if (ms === null) return "open";
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_DATE_MS) return "invalid";
  return new Date(ms).toISOString();
}

function formatValue(value: string | null): string {
  return value === null ? "null" : JSON.stringify(value);
}

function renderMetricsLines(metrics: EpochAttributionMetrics, indent: string): string[] {
  const tags = metrics.exitTagBreakdown.map(
    (entry) =>
      `${entry.tag}: ${entry.count} closes (priced ${entry.pricedCount}, ${entry.wins}W, net ${formatUsd(entry.netPnlUsd)}, fees ${formatUsd(entry.feesUsd)})`,
  );
  const losers = metrics.repeatLoserPools.map(
    (pool) =>
      `${pool.poolAddress}: ${pool.losingCloses}/${pool.totalCloses} losing closes, net ${formatUsd(pool.netPnlUsd)}, gross fees ${formatUsd(pool.grossFeesUsd)}`,
  );
  return [
    `${indent}closes ${metrics.closedCount} (priced ${metrics.pricedCount}, unpriced ${metrics.unpricedCount}) | wins ${metrics.wins} | win rate ${formatPct(metrics.winRatePct)}`,
    `${indent}net PnL ${formatUsd(metrics.netPnlUsd)} | gross fees ${formatUsd(metrics.grossFeesUsd)} | price/IL drag ${formatUsd(metrics.priceIlDragUsd)} | fee retention ${formatPct(metrics.feeRetentionPct)}`,
    `${indent}exit tags: ${tags.length > 0 ? tags.join("; ") : "none"}`,
    `${indent}repeat loser pools: ${losers.length > 0 ? losers.join("; ") : "none"}`,
  ];
}

function renderDeployEpoch(epoch: DeployEpochAttribution): string[] {
  const identity = [
    `v${epoch.prismVersion}`,
    epoch.gitSha ?? "sha unknown",
    epoch.bundleSha === null ? null : `bundle ${epoch.bundleSha}`,
  ].filter((part): part is string => part !== null);
  return [
    `  ${epoch.epochIndex}. ${epoch.epochId} [${identity.join(", ")}] ${formatTimestamp(epoch.startedAtMs)} -> ${formatTimestamp(epoch.endedAtMs)}`,
    ...renderMetricsLines(epoch, "     "),
  ];
}

function renderConfigEpoch(epoch: ConfigEpochAttribution): string[] {
  const changes = epoch.changes.map(
    (change) => `${change.key}: ${formatValue(change.from)} -> ${formatValue(change.to)}`,
  );
  const identity = [
    `hash ${epoch.configHash.slice(0, 12)}`,
    `v${epoch.prismVersion}`,
    `source ${epoch.source}`,
    epoch.label === null ? null : `label ${JSON.stringify(epoch.label)}`,
  ].filter((part): part is string => part !== null);
  return [
    `  ${epoch.epochIndex}. ${epoch.epochId} [${identity.join(", ")}] ${formatTimestamp(epoch.startedAtMs)} -> ${formatTimestamp(epoch.endedAtMs)}`,
    `     changes: ${changes.length > 0 ? changes.join("; ") : "none"}`,
    ...renderMetricsLines(epoch, "     "),
  ];
}

/** Crisp deterministic text rendering beside the JSON report. */
export function renderEpochAttributionReport(report: EpochAttributionReport): string {
  const lines: string[] = [
    `Epoch attribution report (generated ${formatTimestamp(report.generatedAtMs)})`,
    `  deploy epochs: ${report.deployEpochs.length} | config epochs: ${report.configEpochs.length}`,
  ];
  if (report.preMarkerDeploy.closedCount > 0) {
    lines.push("", "Pre-marker deploy closes:");
    lines.push(...renderMetricsLines(report.preMarkerDeploy, "  "));
  }
  if (report.preMarkerConfig.closedCount > 0) {
    lines.push("", "Pre-marker config closes:");
    lines.push(...renderMetricsLines(report.preMarkerConfig, "  "));
  }
  if (report.deployEpochs.length === 0 && report.configEpochs.length === 0) {
    lines.push("  no epochs recorded yet");
  }
  if (report.deployEpochs.length > 0) {
    lines.push("", "Deploy epochs:");
    for (const epoch of report.deployEpochs) lines.push(...renderDeployEpoch(epoch));
  }
  if (report.configEpochs.length > 0) {
    lines.push("", "Config epochs:");
    for (const epoch of report.configEpochs) lines.push(...renderConfigEpoch(epoch));
  }
  lines.push("", `note: ${report.note}`);
  return lines.join("\n");
}
