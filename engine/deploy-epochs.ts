/**
 * Deploy epochs: one recorded boundary per RELEASE IDENTITY (Prism version +
 * git sha) that the agent actually booted, persisted as JSON rows in the
 * existing `metadata` table (`deploy_epoch:<id>`).
 *
 * The config-history journal (`engine/config-history.ts`) only opens a new
 * epoch when a non-secret config value or the Prism version changes, so a
 * plain redeploy of the same build — the most common "did the last deploy hurt
 * us?" case — records nothing. This journal closes that gap: on boot, when the
 * running release identity differs from the last recorded one, a marker is
 * written. Nothing here touches trading: it is analytics only.
 *
 * Fail-open: a metadata read/write failure never blocks engine startup, and a
 * report over a DB with no markers renders an empty block with an explicit
 * note rather than inventing epochs.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { epochSampleComparableKernel } from "./blood-epoch-kernels.js";
import type { DbApi } from "./contracts/db.js";
import { getCurrentVersion } from "./version.js";

export const DEPLOY_EPOCH_METADATA_PREFIX = "deploy_epoch:";
const DEPLOY_EPOCH_MAX_MARKERS = 200;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Both epochs of a comparison must carry at least this many PRICED closes.
 * The live agent closes in the low tens per day at $20-25 tickets, so a raw
 * 1-2 trade swing is noise; five priced closes is the smallest sample where a
 * win-rate move is worth waking someone up for.
 */
const DEPLOY_EPOCH_MIN_PRICED_TRADES = 5;
/**
 * A win-rate drop of this many percentage points (absolute, e.g. 60% -> 50%)
 * flags a regression. At `DEPLOY_EPOCH_MIN_PRICED_TRADES` a 10pp move is
 * half a trade on a five-close sample and two trades on a twenty-close sample:
 * large enough to be a real posture change, small enough to still catch it.
 */
const DEPLOY_EPOCH_WINRATE_DROP_PP = 10;
/** Net PnL must ALSO fall by this share of the previous epoch to flag. */
const DEPLOY_EPOCH_PNL_DROP_RELATIVE = 0.5;
/**
 * …and by at least this many dollars. Absolute floor because a $20-ticket
 * ledger turns a single close into a five-figure percentage swing.
 */
const DEPLOY_EPOCH_PNL_DROP_MIN_USD = 5;

export const DEPLOY_EPOCH_THRESHOLDS: DeployEpochThresholds = {
  minPricedTrades: DEPLOY_EPOCH_MIN_PRICED_TRADES,
  winRateDropPp: DEPLOY_EPOCH_WINRATE_DROP_PP,
  pnlDropRelative: DEPLOY_EPOCH_PNL_DROP_RELATIVE,
  pnlDropMinUsd: DEPLOY_EPOCH_PNL_DROP_MIN_USD,
};

export interface DeployEpochThresholds {
  readonly minPricedTrades: number;
  readonly winRateDropPp: number;
  readonly pnlDropRelative: number;
  readonly pnlDropMinUsd: number;
}

export interface DeployEpochMarker {
  readonly epochId: string;
  readonly prismVersion: string;
  /**
   * Commit the running build came from; null when the checkout has no git
   * metadata (a bundle install) and nothing stamped one.
   */
  readonly gitSha: string | null;
  /**
   * Sha of the shipped bundle when the deploy stamps one. This is what keeps a
   * redeploy of the SAME version string — a held Version Packages PR, or a
   * rebuild under a frozen version — from collapsing into the previous epoch.
   */
  readonly bundleSha: string | null;
  readonly startedAtMs: number;
}

interface ReleaseIdentity {
  readonly prismVersion: string;
  readonly gitSha: string | null;
  readonly bundleSha: string | null;
}

const DeployEpochMarkerJsonSchema = Schema.fromJsonString(
  Schema.Struct({
    epochId: Schema.String,
    prismVersion: Schema.String,
    gitSha: Schema.NullOr(Schema.String),
    // Added after the first markers shipped: rows written before it stay readable.
    bundleSha: Schema.optional(Schema.NullOr(Schema.String)),
    startedAtMs: Schema.Number,
  }),
);

