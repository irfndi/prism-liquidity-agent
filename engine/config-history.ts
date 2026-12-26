/**
 * Strategy/config change journal stored as JSON rows in the existing
 * `metadata` table (`config_history:<id>`).
 *
 * Every event captures WHEN a non-secret strategy/risk/tuning key changed,
 * WHAT changed (key + redacted values), which Prism version was running, and
 * which config-version marker the files carried. Events from CLI mutations
 * are recorded as pending (`appliedAt: null`) until an engine boot or
 * hot-reload confirms the snapshot is live — so portfolio attribution never
 * credits a config change before the daemon actually loaded it.
 *
 * Fail-open: history is diagnostic/analytics data; a read/write failure never
 * blocks config changes or engine startup.
 */
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { DbApi } from "./contracts/db.js";
import { DB_CONFIG_PREFIX } from "./db-config.js";
import {
  INTENTIONAL_EMPTY_KEYS,
  PROCESS_ENV_AT_STARTUP,
  loadConfigTomlValues,
  parseDotEnvText,
  readConfigFile,
  redactConfigValue,
} from "./config-toml.js";
import { KNOWN_CONFIG_KEYS, isEnvOnlyConfigKey, isSecretConfigKey } from "./config/fields.js";
import { loadPrismTomlLayer } from "./config/prism-toml.js";
import { inspectConfigVersion } from "./config/version-status.js";
import { getPrismConfigDir } from "./paths.js";
import { getCurrentVersion } from "./version.js";

const CONFIG_HISTORY_METADATA_PREFIX = "config_history:";
const CONFIG_HISTORY_MAX_EVENTS = 200;

export type ConfigHistorySource =
  | "baseline"
  | "startup"
  | "manual-edit"
  | "prism-update"
  | "config-version"
  | "profile-install"
  | "config-set"
  | "config-unset"
  | "config-migrate"
  | "hot-reload";

export interface ConfigHistoryChange {
  readonly key: string;
  readonly from: string | null;
  readonly to: string | null;
}

export interface ConfigHistoryEvent {
  readonly id: string;
  readonly timestamp: number;
  /** When the engine actually loaded this snapshot; null while pending restart. */
  readonly appliedAt: number | null;
  readonly prismVersion: string;
  readonly configVersion: number;
  readonly configHash: string;
  readonly source: string;
  readonly label: string | null;
  readonly changes: ReadonlyArray<ConfigHistoryChange>;
  readonly snapshot: Readonly<Record<string, string>>;
}

const ConfigHistoryChangeSchema = Schema.Struct({
  key: Schema.String,
  from: Schema.NullOr(Schema.String),
  to: Schema.NullOr(Schema.String),
});

const ConfigHistoryEventJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    id: Schema.String,
    timestamp: Schema.Number,
    appliedAt: Schema.NullOr(Schema.Number),
    prismVersion: Schema.String,
    configVersion: Schema.Number,
    configHash: Schema.String,
    source: Schema.String,
    label: Schema.NullOr(Schema.String),
    changes: Schema.Array(ConfigHistoryChangeSchema),
    snapshot: Schema.Record(Schema.String, Schema.String),
  }),
);

interface ConfigSnapshotLayers {
  readonly rawEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly dotEnv?: ReadonlyMap<string, string> | undefined;
  readonly toml?: ReadonlyMap<string, string> | undefined;
  readonly db?: ReadonlyMap<string, string> | undefined;
  readonly prismToml?: ReadonlyMap<string, string> | undefined;
  readonly preset?: ReadonlyMap<string, string> | undefined;
}

function isSetValue(key: string, value: string | undefined): value is string {
  return value !== undefined && (value !== "" || INTENTIONAL_EMPTY_KEYS.has(key));
}

