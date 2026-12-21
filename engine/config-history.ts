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
import { Effect } from "effect";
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
import { inspectConfigVersion } from "./config/version-status.js";
import { getPrismConfigDir } from "./paths.js";
import { getCurrentVersion } from "./version.js";

export const CONFIG_HISTORY_METADATA_PREFIX = "config_history:";
export const CONFIG_HISTORY_MAX_EVENTS = 200;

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

export interface ConfigSnapshotLayers {
  readonly rawEnv?: Readonly<Record<string, string | undefined>> | undefined;
  readonly dotEnv?: ReadonlyMap<string, string> | undefined;
  readonly toml?: ReadonlyMap<string, string> | undefined;
  readonly db?: ReadonlyMap<string, string> | undefined;
}

function isSetValue(key: string, value: string | undefined): value is string {
  return value !== undefined && (value !== "" || INTENTIONAL_EMPTY_KEYS.has(key));
}

function layerValue(
  key: string,
  layers: ConfigSnapshotLayers,
): { readonly value: string; readonly layer: string } | null {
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
export function buildConfigSnapshot(layers: ConfigSnapshotLayers): Record<string, string> {
  const snapshot: Record<string, string> = {};
  for (const key of KNOWN_CONFIG_KEYS) {
    if (isSecretConfigKey(key) || isEnvOnlyConfigKey(key)) continue;
    const resolved = layerValue(key, layers);
    if (resolved === null) continue;
    snapshot[key] = redactConfigValue(key, resolved.value);
  }
  return snapshot;
}

export function configSnapshotHash(snapshot: Readonly<Record<string, string>>): string {
  const canonical = Object.keys(snapshot)
    .sort()
    .map((key) => [key, snapshot[key]] as const);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
}

export function diffConfigSnapshots(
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
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== "string" || typeof record.configHash !== "string") return null;
  if (typeof record.timestamp !== "number" || !Number.isFinite(record.timestamp)) return null;
  const snapshot = record.snapshot;
  if (typeof snapshot !== "object" || snapshot === null) return null;
  const cleanSnapshot: Record<string, string> = {};
  for (const [key, val] of Object.entries(snapshot as Record<string, unknown>)) {
    if (typeof val === "string") cleanSnapshot[key] = val;
  }
  const changes: ConfigHistoryChange[] = [];
  if (Array.isArray(record.changes)) {
    for (const item of record.changes) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.key !== "string") continue;
      changes.push({
        key: entry.key,
        from: typeof entry.from === "string" ? entry.from : null,
        to: typeof entry.to === "string" ? entry.to : null,
      });
    }
  }
  return {
    id: record.id,
    timestamp: record.timestamp,
    appliedAt: typeof record.appliedAt === "number" ? record.appliedAt : null,
    prismVersion: typeof record.prismVersion === "string" ? record.prismVersion : "unknown",
    configVersion: typeof record.configVersion === "number" ? record.configVersion : 0,
    configHash: record.configHash,
    source: typeof record.source === "string" ? record.source : "unknown",
    label: typeof record.label === "string" ? record.label : null,
    changes,
    snapshot: cleanSnapshot,
  };
}

function historyStorageKey(eventId: string): string {
  return `${CONFIG_HISTORY_METADATA_PREFIX}${eventId}`;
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
      if (opts.limit !== undefined && opts.limit >= 0 && events.length > opts.limit) {
        return events.slice(-opts.limit);
      }
      return events;
    }),
    Effect.catch(() => Effect.succeed<ReadonlyArray<ConfigHistoryEvent>>([])),
  );
}

interface FileLayers {
  readonly dotEnv: ReadonlyMap<string, string>;
  readonly toml: ReadonlyMap<string, string>;
}

