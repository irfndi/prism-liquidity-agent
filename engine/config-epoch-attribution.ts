/**
 * Persistent non-secret `config_epoch` journal (key-by-key config diffs) and a
 * read-only epoch attribution report over deploy epochs, config epochs, closed
 * positions and EXIT audit rows.
 *
 * Every stored key is filtered through a secret-safe key pattern and every
 * value is redacted as a config value before hashing or persistence, so
 * credentials can never land in the SQLite `metadata` table. Attribution is
 * diagnostic only: it never drives trading and never fabricates a $0 PnL for
 * an unpriced (`realized_pnl_usd IS NULL`) close.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { Database } from "bun:sqlite";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { buildNonSecretConfigSnapshot, scrubCompanionText } from "./bug-bundle.js";
import { KNOWN_CONFIG_KEYS, isEnvOnlyConfigKey, isSecretConfigKey } from "./config/fields.js";
import { loadConfigTomlValues, redactConfigValue } from "./config-toml.js";
import type { DbApi } from "./contracts/db.js";
import {
  DEPLOY_EPOCH_METADATA_PREFIX,
  parseDeployEpochMarker,
  type DeployEpochMarker,
} from "./deploy-epochs.js";
import { exitReasonTag } from "./exit-reason.js";
import { getPrismConfigDir } from "./paths.js";
import { getCurrentVersion } from "./version.js";

const CONFIG_EPOCH_METADATA_PREFIX = "config_epoch:";
const CONFIG_EPOCH_MAX_RECORDS = 200;
const AUDIT_POSITION_ID_CHUNK_SIZE = 500;

/**
 * Defense-in-depth key filter: any known secret/env-only key is always stripped,
 * and unknown keys matching a credential-shaped name are stripped too. Known
 * non-secret, non-env-only keys (e.g. `MAX_POSITIONS_PER_TOKEN`,
 * `RPC_MIN_INTERVAL_MS`, `ENTRY_SIZE_WALLET_FRACTION`) are exempt from the broad
 * pattern so ordinary trading/risk knobs stay tracked.
 */
const FORBIDDEN_UNKNOWN_CONFIG_KEY_PATTERN =
  /WEBHOOK|AUTH|CREDENTIAL|KEY|TOKEN|SECRET|URL|ENDPOINT|PASSWORD|PRIVATE|WALLET|RPC/i;
const KNOWN_CONFIG_KEY_SET: ReadonlySet<string> = new Set(KNOWN_CONFIG_KEYS);
const WSS_URL_PATTERN = /wss?:\/\/[^\s"'<>]+/gi;
const MAX_DATE_MS = 8.64e15;

function isValidTimestamp(value: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= MAX_DATE_MS;
}

function normalizeTimestamp(value: number | undefined): number {
  return value !== undefined && isValidTimestamp(value) ? value : Date.now();
}

function isForbiddenConfigKey(key: string): boolean {
  if (isSecretConfigKey(key) || isEnvOnlyConfigKey(key)) return true;
  if (KNOWN_CONFIG_KEY_SET.has(key)) return false;
  return FORBIDDEN_UNKNOWN_CONFIG_KEY_PATTERN.test(key);
}

function scrubConfigValue(key: string, value: string): string {
  return scrubCompanionText(redactConfigValue(key, value)).replace(WSS_URL_PATTERN, "[url]");
}

function scrubNullableConfigValue(key: string, value: string | null): string | null {
  return value === null ? null : scrubConfigValue(key, value);
}

const EPOCH_ATTRIBUTION_NOTE =
  "diagnostic only — closed positions are attributed to the deploy/config epoch active at CLOSE time (half-open [startedAtMs, nextStartedAtMs)); realized_pnl_usd NULL closes count as unpriced and are never zero-filled; feeRetentionPct = 100 * netPnlUsd / grossFeesUsd and is null when gross fees are zero or there are no priced closes";

export interface ConfigKeyChange {
  readonly key: string;
  readonly before: string | null;
  readonly after: string | null;
}

export interface ConfigEpochDiff {
  readonly configHash: string;
  readonly changedKeys: ReadonlyArray<string>;
  readonly diff: ReadonlyArray<ConfigKeyChange>;
  readonly snapshot: Readonly<Record<string, string>>;
}

export interface ConfigEpochRecord {
  readonly epochId: string;
  readonly configHash: string;
  readonly parentEpochId: string | null;
  readonly startedAtMs: number;
  readonly changedKeys: ReadonlyArray<string>;
  readonly diff: ReadonlyArray<ConfigKeyChange>;
  readonly prismVersion: string;
  readonly snapshot: Readonly<Record<string, string>>;
}

const ConfigKeyChangeSchema = Schema.Struct({
  key: Schema.String,
  before: Schema.NullOr(Schema.String),
  after: Schema.NullOr(Schema.String),
});

const ConfigEpochRecordJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    epochId: Schema.String,
    configHash: Schema.String,
    parentEpochId: Schema.NullOr(Schema.String),
    startedAtMs: Schema.Number,
    changedKeys: Schema.Array(Schema.String),
    diff: Schema.Array(ConfigKeyChangeSchema),
    prismVersion: Schema.String,
    snapshot: Schema.Record(Schema.String, Schema.String),
  }),
);