const GIT_SHA_ENV_KEYS = ["PRISM_GIT_SHA", "COMMIT_SHA", "GIT_SHA"] as const;
const BUNDLE_SHA_ENV_KEYS = ["PRISM_BUNDLE_SHA", "BUNDLE_SHA"] as const;
/** Short commit shas are 7+ hex; a bundle sha256 is 64. Anything else is a typo. */
const SHA_PATTERN = /^[0-9a-f]{7,64}$/iu;

function normalizeSha(raw: string | null | undefined): string | null {
  const trimmed = raw?.trim() ?? "";
  return SHA_PATTERN.test(trimmed) ? trimmed.toLowerCase() : null;
}

function stampedSha(
  env: Readonly<Record<string, string | undefined>>,
  keys: ReadonlyArray<string>,
): string | null {
  for (const key of keys) {
    const stamped = normalizeSha(env[key]);
    if (stamped !== null) return stamped;
  }
  return null;
}

function readTextFile(path: string): string | null {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

function repositoryRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..");
}

/** `.git` is a directory in a normal checkout and a `gitdir:` pointer in a worktree. */
function resolveGitDir(repoDir: string): string | null {
  const dotGit = join(repoDir, ".git");
  if (readTextFile(join(dotGit, "HEAD")) !== null) return dotGit;
  const pointer = readTextFile(dotGit);
  if (pointer === null) return null;
  const line = pointer.trim();
  if (!line.startsWith("gitdir:")) return null;
  return resolve(repoDir, line.slice("gitdir:".length).trim());
}

function shaFromPackedRefs(gitDir: string, ref: string): string | null {
  const packed = readTextFile(join(gitDir, "packed-refs"));
  if (packed === null) return null;
  for (const line of packed.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed.startsWith("#") || trimmed.startsWith("^")) continue;
    const [sha, name] = trimmed.split(" ");
    if (name === ref) return normalizeSha(sha);
  }
  return null;
}

function shaFromGitDir(gitDir: string): string | null {
  const head = readTextFile(join(gitDir, "HEAD"))?.trim();
  if (head === undefined) return null;
  if (!head.startsWith("ref:")) return normalizeSha(head);
  const ref = head.slice("ref:".length).trim();
  return normalizeSha(readTextFile(join(gitDir, ref))) ?? shaFromPackedRefs(gitDir, ref);
}

interface DetectGitShaInput {
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  readonly repoDir?: string | undefined;
}

/**
 * Commit the running build came from, or null when nothing says so. Env
 * overrides win (a packaged/deployed build stamps the sha at release time),
 * then the checkout's own `.git` (loose ref, packed-refs, detached HEAD).
 */
function detectGitSha(input: DetectGitShaInput = {}): string | null {
  const env: Readonly<Record<string, string | undefined>> = input.env ?? process.env;
  const fromEnv = stampedSha(env, GIT_SHA_ENV_KEYS);
  if (fromEnv !== null) return fromEnv;
  const gitDir = resolveGitDir(input.repoDir ?? repositoryRoot());
  return gitDir === null ? null : shaFromGitDir(gitDir);
}

/**
 * Sha of the shipped bundle, when the deploy stamps one (`PRISM_BUNDLE_SHA` /
 * `BUNDLE_SHA`). A bundle install has no `.git`, so this is the only evidence
 * that distinguishes two builds shipped under a frozen version string.
 */