function readFileLayers(configDir: string, envPath: string): FileLayers {
  const envRead = readConfigFile(envPath);
  const dotEnv =
    envRead.kind === "text" ? parseDotEnvText(envRead.text) : new Map<string, string>();
  const toml = loadConfigTomlValues(configDir).values;
  return { dotEnv, toml };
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
      stored.sort((left, right) =>
        left.event.timestamp === right.event.timestamp
          ? left.event.id.localeCompare(right.event.id)
          : left.event.timestamp - right.event.timestamp,
      );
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

function resolveStartupTransition(
  latest: StoredHistoryEvent | undefined,
  next: {
    readonly snapshot: Readonly<Record<string, string>>;
    readonly hash: string;
    readonly prismVersion: string;
    readonly configVersion: number;
  },
  now: number,
):
  | { readonly kind: "none" }
  | { readonly kind: "apply-pending"; readonly event: ConfigHistoryEvent }
  | { readonly kind: "new"; readonly event: ConfigHistoryEvent } {
  if (latest === undefined) {
    return {
      kind: "new",
      event: {
        id: `${now}-${randomUUID().slice(0, 8)}`,
        timestamp: now,
        appliedAt: now,
        prismVersion: next.prismVersion,
        configVersion: next.configVersion,
        configHash: next.hash,
        source: "baseline",
        label: "initial config snapshot",
        changes: diffConfigSnapshots({}, next.snapshot),
        snapshot: next.snapshot,
      },
    };
  }
  const previous = latest.event;
  const sameSnapshot =
    previous.configHash === next.hash &&
    previous.prismVersion === next.prismVersion &&
    previous.configVersion === next.configVersion;
  if (sameSnapshot) {
    if (previous.appliedAt !== null) return { kind: "none" };
    return {
      kind: "apply-pending",
      event: { ...previous, appliedAt: now },
    };
  }
  if (previous.configHash === next.hash) {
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
      event: {
        id: `${now}-${randomUUID().slice(0, 8)}`,
        timestamp: now,
        appliedAt: now,
        prismVersion: next.prismVersion,
        configVersion: next.configVersion,
        configHash: next.hash,
        source,
        label,
        changes: [],
        snapshot: next.snapshot,
      },
    };
  }
  const versionNote =
    previous.prismVersion !== next.prismVersion
      ? `prism ${previous.prismVersion} -> ${next.prismVersion}`
      : null;
  return {
    kind: "new",
    event: {
      id: `${now}-${randomUUID().slice(0, 8)}`,
      timestamp: now,
      appliedAt: now,
      prismVersion: next.prismVersion,
      configVersion: next.configVersion,
      configHash: next.hash,
      source: "manual-edit",
      label: versionNote,
      changes: diffConfigSnapshots(previous.snapshot, next.snapshot),
      snapshot: next.snapshot,
    },
  };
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
    const configDir = input.configDir ?? getPrismConfigDir();
    const envPath = input.envPath ?? join(configDir, ".env");
    const now = input.now ?? Date.now();
    const prismVersion = input.prismVersion ?? getCurrentVersion();
    const configVersion = input.configVersion ?? inspectConfigVersion(configDir).detectedVersion;
    const dbRows = yield* input.db
      .getMetadataByPrefix(DB_CONFIG_PREFIX)
      .pipe(Effect.catch(() => Effect.succeed(new Map<string, string>())));
    const files = readFileLayers(configDir, envPath);
    const snapshot = buildConfigSnapshot({
      rawEnv: PROCESS_ENV_AT_STARTUP,
      dotEnv: files.dotEnv,
      toml: files.toml,
      db: dbConfigMap(dbRows),
    });
    const hash = configSnapshotHash(snapshot);
    const stored = yield* readStoredHistory(input.db);
    const latest = stored.at(-1);

    if (input.source === "startup") {
      const transition = resolveStartupTransition(
        latest,
        { snapshot, hash, prismVersion, configVersion },
        now,
      );
      if (transition.kind === "none") return null;
      if (transition.kind === "apply-pending" && latest !== undefined) {
        return yield* writeStoredEvent(input.db, transition.event);
      }
      return yield* writeStoredEvent(input.db, transition.event);
    }

    if (
      latest !== undefined &&
      latest.event.configHash === hash &&
      latest.event.prismVersion === prismVersion &&
      latest.event.configVersion === configVersion
    ) {
      return null;
    }
    const event: ConfigHistoryEvent = {
      id: `${now}-${randomUUID().slice(0, 8)}`,
      timestamp: now,
      appliedAt: input.source === "hot-reload" ? now : null,
      prismVersion,
      configVersion,
      configHash: hash,
      source: input.source,
      label: input.label ?? null,
      changes: diffConfigSnapshots(latest?.event.snapshot ?? {}, snapshot),
      snapshot,
    };
    const written = yield* writeStoredEvent(input.db, event);
    const allCount = stored.length + 1;
    if (allCount > CONFIG_HISTORY_MAX_EVENTS) {
      const pruneCount = allCount - CONFIG_HISTORY_MAX_EVENTS;
      for (const old of stored.slice(0, pruneCount)) {
        yield* input.db.deleteMetadata(old.storageKey).pipe(Effect.catch(() => Effect.void));
      }
    }
    return written;
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}