// oxlint-disable-next-line complexity -- ordered layer precedence with empty-string-as-unset rules.
function layerValue(
  key: string,
  layers: ConfigSnapshotLayers,
): { readonly value: string; readonly layer: string } | null {
  const prism = layers.prismToml?.get(key);
  if (isSetValue(key, prism)) return { value: prism, layer: "toml" };
  const preset = layers.preset?.get(key);
  if (isSetValue(key, preset) && !isSetValue(key, prism)) {
    return { value: preset, layer: "preset" };
  }
  const raw = layers.rawEnv?.[key];
  if (isSetValue(key, raw)) return { value: raw, layer: "env" };
  const dotEnv = layers.dotEnv?.get(key);
  if (isSetValue(key, dotEnv)) return { value: dotEnv, layer: ".env" };
  const toml = layers.toml?.get(key);
  if (isSetValue(key, toml)) return { value: toml, layer: "config.toml" };
  const db = layers.db?.get(key);
  if (isSetValue(key, db)) return { value: db, layer: "db" };
  return null;
}

/**
 * Canonical, non-secret effective strategy/config snapshot. Secret/env-only
 * keys and URL overrides are excluded by construction; values are passed
 * through `redactConfigValue` as defense-in-depth against credential-looking
 * strings in ordinary keys.
 */
function buildConfigSnapshot(layers: ConfigSnapshotLayers) {
  const entries: Array<[string, string]> = [];
  for (const key of KNOWN_CONFIG_KEYS) {
    if (isSecretConfigKey(key) || isEnvOnlyConfigKey(key)) continue;
    const resolved = layerValue(key, layers);
    if (resolved === null) continue;
    entries.push([key, redactConfigValue(key, resolved.value)]);
  }
  return Object.fromEntries(entries);
}

