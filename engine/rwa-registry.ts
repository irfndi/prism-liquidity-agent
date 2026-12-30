/**
 * RWA / tokenized-equity provenance classification + narrow-Spot paper
 * eligibility helper (Issue #576 Slice 1; pure, zero IO, fail-closed).
 *
 * Provenance is mint-first: a pool is a verified RWA only when a leg mint
 * matches the auditable issuer/mint registry or an operator allowlist
 * (`RWA_MINTS` / structured `RwaAssetEntry[]`). A symbol that merely imitates
 * a US equity ticker stays a `stock-lookalike` (see `engine/stock-lookalike.ts`)
 * and is ALWAYS rejected by the paper eligibility helper.
 *
 * Built-in registry policy: the default table is EMPTY on purpose. No
 * canonical xStocks / Ondo / tokenized-treasury Solana mint address is pinned
 * in this repository yet, and mint addresses MUST NEVER be guessed or copied
 * from test fixtures. Operators supply verified mints through `RWA_MINTS` or
 * structured `rwaAssets` entries; both keep full issuer/asset-class metadata.
 */

import { classifyPoolStockExposure, type PoolStockExposure } from "./stock-lookalike.js";
import { isUsEquityMarketOpen } from "./market-hours.js";
import { isValidSolanaPublicKey } from "./solana-public-key.js";
import type { StatsProvenance } from "./types.js";

export type RwaIssuer = "backed-xstocks" | "ondo" | "operator";
export type RwaAssetClass = "equity" | "etf" | "treasury" | "commodity";
export type RwaMatchedLeg = "x" | "y";

export interface RwaAssetEntry {
  readonly mint: string;
  readonly symbol: string;
  readonly underlyingTicker: string;
  readonly issuer: RwaIssuer;
  readonly assetClass: RwaAssetClass;
  readonly requiresUsEquityHours: boolean;
}

/**
 * Auditable built-in issuer/mint registry. Empty by design: no canonical RWA
 * mint address is verified in-repo, and guessing base58 mints would violate
 * the anti-impersonation guarantee. Extend ONLY with verified addresses.
 */
export const RWA_BUILTIN_REGISTRY: ReadonlyArray<RwaAssetEntry> = Object.freeze([]);

export interface RwaPoolInput {
  readonly tokenXMint: string | null | undefined;
  readonly tokenYMint: string | null | undefined;
  readonly tokenXSymbol?: string | null | undefined;
  readonly tokenYSymbol?: string | null | undefined;
  /** Operator-curated `RWA_MINTS` allowlist (validated Solana public keys). */
  readonly rwaMints?: ReadonlySet<string> | undefined;
  /** Operator-supplied structured issuer/mint entries (extends the registry). */
  readonly rwaAssets?: ReadonlyArray<RwaAssetEntry> | undefined;
  /** Registry override for tests/embedding; defaults to `RWA_BUILTIN_REGISTRY`. */
  readonly registry?: ReadonlyArray<RwaAssetEntry> | undefined;
}

export interface RwaVerifiedVerdict {
  readonly kind: "verified-rwa";
  readonly provenance: "registry" | "operator-allowlist";
  readonly matchedLegs: ReadonlyArray<RwaMatchedLeg>;
  readonly matchedMints: ReadonlyArray<string>;
  readonly entries: ReadonlyArray<RwaAssetEntry>;
  readonly requiresUsEquityHours: boolean;
  /** A non-verified leg carrying an imitated ticker (mixed pool; fail-closed). */
  readonly lookalikeLeg: RwaMatchedLeg | null;
  readonly lookalikeSymbol: string | null;
  readonly matchedTicker: string | null;
}

export interface RwaStockLookalikeVerdict {
  readonly kind: "stock-lookalike";
  readonly provenance: "none";
  readonly lookalikeLeg: RwaMatchedLeg | null;
  readonly lookalikeSymbol: string | null;
  readonly matchedTicker: string | null;
}

export interface RwaNonRwaVerdict {
  readonly kind: "non-rwa";
  readonly provenance: "none";
}

export type RwaPoolVerdict = RwaVerifiedVerdict | RwaStockLookalikeVerdict | RwaNonRwaVerdict;