function sanitizeConfigSnapshot(snapshot: Readonly<Record<string, string>>) {
  const clean: Record<string, string> = {};
  for (const key of Object.keys(snapshot).sort()) {
    if (isForbiddenConfigKey(key)) continue;
    const value = snapshot[key];
    if (!Schema.is(Schema.String)(value)) continue;
    clean[key] = scrubConfigValue(key, value);
  }
  return clean;
}

function configSnapshotHash(snapshot: Readonly<Record<string, string>>): string {
  const canonical = Object.keys(snapshot)
    .sort()
    .map((key) => [key, snapshot[key] ?? ""] as const);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function diffConfigSnapshots(
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): ConfigKeyChange[] {
  const keys = [...new Set([...Object.keys(previous), ...Object.keys(next)])].sort();
  const changes: ConfigKeyChange[] = [];
  for (const key of keys) {
    const before = previous[key] ?? null;
    const after = next[key] ?? null;
    if (before === after) continue;
    changes.push({ key, before, after });
  }
  return changes;
}

/**
 * Secret-safe deterministic snapshot diff: forbidden keys are stripped, values
 * are redacted, keys are sorted, and the SHA-256 hash is computed over the
 * canonical sorted [key, value] pairs.
 */
export function computeConfigEpochDiff(
  previous: Readonly<Record<string, string>>,
  current: Readonly<Record<string, string>>,
): ConfigEpochDiff {
  const previousClean = sanitizeConfigSnapshot(previous);
  const currentClean = sanitizeConfigSnapshot(current);
  const diff = diffConfigSnapshots(previousClean, currentClean);
  return {
    configHash: configSnapshotHash(currentClean),
    changedKeys: diff.map((change) => change.key),
    diff,
    snapshot: currentClean,
  };
}

/** Decode one persisted `config_epoch:*` metadata row (null on malformed JSON). */
function parseConfigEpochRecord(raw: string): ConfigEpochRecord | null {
  try {
    const parsed = Schema.decodeUnknownSync(ConfigEpochRecordJsonSchema)(raw);
    if (!isValidTimestamp(parsed.startedAtMs)) return null;
    const snapshot = sanitizeConfigSnapshot(parsed.snapshot);
    const diff = parsed.diff
      .filter((change) => !isForbiddenConfigKey(change.key))
      .map((change) => ({
        key: change.key,
        before: scrubNullableConfigValue(change.key, change.before),
        after: scrubNullableConfigValue(change.key, change.after),
      }));
    return {
      epochId: parsed.epochId,
      configHash: parsed.configHash,
      parentEpochId: parsed.parentEpochId,
      startedAtMs: parsed.startedAtMs,
      changedKeys: diff.map((change) => change.key),
      diff,
      prismVersion: parsed.prismVersion,
      snapshot,
    };
  } catch {
    return null;
  }
}

function sortConfigEpochs(records: ConfigEpochRecord[]): ConfigEpochRecord[] {
  return records.sort((left, right) =>
    left.startedAtMs === right.startedAtMs
      ? left.epochId.localeCompare(right.epochId)
      : left.startedAtMs - right.startedAtMs,
  );
}

function readConfigEpochsStrict(
  db: Pick<DbApi, "getMetadataByPrefix">,
): Effect.Effect<ReadonlyArray<ConfigEpochRecord>, Error> {
  return db.getMetadataByPrefix(CONFIG_EPOCH_METADATA_PREFIX).pipe(
    Effect.map((rows) => {
      const records: ConfigEpochRecord[] = [];
      for (const [key, raw] of rows) {
        if (!key.startsWith(CONFIG_EPOCH_METADATA_PREFIX)) continue;
        const parsed = parseConfigEpochRecord(raw);
        if (parsed !== null) records.push(parsed);
      }
      return sortConfigEpochs(records);
    }),
  );
}

/** Recorded config epochs, oldest first. Fail-open to an empty list. */
export function readConfigEpochs(
  db: Pick<DbApi, "getMetadataByPrefix">,
): Effect.Effect<ReadonlyArray<ConfigEpochRecord>, never> {
  return readConfigEpochsStrict(db).pipe(
    Effect.catch(() => Effect.succeed<ReadonlyArray<ConfigEpochRecord>>([])),
  );
}

function currentNonSecretConfigSnapshot(
  loadToml?: () => ReturnType<typeof loadConfigTomlValues>,
): Record<string, string> | null {
  let loaded: ReturnType<typeof loadConfigTomlValues>;
  try {
    loaded = loadToml === undefined ? loadConfigTomlValues(getPrismConfigDir()) : loadToml();
  } catch {
    return null;
  }
  if (loaded.parseError !== null) return null;
  return buildNonSecretConfigSnapshot([process.env, Object.fromEntries(loaded.values)]);
}

function pruneConfigEpochs(
  db: Pick<DbApi, "deleteMetadata">,
  records: ReadonlyArray<ConfigEpochRecord>,
): Effect.Effect<void, never> {
  const sorted = sortConfigEpochs([...records]);
  if (sorted.length <= CONFIG_EPOCH_MAX_RECORDS) return Effect.void;
  const excess = sorted.length - CONFIG_EPOCH_MAX_RECORDS;
  return Effect.forEach(
    sorted.slice(0, excess),
    (record) =>
      db
        .deleteMetadata(`${CONFIG_EPOCH_METADATA_PREFIX}${record.epochId}`)
        .pipe(Effect.catch(() => Effect.void)),
    { discard: true },
  );
}

export interface RecordConfigEpochInput {
  readonly db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata">;
  readonly snapshot?: Readonly<Record<string, string>> | undefined;
  /**
   * Optional config.toml loader override (defaults to the active config dir).
   * A throw or parse error marks the snapshot unavailable and skips the write.
   */
  readonly loadConfigToml?: (() => ReturnType<typeof loadConfigTomlValues>) | undefined;
  readonly prismVersion?: string | undefined;
  readonly now?: number | undefined;
}

function buildConfigEpochRecord(input: {
  readonly latest: ConfigEpochRecord | null;
  readonly diff: ConfigEpochDiff;
  readonly now: number;
  readonly prismVersion: string;
}): ConfigEpochRecord {
  return {
    epochId: `${input.now}-${input.diff.configHash.slice(0, 8)}`,
    configHash: input.diff.configHash,
    parentEpochId: input.latest?.epochId ?? null,
    startedAtMs: input.now,
    changedKeys: input.diff.changedKeys,
    diff: input.diff.diff,
    prismVersion: input.prismVersion,
    snapshot: input.diff.snapshot,
  };
}

/**
 * Write a `config_epoch:<startedAtMs>-<shortHash>` metadata record only when
 * the non-secret config hash changed vs the latest persisted record. Identical
 * restarts write nothing; a metadata failure fails open to null.
 */
export function recordConfigEpoch(
  input: RecordConfigEpochInput,
): Effect.Effect<ConfigEpochRecord | null, never> {
  return Effect.gen(function* () {
    // Read failures propagate to the outer catch so a transient metadata error
    // never degrades to `existing = []` and writes a spurious root epoch.
    const existing = yield* readConfigEpochsStrict(input.db);
    const latest = existing.at(-1) ?? null;
    const currentSnapshot = input.snapshot ?? currentNonSecretConfigSnapshot(input.loadConfigToml);
    if (currentSnapshot === null) return null;
    const diff = computeConfigEpochDiff(latest?.snapshot ?? {}, currentSnapshot);
    if (latest !== null && latest.configHash === diff.configHash) return null;
    const record = buildConfigEpochRecord({
      latest,
      diff,
      now: normalizeTimestamp(input.now),
      prismVersion: input.prismVersion ?? getCurrentVersion(),
    });
    yield* input.db.setMetadata(
      `${CONFIG_EPOCH_METADATA_PREFIX}${record.epochId}`,
      JSON.stringify(record),
    );
    yield* pruneConfigEpochs(input.db, [...existing, record]);
    return record;
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

// ─── Read-only epoch attribution ────────────────────────────────────────────

export interface EpochAttributionPositionRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly openedAtMs: number;
  readonly closedAtMs: number | null;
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

/**
 * Per-exit-tag breakdown. `count` covers ALL closes tagged with this exit;
 * `wins`, `netPnlUsd` and `feesUsd` are priced-only (`realized_pnl_usd`
 * non-null and finite), so a tag with only unpriced closes reports
 * `netPnlUsd: null` and `feesUsd: 0`.
 */
export interface ExitTagBreakdownEntry {
  readonly tag: string;
  readonly count: number;
  readonly wins: number;
  readonly netPnlUsd: number | null;
  readonly feesUsd: number;
}

/**
 * Repeat-loser pool summary. `closedCount` covers ALL closes on the pool;
 * `losingCloses`, `netPnlUsd`, `losingPnlUsd` and `feesUsd` are priced-only.
 */
export interface RepeatLoserPoolEntry {
  readonly poolAddress: string;
  readonly losingCloses: number;
  readonly closedCount: number;
  readonly netPnlUsd: number;
  readonly losingPnlUsd: number;
  readonly feesUsd: number;
}

/**
 * Epoch attribution metrics over closed positions in one half-open window.
 * `closedCount`, `pricedCount` and `unpricedCount` cover ALL closes in the
 * window; `wins`, `winRatePct`, `netPnlUsd`, `grossFeesUsd`, `priceIlDragUsd`
 * and `feeRetentionPct` are computed over PRICED closes only
 * (`realized_pnl_usd` non-null and finite). A window with no priced closes
 * reports `null` for every monetary metric (rendered `n/a`, never `$0.00`).
 */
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
  readonly prismVersion: string;
  readonly parentEpochId: string | null;
  readonly configHash: string;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly changedKeys: ReadonlyArray<string>;
  readonly diff: ReadonlyArray<ConfigKeyChange>;
}

export interface EpochAttributionReport {
  readonly generatedAtMs: number;
  readonly deployEpochs: ReadonlyArray<DeployEpochAttribution>;
  readonly configEpochs: ReadonlyArray<ConfigEpochAttribution>;
  readonly note: string;
}

interface EpochAttributionRowsData {
  readonly deployEpochs: ReadonlyArray<DeployEpochMarker>;
  readonly configEpochs: ReadonlyArray<ConfigEpochRecord>;
  readonly positions: ReadonlyArray<EpochAttributionPositionRow>;
  readonly auditRows: ReadonlyArray<EpochAttributionAuditRow>;
}

export interface EpochAttributionRowsInput extends EpochAttributionRowsData {
  readonly kind: "rows";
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
  readonly positionId: string;
  readonly poolAddress: string;
  readonly closedAtMs: number;
  readonly realizedPnlUsd: number | null;
  readonly feesUsd: number;
}

interface TagAccumulator {
  count: number;
  wins: number;
  netPnlUsd: number | null;
  feesUsd: number;
}

interface PoolAccumulator {
  closedCount: number;
  losingCloses: number;
  netPnlUsd: number;
  losingPnlUsd: number;
  feesUsd: number;
}

interface EpochAccumulator {
  closedCount: number;
  pricedCount: number;
  wins: number;
  netPnlUsd: number | null;
  grossFeesUsd: number;
  readonly tags: Map<string, TagAccumulator>;
  readonly pools: Map<string, PoolAccumulator>;
}

function finiteNumberOrNull(value: number | null): number | null {
  return value !== null && Number.isFinite(value) ? value : null;
}

function finiteNumberOrZero(value: number | null | undefined): number {
  return value !== null && value !== undefined && Number.isFinite(value) ? value : 0;
}

function toClosedPositions(
  positions: ReadonlyArray<EpochAttributionPositionRow>,
): ClosedPositionRow[] {
  const closed: ClosedPositionRow[] = [];
  for (const position of positions) {
    if (position.closedAtMs === null || !Number.isFinite(position.closedAtMs)) continue;
    closed.push({
      positionId: position.positionId,
      poolAddress: position.poolAddress,
      closedAtMs: position.closedAtMs,
      realizedPnlUsd: finiteNumberOrNull(position.realizedPnlUsd),
      feesUsd: finiteNumberOrZero(position.cumulativeFeesClaimedUsd),
    });
  }
  return closed;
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
      tag: scrubCompanionText(exitReasonTag(row.reasoning)).replace(WSS_URL_PATTERN, "[url]"),
      executed: row.executed,
      timestamp: row.timestamp,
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
    grossFeesUsd: 0,
    tags: new Map(),
    pools: new Map(),
  };
}

function tagAccumulatorFor(acc: EpochAccumulator, tag: string): TagAccumulator {
  const existing = acc.tags.get(tag);
  if (existing !== undefined) return existing;
  const created: TagAccumulator = { count: 0, wins: 0, netPnlUsd: null, feesUsd: 0 };
  acc.tags.set(tag, created);
  return created;
}

function poolAccumulatorFor(acc: EpochAccumulator, poolAddress: string): PoolAccumulator {
  const existing = acc.pools.get(poolAddress);
  if (existing !== undefined) return existing;
  const created: PoolAccumulator = {
    closedCount: 0,
    losingCloses: 0,
    netPnlUsd: 0,
    losingPnlUsd: 0,
    feesUsd: 0,
  };
  acc.pools.set(poolAddress, created);
  return created;
}

function accumulateClosedPosition(
  acc: EpochAccumulator,
  position: ClosedPositionRow,
  tagIndex: ReadonlyMap<string, string>,
): void {
  acc.closedCount += 1;
  const tag = tagIndex.get(position.positionId) ?? "unknown";
  const tagAcc = tagAccumulatorFor(acc, tag);
  tagAcc.count += 1;
  const poolAcc = poolAccumulatorFor(acc, position.poolAddress);
  poolAcc.closedCount += 1;
  const pnl = position.realizedPnlUsd;
  if (pnl === null) return;
  acc.pricedCount += 1;
  acc.netPnlUsd = (acc.netPnlUsd ?? 0) + pnl;
  acc.grossFeesUsd += position.feesUsd;
  if (pnl > 0) {
    acc.wins += 1;
    tagAcc.wins += 1;
  }
  tagAcc.netPnlUsd = (tagAcc.netPnlUsd ?? 0) + pnl;
  tagAcc.feesUsd += position.feesUsd;
  poolAcc.netPnlUsd += pnl;
  poolAcc.feesUsd += position.feesUsd;
  if (pnl < 0) {
    poolAcc.losingCloses += 1;
    poolAcc.losingPnlUsd += pnl;
  }
}

function exitTagBreakdownOf(acc: EpochAccumulator): ExitTagBreakdownEntry[] {
  return [...acc.tags.entries()]
    .map(([tag, entry]) => ({
      tag,
      count: entry.count,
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
      closedCount: entry.closedCount,
      netPnlUsd: entry.netPnlUsd,
      losingPnlUsd: entry.losingPnlUsd,
      feesUsd: entry.feesUsd,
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
    !hasPriced || netPnlUsd === null || grossFeesUsd === null || grossFeesUsd <= 0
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
  records: ReadonlyArray<ConfigEpochRecord>,
  positions: ReadonlyArray<ClosedPositionRow>,
  tagIndex: ReadonlyMap<string, string>,
): ConfigEpochAttribution[] {
  const sorted = sortConfigEpochs(records.filter((record) => isValidTimestamp(record.startedAtMs)));
  return sorted.map((record, index) => {
    const endMs = sorted[index + 1]?.startedAtMs ?? null;
    return {
      epochId: record.epochId,
      epochIndex: index + 1,
      prismVersion: record.prismVersion,
      parentEpochId: record.parentEpochId,
      configHash: record.configHash,
      startedAtMs: record.startedAtMs,
      endedAtMs: endMs,
      changedKeys: record.changedKeys,
      diff: record.diff,
      ...aggregateWindow(positions, tagIndex, record.startedAtMs, endMs),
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
  let isFile = false;
  try {
    isFile = statSync(dbPath).isFile();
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
  if (!isFile) {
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

function readMetadataRows(db: Database, prefix: string): Map<string, string> {
  const rows = new Map<string, string>();
  if (
    !tableExists(db, "metadata") ||
    !hasColumn(db, "metadata", "key") ||
    !hasColumn(db, "metadata", "value")
  ) {
    return rows;
  }
  const upperBound =
    prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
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

function parseConfigEpochsFromRows(rows: ReadonlyMap<string, string>): ConfigEpochRecord[] {
  const records: ConfigEpochRecord[] = [];
  for (const [key, raw] of rows) {
    if (!key.startsWith(CONFIG_EPOCH_METADATA_PREFIX)) continue;
    const parsed = parseConfigEpochRecord(raw);
    if (parsed !== null) records.push(parsed);
  }
  return records;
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
  readonly timestamp: number | null;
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
        ${hasTimestamp ? "timestamp" : "NULL"} AS timestamp,
        ${closed.expr} AS closed_at,
        ${columnExpr(db, "positions", "realized_pnl_usd")} AS realized_pnl_usd,
        ${columnExpr(db, "positions", "cumulative_fees_claimed_usd")} AS cumulative_fees_claimed_usd
      FROM positions
      WHERE ${closed.condition}
      ORDER BY ${orderBy}`;
  // SAFETY: the SELECT list is fixed and matches PositionSqlRow field-for-field (or NULL literals).
  const rows = db.query(sql).all() as PositionSqlRow[];
  return rows.map((row) => ({
    positionId: row.position_id ?? "",
    poolAddress: row.pool_address ?? "",
    openedAtMs: finiteNumberOrZero(row.timestamp),
    closedAtMs: finiteNumberOrNull(row.closed_at),
    realizedPnlUsd: finiteNumberOrNull(row.realized_pnl_usd),
    cumulativeFeesClaimedUsd: finiteNumberOrZero(row.cumulative_fees_claimed_usd),
  }));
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
  positionIds: ReadonlyArray<string>,
): EpochAttributionAuditRow[] {
  const uniqueIds = [...new Set(positionIds)].filter((id) => id.length > 0);
  if (uniqueIds.length === 0) return [];
  if (
    !tableExists(db, "audit") ||
    !hasColumn(db, "audit", "action") ||
    !hasColumn(db, "audit", "position_id")
  ) {
    return [];
  }
  const reasoningExpr = columnExpr(db, "audit", "reasoning");
  const timestampExpr = columnExpr(db, "audit", "timestamp");
  const executedExpr = columnExpr(db, "audit", "executed");
  const rows: AuditSqlRow[] = [];
  for (let offset = 0; offset < uniqueIds.length; offset += AUDIT_POSITION_ID_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(offset, offset + AUDIT_POSITION_ID_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const sql = `SELECT position_id AS position_id,
          action AS action,
          ${reasoningExpr} AS reasoning,
          ${timestampExpr} AS timestamp,
          ${executedExpr} AS executed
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

function readEpochAttributionRows(dbPath: string): EpochAttributionRowsData {
  const db = openReadonlyDatabase(dbPath);
  try {
    const deployEpochs = parseDeployEpochsFromRows(
      readMetadataRows(db, DEPLOY_EPOCH_METADATA_PREFIX),
    );
    const configEpochs = parseConfigEpochsFromRows(
      readMetadataRows(db, CONFIG_EPOCH_METADATA_PREFIX),
    );
    const positions = readAttributionPositions(db);
    const auditRows =
      deployEpochs.length === 0 && configEpochs.length === 0
        ? []
        : readAttributionAuditRows(
            db,
            positions.map((position) => position.positionId).filter((id) => id.length > 0),
          );
    return { deployEpochs, configEpochs, positions, auditRows };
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
  let rows: EpochAttributionRowsData;
  switch (input.kind) {
    case "sqlite":
      rows = readEpochAttributionRows(input.dbPath);
      break;
    case "rows":
      rows = input;
      break;
  }
  const positions = toClosedPositions(rows.positions);
  const tagIndex = buildExitTagIndex(rows.auditRows);
  return {
    generatedAtMs: normalizeTimestamp(input.generatedAtMs),
    deployEpochs: attributeDeployEpochs(rows.deployEpochs, positions, tagIndex),
    configEpochs: attributeConfigEpochs(rows.configEpochs, positions, tagIndex),
    note: EPOCH_ATTRIBUTION_NOTE,
  };
}

function formatUsd(value: number | null): string {
  if (value === null) return "n/a";
  const sign = value < 0 ? "-" : "";
  return `${sign}$${Math.abs(value).toFixed(2)}`;
}

function formatPct(value: number | null, digits = 1): string {
  return value === null ? "n/a" : `${value.toFixed(digits)}%`;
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
      `${entry.tag}: ${entry.count} (${entry.wins}W, net ${formatUsd(entry.netPnlUsd)}, fees ${formatUsd(entry.feesUsd)})`,
  );
  const losers = metrics.repeatLoserPools.map(
    (pool) =>
      `${pool.poolAddress}: ${pool.losingCloses} losing closes, net ${formatUsd(pool.netPnlUsd)}, fees ${formatUsd(pool.feesUsd)}`,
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
  const changes = epoch.diff.map(
    (change) => `${change.key}: ${formatValue(change.before)} -> ${formatValue(change.after)}`,
  );
  return [
    `  ${epoch.epochIndex}. ${epoch.epochId} [hash ${epoch.configHash.slice(0, 12)}, parent ${epoch.parentEpochId ?? "none"}, v${epoch.prismVersion}] ${formatTimestamp(epoch.startedAtMs)} -> ${formatTimestamp(epoch.endedAtMs)}`,
    `     changed keys: ${changes.length > 0 ? changes.join("; ") : "none"}`,
    ...renderMetricsLines(epoch, "     "),
  ];
}

/** Crisp deterministic text rendering beside the JSON report. */
export function renderEpochAttributionReport(report: EpochAttributionReport): string {
  const lines: string[] = [
    `Epoch attribution report (generated ${formatTimestamp(report.generatedAtMs)})`,
    `  deploy epochs: ${report.deployEpochs.length} | config epochs: ${report.configEpochs.length}`,
  ];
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
