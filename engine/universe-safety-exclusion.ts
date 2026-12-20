/**
 * @file Persisted universe safety exclusions (issue #591): pools rejected by
 * the deterministic pre-runner safety gates (Token-2022 extension screen /
 * transfer-fee screen) are recorded per pool so later universe refreshes and
 * scan cycles skip them without re-reading pool state or re-auditing every
 * cycle. An exclusion can only ever EXCLUDE — admission still requires the
 * full per-pool safety screen, and every exclusion is fingerprint-bound to
 * the pool's exact leg mints and the transfer-fee config flag, so a config
 * flip, a changed mint pair, or expiry forces a fresh full screen. Transient
 * mint-read failures and runner-exemption-dependent gates (mint authority)
 * are never recorded: only a successful mint read that deterministically
 * rejected (unsafe extensions, or a charging transfer fee while disallowed)
 * produces an entry. Held positions bypass exclusions everywhere (callers
 * check held first); entries expire after a bounded TTL and the store is
 * count-bounded, persisted in the metadata table (no schema change).
 */

/** Metadata key prefix — one row per excluded pool (`<prefix><poolAddress>`). */
export const UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX = "univ-safety-excl:";

/** Bounded lifetime of one exclusion; the pool is fully re-screened after. */
export const UNIVERSE_SAFETY_EXCLUSION_TTL_MS = 24 * 60 * 60 * 1000;

/** Hard cap on simultaneously persisted exclusions (oldest expiry drops first). */
export const MAX_UNIVERSE_SAFETY_EXCLUSIONS = 2000;

export type UniverseSafetyExclusionKind = "token2022" | "transfer-fee";

export interface UniverseSafetyExclusion {
  readonly poolAddress: string;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly kind: UniverseSafetyExclusionKind;
  /** The deterministic rejection reason from the original screen (auditable). */
  readonly reason: string;
  /** ALLOW_TRANSFER_FEE_TOKENS at record time (part of the fingerprint). */
  readonly allowTransferFeeTokens: boolean;
  readonly recordedAtMs: number;
  readonly expiresAtMs: number;
}

/** The fingerprint inputs an exclusion is bound to: exact mints + fee flag. */
export interface UniverseSafetyExclusionFingerprintInput {
  readonly tokenX: string;
  readonly tokenY: string;
  readonly allowTransferFeeTokens: boolean;
}

export function universeSafetyExclusionFingerprint(
  input: UniverseSafetyExclusionFingerprintInput,
): string {
  return `${input.tokenX}/${input.tokenY}|tf=${input.allowTransferFeeTokens ? "1" : "0"}`;
}

export function universeSafetyExclusionKey(poolAddress: string): string {
  return `${UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX}${poolAddress}`;
}

function isNonEmptyString(value: string): boolean {
  return value.length > 0;
}

/**
 * Build an exclusion from a deterministic pre-runner rejection, or null when
 * the inputs cannot bind an exclusion (empty pool/mints/reason, bad clock) —
 * null means "do not persist", the pool simply re-screens next cycle.
 */
export function buildUniverseSafetyExclusion(args: {
  readonly poolAddress: string;
  readonly tokenX: string;
  readonly tokenY: string;
  readonly kind: UniverseSafetyExclusionKind;
  readonly reason: string;
  readonly allowTransferFeeTokens: boolean;
  readonly nowMs: number;
  readonly ttlMs?: number | undefined;
}): UniverseSafetyExclusion | null {
  if (
    !isNonEmptyString(args.poolAddress) ||
    !isNonEmptyString(args.tokenX) ||
    !isNonEmptyString(args.tokenY) ||
    !isNonEmptyString(args.reason) ||
    !Number.isFinite(args.nowMs) ||
    args.nowMs <= 0
  ) {
    return null;
  }
  const ttlMs = args.ttlMs ?? UNIVERSE_SAFETY_EXCLUSION_TTL_MS;
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return null;
  return {
    poolAddress: args.poolAddress,
    tokenX: args.tokenX,
    tokenY: args.tokenY,
    kind: args.kind,
    reason: args.reason,
    allowTransferFeeTokens: args.allowTransferFeeTokens === true,
    recordedAtMs: args.nowMs,
    expiresAtMs: args.nowMs + ttlMs,
  };
}

/**
 * True only while the entry is unexpired AND its fingerprint still matches
 * the pool's current mints and the current transfer-fee flag. Any mismatch
 * (changed mints, config flip, expiry) makes the pool re-screen in full.
 */
export function isActiveUniverseSafetyExclusion(
  entry: UniverseSafetyExclusion | null | undefined,
  current: UniverseSafetyExclusionFingerprintInput & { readonly nowMs: number },
): boolean {
  if (entry === null || entry === undefined) return false;
  if (!Number.isFinite(current.nowMs) || current.nowMs >= entry.expiresAtMs) return false;
  return (
    entry.tokenX === current.tokenX &&
    entry.tokenY === current.tokenY &&
    entry.allowTransferFeeTokens === (current.allowTransferFeeTokens === true)
  );
}

/**
 * The market-gate rejection reason for an actively excluded pool, or null.
 * The reason keeps the original screen verdict so the exclusion stays
 * auditable from the universe-gate log/histogram alone.
 */