export interface RwaMintAllowlistParse {
  readonly mints: ReadonlyArray<string>;
  readonly invalid: ReadonlyArray<string>;
}

/**
 * Parse a comma-separated `RWA_MINTS` string into validated Solana public keys
 * (deduped, order-preserving) and invalid entries. Pure mirror of the
 * config-service loader contract for callers that do not go through Effect.
 */
export function parseRwaMintsAllowlist(raw: string): RwaMintAllowlistParse {
  const mints: string[] = [];
  const invalid: string[] = [];
  const seen = new Set<string>();
  for (const piece of raw.split(",")) {
    const candidate = piece.trim();
    if (candidate.length === 0 || seen.has(candidate)) continue;
    seen.add(candidate);
    if (isValidSolanaPublicKey(candidate)) mints.push(candidate);
    else invalid.push(candidate);
  }
  return { mints, invalid };
}

export type RwaSessionPosture = "off-hours-only" | "market-hours-only" | "always";

export interface RwaPoolStats {
  readonly statsSource?: StatsProvenance | null | undefined;
  readonly tvlUsd?: number | null | undefined;
  readonly fees24hUsd?: number | null | undefined;
}

export interface RwaPaperEligibilityInput {
  readonly pool: RwaPoolInput;
  readonly stats: RwaPoolStats;
  readonly nowMs?: number | null | undefined;
  readonly sessionPosture?: RwaSessionPosture | undefined;
  readonly preCloseBufferMinutes?: number | undefined;
  readonly minTvlUsd?: number | undefined;
  readonly minFeeAprPct?: number | undefined;
}

export type RwaPaperEligibilityReason =
  | "eligible"
  | "non-rwa-pool"
  | "stock-lookalike"
  | "lookalike-leg"
  | "unmeasured-stats"
  | "invalid-stats"
  | "invalid-thresholds"
  | "tvl-below-floor"
  | "fee-apr-below-floor"
  | "invalid-timestamp"
  | "invalid-session-config"
  | "market-hours-closed"
  | "market-hours-open";

export type RwaPaperEligibilityRejectionReason = Exclude<RwaPaperEligibilityReason, "eligible">;

export type RwaPaperEligibilityVerdict =
  | {
      readonly eligible: true;
      readonly reason: "eligible";
      readonly classification: RwaVerifiedVerdict;
      readonly feeAprPct: number;
    }
  | {
      readonly eligible: false;
      readonly reason: RwaPaperEligibilityRejectionReason;
      readonly classification: RwaPoolVerdict;
      readonly feeAprPct: number | null;
    };

/** Narrow-Spot paper lane defaults (#576): quiet-market thesis. */
export const RWA_PAPER_DEFAULT_MIN_TVL_USD = 50_000;
export const RWA_PAPER_DEFAULT_MIN_FEE_APR_PCT = 100;
export const RWA_PAPER_DEFAULT_SESSION_POSTURE: RwaSessionPosture = "off-hours-only";
export const RWA_PAPER_DEFAULT_PRE_CLOSE_BUFFER_MINUTES = 15;
const RWA_MAX_PRE_CLOSE_BUFFER_MINUTES = 240;

const EMPTY_MINT_SET: ReadonlySet<string> = new Set();
const EMPTY_ENTRIES: ReadonlyArray<RwaAssetEntry> = [];

interface MatchedLeg {
  readonly leg: RwaMatchedLeg;
  readonly mint: string;
  readonly entry: RwaAssetEntry;
  readonly fromRegistry: boolean;
}

interface LegView {
  readonly leg: RwaMatchedLeg;
  readonly mint: string | null;
  readonly symbol: string | null | undefined;
}

function normalizeLegSymbol(symbol: string | null | undefined): string | null {
  if (symbol === null || symbol === undefined) return null;
  const normalized = symbol.trim().replace(/^\$+/, "").trim().toUpperCase();
  return normalized.length === 0 ? null : normalized;
}

function nonEmptyMint(mint: string | null | undefined): string | null {
  if (mint === null || mint === undefined) return null;
  const trimmed = mint.trim();
  return trimmed.length === 0 ? null : trimmed;
}