function configSnapshotHash(snapshot: Readonly<Record<string, string>>): string {
  const canonical = Object.keys(snapshot)
    .sort()
    .map((key) => [key, snapshot[key]] as const);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

function diffConfigSnapshots(
  previous: Readonly<Record<string, string>>,
  next: Readonly<Record<string, string>>,
): ConfigHistoryChange[] {
  const keys = new Set<string>([...Object.keys(previous), ...Object.keys(next)]);
  const changes: ConfigHistoryChange[] = [];
  for (const key of [...keys].sort()) {
    const before = previous[key] ?? null;
    const after = next[key] ?? null;
    if (before === after) continue;
    changes.push({ key, from: before, to: after });
  }
  return changes;
}

function parseConfigHistoryEvent(raw: string): ConfigHistoryEvent | null {
  try {
    return Schema.decodeUnknownSync(ConfigHistoryEventJsonSchema)(raw);
  } catch {
    return null;
  }
}

function historyStorageKey(eventId: string): string {
  return `${CONFIG_HISTORY_METADATA_PREFIX}${eventId}`;
}

function sortStoredEvents(stored: StoredHistoryEvent[]): void {
  stored.sort((left, right) =>
    left.event.timestamp === right.event.timestamp
      ? left.event.id.localeCompare(right.event.id)
      : left.event.timestamp - right.event.timestamp,
  );
}

/** Read recorded config history (oldest first), fail-open to an empty list. */
export function readConfigHistory(
  db: Pick<DbApi, "getMetadataByPrefix">,
  opts: { readonly limit?: number | undefined } = {},
): Effect.Effect<ReadonlyArray<ConfigHistoryEvent>, never> {
  return db.getMetadataByPrefix(CONFIG_HISTORY_METADATA_PREFIX).pipe(
    Effect.map((rows) => {
      const events: ConfigHistoryEvent[] = [];
      for (const raw of rows.values()) {
        const parsed = parseConfigHistoryEvent(raw);
        if (parsed !== null) events.push(parsed);
      }
      events.sort((left, right) =>
        left.timestamp === right.timestamp
          ? left.id.localeCompare(right.id)
          : left.timestamp - right.timestamp,
      );
      const limit = opts.limit;
      if (limit === undefined || limit < 0) return events;
      return limit === 0 ? [] : events.slice(-limit);
    }),
    Effect.catch(() => Effect.succeed<ReadonlyArray<ConfigHistoryEvent>>([])),
  );
}

interface FileLayers {
  readonly dotEnv: ReadonlyMap<string, string>;
  readonly toml: ReadonlyMap<string, string>;
  readonly prismToml: ReadonlyMap<string, string>;
  readonly preset: ReadonlyMap<string, string>;
}

function readFileLayers(configDir: string, envPath: string): FileLayers {
  const envRead = readConfigFile(envPath);
  const dotEnv =
    envRead.kind === "text" ? parseDotEnvText(envRead.text) : new Map<string, string>();
  const toml = loadConfigTomlValues(configDir).values;
  const prismLayer = loadPrismTomlLayer(configDir);
  const prismToml =
    prismLayer.parseError === null ? prismLayer.explicit : new Map<string, string>();
  const preset = prismLayer.parseError === null ? prismLayer.preset : new Map<string, string>();
  return { dotEnv, toml, prismToml, preset };
}

function dbConfigMap(rows: ReadonlyMap<string, string>): Map<string, string> {
  const map = new Map<string, string>();
  for (const [key, value] of rows) {
    if (!key.startsWith(DB_CONFIG_PREFIX)) continue;
    map.set(key.slice(DB_CONFIG_PREFIX.length), value);
  }
  return map;
}

export interface RecordConfigHistoryInput {
  readonly db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata">;
  readonly source: ConfigHistorySource;
  readonly label?: string | null | undefined;
  readonly configDir?: string | undefined;
  readonly envPath?: string | undefined;
  readonly now?: number | undefined;
  readonly prismVersion?: string | undefined;
  readonly configVersion?: number | undefined;
}

interface StoredHistoryEvent {
  readonly event: ConfigHistoryEvent;
  readonly storageKey: string;
}

interface HistoryContext {
  readonly configDir: string;
  readonly envPath: string;
  readonly now: number;
  readonly prismVersion: string;
  readonly configVersion: number;
}

interface SnapshotState {
  readonly snapshot: Readonly<Record<string, string>>;
  readonly hash: string;
}

function readStoredHistory(
  db: RecordConfigHistoryInput["db"],
): Effect.Effect<ReadonlyArray<StoredHistoryEvent>, Error> {
  return db.getMetadataByPrefix(CONFIG_HISTORY_METADATA_PREFIX).pipe(
    Effect.map((rows) => {
      const stored: StoredHistoryEvent[] = [];
      for (const [key, raw] of rows) {
        const event = parseConfigHistoryEvent(raw);
        if (event !== null) stored.push({ event, storageKey: key });
      }
      sortStoredEvents(stored);
      return stored;
    }),
  );
}

function writeStoredEvent(
  db: RecordConfigHistoryInput["db"],
  event: ConfigHistoryEvent,
): Effect.Effect<ConfigHistoryEvent, Error> {
  return db
    .setMetadata(historyStorageKey(event.id), JSON.stringify(event))
    .pipe(Effect.map(() => event));
}

interface NewEventInput {
  readonly source: ConfigHistorySource;
  readonly label: string | null;
  readonly appliedAt: number | null;
  readonly changes: ReadonlyArray<ConfigHistoryChange>;
  readonly next: SnapshotState & { readonly prismVersion: string; readonly configVersion: number };
  readonly now: number;
}

function newHistoryEvent(input: NewEventInput): ConfigHistoryEvent {
  return {
    id: `${input.now}-${randomUUID().slice(0, 8)}`,
    timestamp: input.now,
    appliedAt: input.appliedAt,
    prismVersion: input.next.prismVersion,
    configVersion: input.next.configVersion,
    configHash: input.next.hash,
    source: input.source,
    label: input.label,
    changes: input.changes,
    snapshot: input.next.snapshot,
  };
}

function baselineEvent(next: NewEventInput["next"], now: number): ConfigHistoryEvent {
  return newHistoryEvent({
    source: "baseline",
    label: "initial config snapshot",
    appliedAt: now,
    changes: diffConfigSnapshots({}, next.snapshot),
    next,
    now,
  });
}

type StartupTransition =
  | { readonly kind: "none" }
  | { readonly kind: "apply-pending"; readonly event: ConfigHistoryEvent }
  | { readonly kind: "new"; readonly event: ConfigHistoryEvent };

function sameSnapshotAsLatest(previous: ConfigHistoryEvent, next: NewEventInput["next"]): boolean {
  return (
    previous.configHash === next.hash &&
    previous.prismVersion === next.prismVersion &&
    previous.configVersion === next.configVersion
  );
}

function sameHashTransition(
  previous: ConfigHistoryEvent,
  next: NewEventInput["next"],
  now: number,
): StartupTransition {
  const versionChanged = previous.prismVersion !== next.prismVersion;
  const configVersionChanged = previous.configVersion !== next.configVersion;
  const source: ConfigHistorySource = versionChanged
    ? "prism-update"
    : configVersionChanged
      ? "config-version"
      : "startup";
  const label = versionChanged
    ? `${previous.prismVersion} -> ${next.prismVersion}`
    : configVersionChanged
      ? `config v${previous.configVersion} -> v${next.configVersion}`
      : null;
  return {
    kind: "new",
    event: newHistoryEvent({ source, label, appliedAt: now, changes: [], next, now }),
  };
}

function hashChangedTransition(
  previous: ConfigHistoryEvent,
  next: NewEventInput["next"],
  now: number,
): StartupTransition {
  const versionNote =
    previous.prismVersion !== next.prismVersion
      ? `prism ${previous.prismVersion} -> ${next.prismVersion}`
      : null;
  return {
    kind: "new",
    event: newHistoryEvent({
      source: "manual-edit",
      label: versionNote,
      appliedAt: now,
      changes: diffConfigSnapshots(previous.snapshot, next.snapshot),
      next,
      now,
    }),
  };
}

function resolveStartupTransition(
  latest: StoredHistoryEvent | undefined,
  next: NewEventInput["next"],
  now: number,
): StartupTransition {
  if (latest === undefined) {
    return { kind: "new", event: baselineEvent(next, now) };
  }
  const previous = latest.event;
  if (sameSnapshotAsLatest(previous, next)) {
    return previous.appliedAt === null
      ? { kind: "apply-pending", event: { ...previous, appliedAt: now } }
      : { kind: "none" };
  }
  return previous.configHash === next.hash
    ? sameHashTransition(previous, next, now)
    : hashChangedTransition(previous, next, now);
}

function resolveHistoryContext(input: RecordConfigHistoryInput): HistoryContext {
  const configDir = input.configDir ?? getPrismConfigDir();
  return {
    configDir,
    envPath: input.envPath ?? join(configDir, ".env"),
    now: input.now ?? Date.now(),
    prismVersion: input.prismVersion ?? getCurrentVersion(),
    configVersion: input.configVersion ?? inspectConfigVersion(configDir).detectedVersion,
  };
}

function loadSnapshotState(
  db: RecordConfigHistoryInput["db"],
  ctx: HistoryContext,
): Effect.Effect<SnapshotState, Error> {
  return db.getMetadataByPrefix(DB_CONFIG_PREFIX).pipe(
    Effect.catch(() => Effect.succeed(new Map<string, string>())),
    Effect.map((rows) => {
      const files = readFileLayers(ctx.configDir, ctx.envPath);
      const snapshot = buildConfigSnapshot({
        rawEnv: PROCESS_ENV_AT_STARTUP,
        dotEnv: files.dotEnv,
        toml: files.toml,
        db: dbConfigMap(rows),
        prismToml: files.prismToml,
        preset: files.preset,
      });
      return { snapshot, hash: configSnapshotHash(snapshot) };
    }),
  );
}

function pruneHistory(
  db: RecordConfigHistoryInput["db"],
  stored: ReadonlyArray<StoredHistoryEvent>,
  totalAfterInsert: number,
): Effect.Effect<void, never> {
  if (totalAfterInsert <= CONFIG_HISTORY_MAX_EVENTS) return Effect.void;
  const pruneCount = totalAfterInsert - CONFIG_HISTORY_MAX_EVENTS;
  return Effect.forEach(
    stored.slice(0, pruneCount),
    (old) => db.deleteMetadata(old.storageKey).pipe(Effect.catch(() => Effect.void)),
    { discard: true },
  );
}

interface PendingApplyResult {
  readonly stored: ReadonlyArray<StoredHistoryEvent>;
  readonly lastApplied: ConfigHistoryEvent | null;
}

function applyPendingEvents(
  db: RecordConfigHistoryInput["db"],
  stored: ReadonlyArray<StoredHistoryEvent>,
  now: number,
): Effect.Effect<PendingApplyResult, Error> {
  const pending = stored.filter((entry) => entry.event.appliedAt === null);
  if (pending.length === 0) return Effect.succeed({ stored, lastApplied: null });
  return Effect.gen(function* () {
    const updatedByKey = new Map<string, StoredHistoryEvent>();
    let lastApplied: ConfigHistoryEvent | null = null;
    for (const entry of pending) {
      const event: ConfigHistoryEvent = { ...entry.event, appliedAt: now };
      yield* writeStoredEvent(db, event);
      updatedByKey.set(entry.storageKey, { event, storageKey: entry.storageKey });
      lastApplied = event;
    }
    const updatedStored = stored.map((entry) => updatedByKey.get(entry.storageKey) ?? entry);
    return { stored: updatedStored, lastApplied };
  });
}

function recordStartupHistory(
  db: RecordConfigHistoryInput["db"],
  stored: ReadonlyArray<StoredHistoryEvent>,
  next: NewEventInput["next"],
  now: number,
): Effect.Effect<ConfigHistoryEvent | null, Error> {
  return Effect.gen(function* () {
    const applied = yield* applyPendingEvents(db, stored, now);
    const transition = resolveStartupTransition(applied.stored.at(-1), next, now);
    if (transition.kind === "none") return applied.lastApplied;
    return yield* writeStoredEvent(db, transition.event);
  });
}

function eventMatchesLatest(event: ConfigHistoryEvent, next: NewEventInput["next"]): boolean {
  return sameSnapshotAsLatest(event, next);
}

function recordExplicitHistory(
  input: RecordConfigHistoryInput,
  ctx: HistoryContext,
  next: NewEventInput["next"],
  stored: ReadonlyArray<StoredHistoryEvent>,
): Effect.Effect<ConfigHistoryEvent | null, Error> {
  const latest = stored.at(-1);
  if (latest !== undefined && eventMatchesLatest(latest.event, next)) {
    return Effect.succeed(null);
  }
  const event = newHistoryEvent({
    source: input.source,
    label: input.label ?? null,
    appliedAt: input.source === "hot-reload" ? ctx.now : null,
    changes: diffConfigSnapshots(latest?.event.snapshot ?? {}, next.snapshot),
    next,
    now: ctx.now,
  });
  return Effect.gen(function* () {
    const written = yield* writeStoredEvent(input.db, event);
    yield* pruneHistory(input.db, stored, stored.length + 1);
    return written;
  });
}

/**
 * Record a config-history event when the effective non-secret config snapshot
 * (or Prism/config version) differs from the latest recorded event. CLI
 * mutations pass their explicit source (recorded pending until applied);
 * engine startup passes `source: "startup"` to detect manual edits, version
 * upgrades, or to mark a pending CLI change as applied.
 */
export function recordConfigHistory(
  input: RecordConfigHistoryInput,
): Effect.Effect<ConfigHistoryEvent | null, never> {
  return Effect.gen(function* () {
    const ctx = resolveHistoryContext(input);
    const state = yield* loadSnapshotState(input.db, ctx);
    const stored = yield* readStoredHistory(input.db);
    const next = {
      snapshot: state.snapshot,
      hash: state.hash,
      prismVersion: ctx.prismVersion,
      configVersion: ctx.configVersion,
    };
    return input.source === "startup"
      ? yield* recordStartupHistory(input.db, stored, next, ctx.now)
      : yield* recordExplicitHistory(input, ctx, next, stored);
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}