export function universeSafetyExclusionRejectReason(
  pool: {
    readonly address: string;
    readonly tokenX: string;
    readonly tokenY: string;
  },
  exclusions: ReadonlyMap<string, UniverseSafetyExclusion> | undefined,
  current: UniverseSafetyExclusionFingerprintInput & { readonly nowMs: number },
): string | null {
  const entry = exclusions?.get(pool.address);
  if (
    entry === undefined ||
    !isActiveUniverseSafetyExclusion(entry, {
      tokenX: pool.tokenX,
      tokenY: pool.tokenY,
      allowTransferFeeTokens: current.allowTransferFeeTokens,
      nowMs: current.nowMs,
    })
  ) {
    return null;
  }
  return `[universe-safety-exclusion] ${entry.reason} (excluded until ${new Date(
    entry.expiresAtMs,
  ).toISOString()})`;
}

export function serializeUniverseSafetyExclusion(entry: UniverseSafetyExclusion): string {
  return JSON.stringify(entry);
}

function nonEmptyParsedString(value: string | undefined): string | null {
  return value !== undefined && value.length > 0 ? value : null;
}

function positiveParsedNumber(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : null;
}

function parseExclusionKind(
  value: UniverseSafetyExclusionKind | undefined,
): UniverseSafetyExclusionKind | null {
  return value === "token2022" || value === "transfer-fee" ? value : null;
}

function parseExclusionTimes(
  row: Partial<UniverseSafetyExclusion>,
): { readonly recordedAtMs: number; readonly expiresAtMs: number } | null {
  const recordedAtMs = positiveParsedNumber(row.recordedAtMs);
  const expiresAtMs = positiveParsedNumber(row.expiresAtMs);
  if (recordedAtMs === null || expiresAtMs === null) return null;
  if (expiresAtMs <= recordedAtMs) return null;
  return { recordedAtMs, expiresAtMs };
}

/** JSON-decode one persisted row; null on any decode failure. */
function parseExclusionRow(raw: string | null): Partial<UniverseSafetyExclusion> | null {
  if (raw === null || raw.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    // SAFETY: the payload is validated field-by-field by the parseExclusion*
    // helpers; accessing fields on a non-object primitive yields undefined,
    // which those helpers reject.
    return parsed as Partial<UniverseSafetyExclusion> | null;
  } catch {
    return null;
  }
}

function parseExclusionStrings(
  row: Partial<UniverseSafetyExclusion>,
): { readonly tokenX: string; readonly tokenY: string; readonly reason: string } | null {
  const tokenX = nonEmptyParsedString(row.tokenX);
  const tokenY = nonEmptyParsedString(row.tokenY);
  const reason = nonEmptyParsedString(row.reason);
  if (tokenX === null || tokenY === null || reason === null) return null;
  return { tokenX, tokenY, reason };
}

function parseExclusionFlag(row: Partial<UniverseSafetyExclusion>): boolean | null {
  return row.allowTransferFeeTokens === true || row.allowTransferFeeTokens === false
    ? row.allowTransferFeeTokens
    : null;
}

/**
 * Parse a persisted exclusion. Anything malformed (bad JSON, wrong pool,
 * missing/ill-typed fields, non-positive window) parses to null — the pool
 * then re-screens in full, never admitted on a broken cache entry.
 */
export function parseUniverseSafetyExclusion(
  raw: string | null,
  expectedPoolAddress: string,
): UniverseSafetyExclusion | null {
  const row = parseExclusionRow(raw);
  if (row === null || row.poolAddress !== expectedPoolAddress) return null;
  const strings = parseExclusionStrings(row);
  const kind = parseExclusionKind(row.kind);
  const times = parseExclusionTimes(row);
  const allowTransferFeeTokens = parseExclusionFlag(row);
  if (strings === null || kind === null || times === null || allowTransferFeeTokens === null) {
    return null;
  }
  return {
    poolAddress: expectedPoolAddress,
    tokenX: strings.tokenX,
    tokenY: strings.tokenY,
    kind,
    reason: strings.reason,
    allowTransferFeeTokens,
    recordedAtMs: times.recordedAtMs,
    expiresAtMs: times.expiresAtMs,
  };
}

export interface PrunedUniverseSafetyExclusions {
  readonly active: Map<string, UniverseSafetyExclusion>;
  /** Metadata keys to delete (expired, malformed, or over the count cap). */
  readonly staleKeys: ReadonlyArray<string>;
}

/**
 * Reduce a raw metadata prefix read to the active, count-bounded exclusion
 * set. Expired/malformed rows are reported for deletion so the store cannot
 * grow without bound; over-cap rows drop the soonest-expiring first.
 */
export function pruneUniverseSafetyExclusions(
  rows: ReadonlyMap<string, string>,
  nowMs: number,
  maxEntries: number = MAX_UNIVERSE_SAFETY_EXCLUSIONS,
): PrunedUniverseSafetyExclusions {
  const staleKeys: string[] = [];
  const live: UniverseSafetyExclusion[] = [];
  for (const [key, raw] of rows) {
    const poolAddress = key.startsWith(UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX)
      ? key.slice(UNIVERSE_SAFETY_EXCLUSION_METADATA_PREFIX.length)
      : key;
    const entry = parseUniverseSafetyExclusion(raw, poolAddress);
    if (entry === null || nowMs >= entry.expiresAtMs) {
      staleKeys.push(key);
      continue;
    }
    live.push(entry);
  }
  const cap = Number.isFinite(maxEntries) && maxEntries > 0 ? Math.floor(maxEntries) : 0;
  live.sort((a, b) => b.expiresAtMs - a.expiresAtMs);
  const active = new Map<string, UniverseSafetyExclusion>();
  for (const entry of live.slice(0, cap)) active.set(entry.poolAddress, entry);
  for (const entry of live.slice(cap)) {
    staleKeys.push(universeSafetyExclusionKey(entry.poolAddress));
  }
  return { active, staleKeys };
}