function isValidStructuredMint(value: string): boolean {
  // Structured entries can come from operator JSON/TOML, so verify the
  // runtime value is a string before validating it as a Solana public key.
  return (
    Object.prototype.toString.call(value) === "[object String]" && isValidSolanaPublicKey(value)
  );
}

function findEntry(entries: ReadonlyArray<RwaAssetEntry>, mint: string): RwaAssetEntry | null {
  if (!isValidSolanaPublicKey(mint)) return null;
  for (const entry of entries) {
    if (!isValidStructuredMint(entry.mint)) continue;
    if (entry.mint === mint) return entry;
  }
  return null;
}

function operatorDefaultEntry(mint: string, symbol: string | null | undefined): RwaAssetEntry {
  const normalized = normalizeLegSymbol(symbol) ?? mint.slice(0, 4);
  return {
    mint,
    symbol: normalized,
    underlyingTicker: normalized,
    issuer: "operator",
    assetClass: "equity",
    // Fail-closed: an operator-curated RWA_MINTS mint with no structured entry
    // keeps the US-equity market-hours assumption the existing guard uses.
    requiresUsEquityHours: true,
  };
}

function resolveVerifiedLeg(input: RwaPoolInput, view: LegView): MatchedLeg | null {
  if (view.mint === null || !isValidSolanaPublicKey(view.mint)) return null;
  const registry = input.registry ?? RWA_BUILTIN_REGISTRY;
  const registryEntry = findEntry(registry, view.mint);
  if (registryEntry !== null) {
    return { leg: view.leg, mint: view.mint, entry: registryEntry, fromRegistry: true };
  }
  const operatorEntry = findEntry(input.rwaAssets ?? EMPTY_ENTRIES, view.mint);
  if (operatorEntry !== null) {
    return { leg: view.leg, mint: view.mint, entry: operatorEntry, fromRegistry: false };
  }
  const allowlist = input.rwaMints ?? EMPTY_MINT_SET;
  if (allowlist.has(view.mint)) {
    return {
      leg: view.leg,
      mint: view.mint,
      entry: operatorDefaultEntry(view.mint, view.symbol),
      fromRegistry: false,
    };
  }
  return null;
}

function legViews(input: RwaPoolInput): ReadonlyArray<LegView> {
  return [
    { leg: "x", mint: nonEmptyMint(input.tokenXMint), symbol: input.tokenXSymbol },
    { leg: "y", mint: nonEmptyMint(input.tokenYMint), symbol: input.tokenYSymbol },
  ];
}

function isMatchedLeg(candidate: MatchedLeg | null): candidate is MatchedLeg {
  return candidate !== null;
}

function detectLookalike(
  input: RwaPoolInput,
  views: ReadonlyArray<LegView>,
  verified: ReadonlyArray<MatchedLeg>,
): PoolStockExposure {
  const officialMints = new Set<string>();
  for (const matched of verified) officialMints.add(matched.mint);
  const mintForLeg = (leg: RwaMatchedLeg): string | null =>
    views.find((view) => view.leg === leg)?.mint ?? null;
  return classifyPoolStockExposure({
    tokenXMint: mintForLeg("x"),
    tokenYMint: mintForLeg("y"),
    tokenXSymbol: input.tokenXSymbol,
    tokenYSymbol: input.tokenYSymbol,
    rwaMints: officialMints,
  });
}

function verifiedVerdict(
  matched: ReadonlyArray<MatchedLeg>,
  exposure: PoolStockExposure,
): RwaVerifiedVerdict {
  const entries = matched.map((item) => item.entry);
  const first = entries[0];
  return {
    kind: "verified-rwa",
    provenance: matched.some((item) => item.fromRegistry) ? "registry" : "operator-allowlist",
    matchedLegs: matched.map((item) => item.leg),
    matchedMints: matched.map((item) => item.mint),
    entries,
    requiresUsEquityHours:
      entries.length === 0 || entries.some((entry) => entry.requiresUsEquityHours !== false),
    lookalikeLeg: exposure.lookalikeLeg,
    lookalikeSymbol: exposure.lookalikeSymbol,
    matchedTicker: first?.underlyingTicker ?? exposure.matchedTicker ?? null,
  };
}