function detectBundleSha(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | null {
  return stampedSha(env, BUNDLE_SHA_ENV_KEYS);
}

/**
 * A boot opens a new epoch when it runs a release identity the last marker did
 * not carry: a version bump, a different commit, or a rollback to an earlier
 * release (a rollback is a deploy too, and its outcome must be attributable).
 * An unknown sha on either side falls back to the version — otherwise a build
 * without git metadata would flap a new epoch on every boot.
 */
function shaChanged(previous: string | null, next: string | null): boolean {
  return previous !== null && next !== null && previous !== next;
}

/**
 * A boot opens a new epoch when it runs a release identity the last marker did
 * not carry: a version bump, a different commit, a different bundle, or a
 * rollback to an earlier release (a rollback is a deploy too, and its outcome
 * must be attributable). The version string is deliberately NOT the only key —
 * several builds ship under a frozen version while a Version Packages PR is
 * held, and keying on it alone would fuse them into one epoch. A sha is
 * compared only when BOTH sides know it, so a build without metadata cannot
 * flap an epoch per boot; when neither side knows any sha the version decides.
 */
function startsNewDeployEpoch(previous: DeployEpochMarker | null, next: ReleaseIdentity): boolean {
  if (previous === null) return true;
  if (previous.prismVersion !== next.prismVersion) return true;
  // A marker recorded before deploy identity was ever stamped carries no sha at
  // all: the first boot that does carry one is a real deploy, not a repeat of
  // that unknown build. Without this the null-vs-sha comparison below can never
  // open an epoch, and every later deploy stays fused into the unstamped one.
  if (previous.gitSha === null && previous.bundleSha === null) {
    return next.gitSha !== null || next.bundleSha !== null;
  }
  return shaChanged(previous.gitSha, next.gitSha) || shaChanged(previous.bundleSha, next.bundleSha);
}

/** Decode one persisted `deploy_epoch:*` metadata row (null on malformed JSON). */
export function parseDeployEpochMarker(raw: string): DeployEpochMarker | null {
  try {
    const parsed = Schema.decodeUnknownSync(DeployEpochMarkerJsonSchema)(raw);
    return {
      epochId: parsed.epochId,
      prismVersion: parsed.prismVersion,
      gitSha: parsed.gitSha,
      bundleSha: parsed.bundleSha ?? null,
      startedAtMs: parsed.startedAtMs,
    };
  } catch {
    return null;
  }
}

function sortMarkers(markers: DeployEpochMarker[]): DeployEpochMarker[] {
  return markers.sort((left, right) =>
    left.startedAtMs === right.startedAtMs
      ? left.epochId.localeCompare(right.epochId)
      : left.startedAtMs - right.startedAtMs,
  );
}

/** Recorded deploy epochs, oldest first. Fail-open to an empty list. */
export function readDeployEpochs(
  db: Pick<DbApi, "getMetadataByPrefix">,
): Effect.Effect<ReadonlyArray<DeployEpochMarker>, never> {
  return db.getMetadataByPrefix(DEPLOY_EPOCH_METADATA_PREFIX).pipe(
    Effect.map((rows) => {
      const markers: DeployEpochMarker[] = [];
      for (const raw of rows.values()) {
        const parsed = parseDeployEpochMarker(raw);
        if (parsed !== null) markers.push(parsed);
      }
      return sortMarkers(markers);
    }),
    Effect.catch(() => Effect.succeed<ReadonlyArray<DeployEpochMarker>>([])),
  );
}

export interface RecordDeployEpochInput {
  readonly db: Pick<DbApi, "getMetadataByPrefix" | "setMetadata" | "deleteMetadata">;
  readonly prismVersion?: string | undefined;
  readonly gitSha?: string | null | undefined;
  /** Shipped bundle sha; omitted = read the deploy stamp, `null` = explicitly none. */
  readonly bundleSha?: string | null | undefined;
  /**
   * Checkout whose `.git` the sha is read from when `gitSha` is not supplied
   * (defaults to this package's own root). A redistributed/embedded install can
   * point it at its release checkout.
   */
  readonly repoRoot?: string | undefined;
  readonly now?: number | undefined;
}

function pruneMarkers(
  db: RecordDeployEpochInput["db"],
  markers: ReadonlyArray<DeployEpochMarker>,
): Effect.Effect<void, never> {
  if (markers.length <= DEPLOY_EPOCH_MAX_MARKERS) return Effect.void;
  const excess = markers.length - DEPLOY_EPOCH_MAX_MARKERS;
  return Effect.forEach(
    markers.slice(0, excess),
    (marker) =>
      db
        .deleteMetadata(`${DEPLOY_EPOCH_METADATA_PREFIX}${marker.epochId}`)
        .pipe(Effect.catch(() => Effect.void)),
    { discard: true },
  );
}

/**
 * Write a deploy-epoch marker when this boot runs a release identity the last
 * marker did not, and write nothing otherwise (repeated restarts of one build
 * never split an epoch). Returns the new marker, or null when none was needed.
 */
export function recordDeployEpoch(
  input: RecordDeployEpochInput,
): Effect.Effect<DeployEpochMarker | null, never> {
  return Effect.gen(function* () {
    const identity: ReleaseIdentity = {
      prismVersion: input.prismVersion ?? getCurrentVersion(),
      // `null` means "this build has no sha" (explicit); only an omitted value asks for detection.
      gitSha: input.gitSha === undefined ? detectGitSha({ repoDir: input.repoRoot }) : input.gitSha,
      bundleSha: input.bundleSha === undefined ? detectBundleSha() : input.bundleSha,
    };
    const existing = yield* readDeployEpochs(input.db);
    if (!startsNewDeployEpoch(existing.at(-1) ?? null, identity)) return null;
    const now = input.now ?? Date.now();
    const marker: DeployEpochMarker = {
      epochId: `${now}-${randomUUID().slice(0, 8)}`,
      prismVersion: identity.prismVersion,
      gitSha: identity.gitSha,
      bundleSha: identity.bundleSha,
      startedAtMs: now,
    };
    yield* input.db.setMetadata(
      `${DEPLOY_EPOCH_METADATA_PREFIX}${marker.epochId}`,
      JSON.stringify(marker),
    );
    yield* pruneMarkers(input.db, [...existing, marker]);
    return marker;
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}

/** One closed ledger row as the epoch rollup needs it (already cohort-filtered). */
export interface DeployEpochTradeRow {
  readonly realizedPnlUsd: number | null;
  readonly openedAtMs: number;
  readonly closedAtMs: number;
  readonly depositedUsd: number;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
}

export type DeployEpochRegressionReason = "winrate-drop" | "net-pnl-drop";

export interface DeployEpochRegression {
  readonly flagged: boolean;
  readonly reasons: ReadonlyArray<DeployEpochRegressionReason>;
}

export interface EpochRegressionMetrics {
  readonly pricedTrades: number;
  readonly winRatePct: number | null;
  readonly netRealizedPnlUsd: number | null;
}

interface DeployEpochDelta {
  readonly netRealizedPnlUsd: number | null;
  readonly winRatePp: number | null;
  readonly returnPerCapitalDayUsd: number | null;
}

export interface ReportDeployEpoch {
  readonly epochId: string;
  /** 1-based deploy epoch; 0 is the pre-journal bucket (trades closed before the first marker). */
  readonly epochIndex: number;
  readonly prismVersion: string | null;
  readonly gitSha: string | null;
  readonly bundleSha: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly closedTrades: number;
  readonly pricedTrades: number;
  /** Closes carrying no realized PnL (unknown, never zero-filled); excluded from PnL/win rate. */
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly netRealizedPnlUsd: number | null;
  readonly winRatePct: number | null;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
  readonly capitalDays: number;
  readonly returnPerCapitalDayUsd: number | null;
  readonly delta: DeployEpochDelta | null;
  readonly regression: DeployEpochRegression;
}

export interface ReportDeployEpochsBlock {
  readonly epochs: ReadonlyArray<ReportDeployEpoch>;
  readonly markers: number;
  readonly thresholds: DeployEpochThresholds;
  readonly note: string;
}

const NO_MARKERS_NOTE =
  "no deploy epoch recorded yet — the next engine boot writes a marker (deploy_epoch:<id> in the local metadata table) for the release it runs, so trades closed before it belong to no epoch";
const DEPLOY_EPOCHS_NOTE =
  "one epoch per release identity (Prism version + git sha) the agent actually booted; a closed trade is attributed to the epoch it CLOSED in, and capital-days accrue for the share of each position's lifetime overlapping that epoch's window; a regression is flagged only when both compared epochs carry at least the stated priced closes and net PnL or win rate dropped beyond the stated thresholds — diagnostic only, never trading behaviour";

interface EpochTally {
  readonly closedTrades: number;
  readonly pricedTrades: number;
  readonly unpricedTrades: number;
  readonly wins: number;
  readonly losses: number;
  readonly neutrals: number;
  readonly netRealizedPnlUsd: number | null;
  readonly winRatePct: number | null;
  readonly claimedFeesUsd: number;
  readonly claimedRewardsUsd: number;
  readonly capitalDays: number;
  readonly returnPerCapitalDayUsd: number | null;
}

function isPriced(
  row: DeployEpochTradeRow,
): row is DeployEpochTradeRow & { readonly realizedPnlUsd: number } {
  return row.realizedPnlUsd !== null && Number.isFinite(row.realizedPnlUsd);
}

function overlapDays(row: DeployEpochTradeRow, startMs: number, endMs: number): number {
  const from = Math.max(row.openedAtMs, startMs);
  const to = Math.min(row.closedAtMs, endMs);
  return to > from ? (to - from) / DAY_MS : 0;
}

interface TallyAccumulator {
  closedTrades: number;
  pricedTrades: number;
  wins: number;
  losses: number;
  neutrals: number;
  netPnlUsd: number | null;
  claimedFeesUsd: number;
  claimedRewardsUsd: number;
  capitalDays: number;
}

function emptyAccumulator(): TallyAccumulator {
  return {
    closedTrades: 0,
    pricedTrades: 0,
    wins: 0,
    losses: 0,
    neutrals: 0,
    netPnlUsd: null,
    claimedFeesUsd: 0,
    claimedRewardsUsd: 0,
    capitalDays: 0,
  };
}

function accumulatePriced(acc: TallyAccumulator, pnlUsd: number): void {
  acc.pricedTrades += 1;
  acc.netPnlUsd = (acc.netPnlUsd ?? 0) + pnlUsd;
  if (pnlUsd > 0) acc.wins += 1;
  else if (pnlUsd < 0) acc.losses += 1;
  else acc.neutrals += 1;
}

function accumulateRow(
  acc: TallyAccumulator,
  row: DeployEpochTradeRow,
  startMs: number,
  endMs: number,
): void {
  acc.closedTrades += 1;
  acc.capitalDays += overlapDays(row, startMs, endMs) * row.depositedUsd;
  // Fees follow the report's closed-trade performance cohort (priced closes
  // only), so an epoch's fee figure matches the headline it is compared against.
  if (!isPriced(row)) return;
  acc.claimedFeesUsd += row.claimedFeesUsd;
  acc.claimedRewardsUsd += row.claimedRewardsUsd;
  accumulatePriced(acc, row.realizedPnlUsd);
}

function tallyWindow(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  startMs: number,
  endMs: number,
): EpochTally {
  const acc = emptyAccumulator();
  for (const row of rows) {
    if (row.closedAtMs < startMs || row.closedAtMs >= endMs) continue;
    accumulateRow(acc, row, startMs, endMs);
  }
  return {
    closedTrades: acc.closedTrades,
    pricedTrades: acc.pricedTrades,
    unpricedTrades: acc.closedTrades - acc.pricedTrades,
    wins: acc.wins,
    losses: acc.losses,
    neutrals: acc.neutrals,
    netRealizedPnlUsd: acc.netPnlUsd,
    winRatePct: acc.pricedTrades > 0 ? (acc.wins / acc.pricedTrades) * 100 : null,
    claimedFeesUsd: acc.claimedFeesUsd,
    claimedRewardsUsd: acc.claimedRewardsUsd,
    capitalDays: acc.capitalDays,
    returnPerCapitalDayUsd:
      acc.netPnlUsd !== null && acc.capitalDays > 0 ? acc.netPnlUsd / acc.capitalDays : null,
  };
}

interface EpochSlice {
  readonly epochId: string;
  readonly epochIndex: number;
  readonly prismVersion: string | null;
  readonly gitSha: string | null;
  readonly bundleSha: string | null;
  readonly startedAtMs: number;
  readonly endedAtMs: number | null;
  readonly tally: EpochTally;
}

function diffOrNull(current: number | null, previous: number | null): number | null {
  return current === null || previous === null ? null : current - previous;
}

function deltaOf(current: EpochTally, previous: EpochTally | undefined): DeployEpochDelta | null {
  if (previous === undefined) return null;
  return {
    netRealizedPnlUsd: diffOrNull(current.netRealizedPnlUsd, previous.netRealizedPnlUsd),
    winRatePp: diffOrNull(current.winRatePct, previous.winRatePct),
    returnPerCapitalDayUsd: diffOrNull(
      current.returnPerCapitalDayUsd,
      previous.returnPerCapitalDayUsd,
    ),
  };
}

async function comparable(
  current: EpochRegressionMetrics,
  previous: EpochRegressionMetrics,
  thresholds: DeployEpochThresholds,
): Promise<boolean> {
  return epochSampleComparableKernel(
    current.pricedTrades,
    previous.pricedTrades,
    thresholds.minPricedTrades,
  );
}

function winRateDropped(
  current: EpochRegressionMetrics,
  previous: EpochRegressionMetrics,
  thresholds: DeployEpochThresholds,
): boolean {
  if (current.winRatePct === null || previous.winRatePct === null) return false;
  return previous.winRatePct - current.winRatePct >= thresholds.winRateDropPp;
}

function netPnlDropped(
  current: EpochRegressionMetrics,
  previous: EpochRegressionMetrics,
  thresholds: DeployEpochThresholds,
): boolean {
  const now = current.netRealizedPnlUsd;
  const before = previous.netRealizedPnlUsd;
  if (now === null || before === null) return false;
  const drop = before - now;
  if (drop < thresholds.pnlDropMinUsd) return false;
  return before <= 0 || drop >= before * thresholds.pnlDropRelative;
}

/**
 * The ONE shared regression gate: used by the deploy-epoch rollup and by the
 * config-epoch regression watch so both epoch kinds compare against the same
 * thresholds. Pure; no I/O and no clock.
 */
export async function evaluateEpochRegression(
  current: EpochRegressionMetrics,
  previous: EpochRegressionMetrics | undefined,
  thresholds: DeployEpochThresholds = DEPLOY_EPOCH_THRESHOLDS,
): Promise<DeployEpochRegression> {
  if (previous === undefined || !(await comparable(current, previous, thresholds))) {
    return { flagged: false, reasons: [] };
  }
  const reasons: DeployEpochRegressionReason[] = [];
  if (winRateDropped(current, previous, thresholds)) reasons.push("winrate-drop");
  if (netPnlDropped(current, previous, thresholds)) reasons.push("net-pnl-drop");
  return { flagged: reasons.length > 0, reasons };
}

async function regressionOf(
  current: EpochTally,
  previous: EpochTally | undefined,
  thresholds: DeployEpochThresholds,
): Promise<DeployEpochRegression> {
  return evaluateEpochRegression(current, previous, thresholds);
}

async function rollupSlice(
  slice: EpochSlice,
  previous: EpochSlice | undefined,
): Promise<ReportDeployEpoch> {
  return {
    epochId: slice.epochId,
    epochIndex: slice.epochIndex,
    prismVersion: slice.prismVersion,
    gitSha: slice.gitSha,
    bundleSha: slice.bundleSha,
    startedAtMs: slice.startedAtMs,
    endedAtMs: slice.endedAtMs,
    ...slice.tally,
    delta: deltaOf(slice.tally, previous?.tally),
    regression: await regressionOf(slice.tally, previous?.tally, DEPLOY_EPOCH_THRESHOLDS),
  };
}

function preMarkerSlice(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  firstMarkerStartMs: number,
): EpochSlice | null {
  const preMarker = rows.filter((row) => row.closedAtMs < firstMarkerStartMs);
  if (preMarker.length === 0) return null;
  return {
    epochId: "pre-marker",
    epochIndex: 0,
    prismVersion: null,
    gitSha: null,
    bundleSha: null,
    startedAtMs: Math.min(...preMarker.map((row) => row.openedAtMs)),
    endedAtMs: firstMarkerStartMs,
    tally: tallyWindow(rows, Number.NEGATIVE_INFINITY, firstMarkerStartMs),
  };
}

function markerSlices(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  markers: ReadonlyArray<DeployEpochMarker>,
): EpochSlice[] {
  return markers.map((marker, index) => {
    const nextStart = markers[index + 1]?.startedAtMs ?? Number.POSITIVE_INFINITY;
    return {
      epochId: marker.epochId,
      epochIndex: index + 1,
      prismVersion: marker.prismVersion,
      gitSha: marker.gitSha,
      bundleSha: marker.bundleSha,
      startedAtMs: marker.startedAtMs,
      endedAtMs: Number.isFinite(nextStart) ? nextStart : null,
      tally: tallyWindow(rows, marker.startedAtMs, nextStart),
    };
  });
}

/** Structural shape of a closed position as the epoch rollups consume it. */
export interface DeployEpochClosedRow {
  readonly positionId: string;
  readonly poolAddress: string;
  readonly timestamp: number;
  readonly closedAt: number | null;
  readonly realizedPnlUsd: number | null | undefined;
  readonly depositedUsd: number;
  readonly cumulativeFeesClaimedUsd: number;
  readonly cumulativeRewardsClaimedUsd: number;
}

/** Closed rows as the deploy-epoch rollup consumes them (close-time attribution). */
export function deployEpochTradeRows(
  closed: ReadonlyArray<DeployEpochClosedRow>,
): DeployEpochTradeRow[] {
  return closed
    .filter((position) => position.closedAt !== null && Number.isFinite(position.closedAt))
    .map((position) => ({
      realizedPnlUsd: position.realizedPnlUsd ?? null,
      openedAtMs: position.timestamp,
      closedAtMs: position.closedAt ?? position.timestamp,
      depositedUsd: position.depositedUsd,
      claimedFeesUsd: position.cumulativeFeesClaimedUsd,
      claimedRewardsUsd: position.cumulativeRewardsClaimedUsd,
    }));
}

export type EpochKind = "deploy" | "config";

/** Additive status/agent view of the current epoch's regression verdict. */
export interface CurrentEpochRegression {
  readonly tripped: boolean;
  readonly epoch: string | null;
  readonly epochType: EpochKind | null;
  readonly epochIndex: number | null;
  readonly metric: DeployEpochRegressionReason | null;
  readonly delta: number | null;
  readonly reasons: ReadonlyArray<DeployEpochRegressionReason>;
}

export const NO_EPOCH_REGRESSION: CurrentEpochRegression = {
  tripped: false,
  epoch: null,
  epochType: null,
  epochIndex: null,
  metric: null,
  delta: null,
  reasons: [],
};

/**
 * Per-deploy-epoch rollup with the delta (and regression flag) against the
 * immediately previous epoch. Pure: rows in, block out — no I/O and no clock.
 */
export async function summarizeDeployEpochs(
  rows: ReadonlyArray<DeployEpochTradeRow>,
  markers: ReadonlyArray<DeployEpochMarker>,
): Promise<ReportDeployEpochsBlock> {
  const sorted = sortMarkers([...markers]);
  if (sorted.length === 0) {
    return {
      epochs: [],
      markers: 0,
      thresholds: DEPLOY_EPOCH_THRESHOLDS,
      note: NO_MARKERS_NOTE,
    };
  }
  const usable = rows.filter(
    (row) => Number.isFinite(row.closedAtMs) && Number.isFinite(row.openedAtMs),
  );
  const preMarker = preMarkerSlice(usable, sorted[0]?.startedAtMs ?? 0);
  const slices = [...(preMarker === null ? [] : [preMarker]), ...markerSlices(usable, sorted)];
  const epochs = await Promise.all(
    slices.map((slice, index) => rollupSlice(slice, slices[index - 1])),
  );
  return {
    epochs,
    markers: sorted.length,
    thresholds: DEPLOY_EPOCH_THRESHOLDS,
    note: DEPLOY_EPOCHS_NOTE,
  };
}