/**
 * Classify a pool by mint provenance first and ticker imitation only second.
 * `verified-rwa` requires an actual mint match (registry or operator
 * allowlist); a ticker match alone classifies as `stock-lookalike`.
 */
export function classifyRwaPool(input: RwaPoolInput): RwaPoolVerdict {
  const views = legViews(input);
  const verified = views.map((view) => resolveVerifiedLeg(input, view)).filter(isMatchedLeg);
  const exposure = detectLookalike(input, views, verified);
  if (verified.length > 0) return verifiedVerdict(verified, exposure);
  if (exposure.isStockLookalike) {
    return {
      kind: "stock-lookalike",
      provenance: "none",
      lookalikeLeg: exposure.lookalikeLeg,
      lookalikeSymbol: exposure.lookalikeSymbol,
      matchedTicker: exposure.matchedTicker,
    };
  }
  return { kind: "non-rwa", provenance: "none" };
}

type MeasuredAprResult =
  | { readonly ok: true; readonly feeAprPct: number }
  | { readonly ok: false; readonly reason: "unmeasured-stats" | "invalid-stats" };

function isPositiveFinite(value: number | null | undefined): value is number {
  if (value === null || value === undefined) return false;
  return Number.isFinite(value) && value > 0;
}

function isNonNegativeFinite(value: number | null | undefined): value is number {
  if (value === null || value === undefined) return false;
  return Number.isFinite(value) && value >= 0;
}

/** Measured fee APR (fees24h × 365 / tvl × 100) — datapi-only, never modeled. */
function measuredFeeAprPct(stats: RwaPoolStats): MeasuredAprResult {
  // Fees are MEASURED only from the Meteora Data API; geckoterminal fees are a
  // binStep base-rate model on real volume and heuristic fees are fabricated.
  if (stats.statsSource !== "datapi") return { ok: false, reason: "unmeasured-stats" };
  const tvl = stats.tvlUsd;
  const fees = stats.fees24hUsd;
  if (!isPositiveFinite(tvl) || !isNonNegativeFinite(fees)) {
    return { ok: false, reason: "invalid-stats" };
  }
  const apr = (fees * 365 * 100) / tvl;
  if (!Number.isFinite(apr)) return { ok: false, reason: "invalid-stats" };
  return { ok: true, feeAprPct: apr };
}

type SessionReason =
  | "allowed"
  | "invalid-timestamp"
  | "invalid-session-config"
  | "market-hours-closed"
  | "market-hours-open";

function isValidTimestamp(nowMs: number | null | undefined): nowMs is number {
  if (nowMs === null || nowMs === undefined) return false;
  if (!Number.isFinite(nowMs)) return false;
  return Number.isFinite(new Date(nowMs).getTime());
}

function validateBuffer(buffer: number | undefined): number | null {
  const resolved = buffer ?? RWA_PAPER_DEFAULT_PRE_CLOSE_BUFFER_MINUTES;
  if (!Number.isFinite(resolved) || resolved < 0 || resolved > RWA_MAX_PRE_CLOSE_BUFFER_MINUTES) {
    return null;
  }
  return resolved;
}

function isValidSessionPosture(posture: string): posture is RwaSessionPosture {
  return posture === "off-hours-only" || posture === "market-hours-only" || posture === "always";
}

function evaluateSession(
  requiresUsEquityHours: boolean,
  nowMs: number | null | undefined,
  posture: RwaSessionPosture,
  buffer: number | undefined,
): SessionReason {
  if (!isValidTimestamp(nowMs)) return "invalid-timestamp";
  const resolvedBuffer = validateBuffer(buffer);
  if (resolvedBuffer === null) return "invalid-session-config";
  if (!isValidSessionPosture(posture)) return "invalid-session-config";
  if (!requiresUsEquityHours || posture === "always") return "allowed";
  const marketOpen = isUsEquityMarketOpen(nowMs, resolvedBuffer);
  if (posture === "off-hours-only") return marketOpen ? "market-hours-open" : "allowed";
  if (posture === "market-hours-only") return marketOpen ? "allowed" : "market-hours-closed";
  return "invalid-session-config";
}

function rejected(
  classification: RwaPoolVerdict,
  reason: RwaPaperEligibilityRejectionReason,
  feeAprPct: number | null = null,
): RwaPaperEligibilityVerdict {
  return { eligible: false, reason, classification, feeAprPct };
}

interface FloorThresholds {
  readonly minTvlUsd: number;
  readonly minFeeAprPct: number;
}

function resolveFloors(input: RwaPaperEligibilityInput): FloorThresholds | null {
  const minTvlUsd = input.minTvlUsd ?? RWA_PAPER_DEFAULT_MIN_TVL_USD;
  const minFeeAprPct = input.minFeeAprPct ?? RWA_PAPER_DEFAULT_MIN_FEE_APR_PCT;
  if (!isPositiveFinite(minTvlUsd) || !isPositiveFinite(minFeeAprPct)) return null;
  return { minTvlUsd, minFeeAprPct };
}

type FloorCheck =
  | { readonly ok: true; readonly feeAprPct: number }
  | {
      readonly ok: false;
      readonly reason:
        | "unmeasured-stats"
        | "invalid-stats"
        | "tvl-below-floor"
        | "fee-apr-below-floor";
      readonly feeAprPct: number | null;
    };

function checkStatsFloors(stats: RwaPoolStats, floors: FloorThresholds): FloorCheck {
  const measured = measuredFeeAprPct(stats);
  if (!measured.ok) return { ok: false, reason: measured.reason, feeAprPct: null };
  const feeAprPct = measured.feeAprPct;
  if (!isPositiveFinite(stats.tvlUsd) || stats.tvlUsd < floors.minTvlUsd) {
    return { ok: false, reason: "tvl-below-floor", feeAprPct };
  }
  if (feeAprPct < floors.minFeeAprPct) {
    return { ok: false, reason: "fee-apr-below-floor", feeAprPct };
  }
  return { ok: true, feeAprPct };
}

function sessionRejection(
  classification: RwaVerifiedVerdict,
  input: RwaPaperEligibilityInput,
  feeAprPct: number,
): RwaPaperEligibilityVerdict | null {
  const session = evaluateSession(
    classification.requiresUsEquityHours,
    input.nowMs,
    input.sessionPosture ?? RWA_PAPER_DEFAULT_SESSION_POSTURE,
    input.preCloseBufferMinutes,
  );
  if (session === "allowed") return null;
  return rejected(classification, session, feeAprPct);
}

/**
 * Narrow-Spot RWA paper-lane suitability (`#576` thesis: tokenized equities on
 * a quiet US market, outside NYSE hours). Fail-closed everywhere:
 * - lookalikes and non-RWA pools are always rejected;
 * - stats must be datapi-measured (heuristic/modeled/unknown rejected);
 * - invalid/missing timestamps reject even under `off-hours-only`;
 * - fewer than 1 leg matching a verified mint is never eligible.
 */
export function evaluateRwaPaperEligibility(
  input: RwaPaperEligibilityInput,
): RwaPaperEligibilityVerdict {
  const classification = classifyRwaPool(input.pool);
  if (classification.kind === "stock-lookalike") {
    return rejected(classification, "stock-lookalike");
  }
  if (classification.kind === "non-rwa") return rejected(classification, "non-rwa-pool");
  if (classification.lookalikeLeg !== null) return rejected(classification, "lookalike-leg");

  const floors = resolveFloors(input);
  if (floors === null) return rejected(classification, "invalid-thresholds");
  const floorsCheck = checkStatsFloors(input.stats, floors);
  if (!floorsCheck.ok) return rejected(classification, floorsCheck.reason, floorsCheck.feeAprPct);
  const sessionRejected = sessionRejection(classification, input, floorsCheck.feeAprPct);
  if (sessionRejected !== null) return sessionRejected;

  return {
    eligible: true,
    reason: "eligible",
    classification,
    feeAprPct: floorsCheck.feeAprPct,
  };
}
