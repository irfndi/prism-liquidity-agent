import { createLogger } from "./logger.js";

/**
 * RugCheck token-report fetcher for fallen-angel mode (Wave 19).
 *
 * Supplies the SECURITY gate of the fallen-angel pipeline: a distressed token
 * is only worth a mean-reversion play when its token contract is clean. RugCheck
 * (api.rugcheck.xyz) publishes a free, keyless token report aggregating
 * on-chain contract facts (authorities, LP locks, holder concentration, known
 * risk patterns).
 *
 * Module-function design (clone of `gecko-terminal-service.ts` /
 * `token-risk-service.ts`): plain exported functions with an injectable
 * `fetchImpl`, NOT an Effect Context.Tag, so adding it does not ripple through
 * the test layers. All network failure paths return null (fail-open) — a
 * missing report means "security unknown", which the caller treats as "not a
 * fallen angel" (fail-closed for the positive gate).
 *
 * LIVE-VERIFIED contract (2026-08-05, checked across 4 tokens):
 *   GET {base}/tokens/{mint}/report  (keyless)
 *   → {
 *       "score": 15218,               # absolute score — NOT comparable across tokens
 *       "score_normalised": 56,       # 0..100 RISK index — HIGHER = RISKIER
 *         (SOL≈1, BONK≈7, dangerous LP-unlocked token ≈56, mint-authority-enabled ≈71)
 *       "rugged": bool,
 *       "token": { "mintAuthority": addr|null, "freezeAuthority": addr|null, ... },
 *       "tokenMeta": { "name","symbol","uri","mutable": bool, ... },
 *       "totalHolders": number|null,
 *       "topHolders": [ { "address","owner","pct","amount","decimals","uiAmount",
 *                          "insider": bool|null } | null ] | null,
 *       "risks": [ { "name","value","description","score","level": "danger"|"warn" } ],
 *       "totalLPProviders","totalStableLiquidity", ...
 *     }
 *   Unknown/absent token → 404/{"detail": ...}; 429 → rate limited.
 *
 * NOTE on score directions: `score` is an absolute, not-normalised number that
 * varies wildly by token class (1 for SOL/USDC, 15218 for a risky meme) — it
 * MUST NOT be used as a threshold. `score_normalised` is the 0..100 risk index.
 * The primary hard gate is `risks[].level === "danger"` (mint authority still
 * enabled, LP unlocked, etc.); `score_normalised` is a secondary floor.
 */

const logger = createLogger("rugcheck");

const DEFAULT_BASE_URL = "https://api.rugcheck.xyz/v1";
const REQUEST_TIMEOUT_MS = 10_000;

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

interface RugCheckRisk {
  readonly name: string;
  readonly value: string | null;
  readonly description: string | null;
  /** "danger" | "warn" | unknown level strings are preserved verbatim. */
  readonly level: string | null;
}

interface RugCheckTopHolder {
  readonly address: string;
  readonly owner: string | null;
  /** Holder share of supply, 0..100 (percent). */
  readonly pct: number;
  readonly insider: boolean | null;
}

/** Parsed + normalised RugCheck report for one mint. */
export interface RugCheckReport {
  readonly mint: string;
  /** 0..100 risk index from score_normalised; null when absent. HIGHER = RISKIER. */
  readonly scoreNormalised: number | null;
  readonly rugged: boolean;
  readonly mintAuthority: string | null;
  readonly freezeAuthority: string | null;
  readonly tokenMetaMutable: boolean | null;
  readonly totalHolders: number | null;
  readonly topHolders: ReadonlyArray<RugCheckTopHolder>;
  readonly risks: ReadonlyArray<RugCheckRisk>;
  /** Sum of top-10 holder pct (0..100); null when topHolders is absent. */
  readonly top10HolderPct: number | null;
  /** Number of risks with level "danger" (0 = none). */
  readonly dangerRiskCount: number;
  /** Number of distinct LP providers (RugCheck `totalLPProviders`); optional. */
  readonly totalLpProviders?: number | null;
  /** Market liquidity in USD (RugCheck `totalMarketLiquidity`, stable fallback). */
  readonly marketLiquidityUsd?: number | null;
  /** RugCheck's own low-LP-provider risk flag, or a risk-name derivation; optional. */
  readonly lowLpProviderRisk?: boolean | null;
  /** Insider holder share (0..100): explicit field, else insider-tagged holders. */
  readonly insiderPct?: number | null;
  /** Largest single-owner cluster share (0..100); optional. */
  readonly singleOwnerPct?: number | null;
}

interface RawTokenFields {
  readonly mintAuthority: unknown;
  readonly freezeAuthority: unknown;
}

interface RawTokenMetaFields {
  readonly mutable: unknown;
}

interface RawRisk {
  readonly name: unknown;
  readonly value: unknown;
  readonly description: unknown;
  readonly level: unknown;
}

interface RawHolder {
  readonly address: unknown;
  readonly owner: unknown;
  readonly pct: unknown;
  readonly insider: unknown;
}

interface RawRugCheckReport {
  readonly mint: unknown;
  readonly score_normalised: unknown;
  readonly rugged: unknown;
  readonly token: unknown;
  readonly tokenMeta: unknown;
  readonly totalHolders: unknown;
  readonly topHolders: unknown;
  readonly risks: unknown;
  readonly totalLPProviders: unknown;
  readonly totalLpProviders: unknown;
  readonly totalMarketLiquidity: unknown;
  readonly totalStableLiquidity: unknown;
  readonly lowLpProviderRisk: unknown;
  readonly insiderPct: unknown;
  readonly singleOwnerPct: unknown;
  readonly ownerPercentage: unknown;
}

function isNonNullObject<T>(value: T): boolean {
  return value !== null && value instanceof Object && !(value instanceof Function);
}

function readString<T>(value: T): string | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object String]" ? (value as string) : null;
}

function readBoolean<T>(value: T): boolean | null {
  // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
  return Object.prototype.toString.call(value) === "[object Boolean]" ? (value as boolean) : null;
}

function readFiniteNumber<T>(value: T): number | null {
  if (Object.prototype.toString.call(value) === "[object Number]") {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const num = value as number;
    return Number.isFinite(num) ? num : null;
  }
  if (
    Object.prototype.toString.call(value) === "[object String]" &&
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    (value as string).trim().length > 0
  ) {
    // SAFETY: The preceding branch or fixture establishes the asserted primitive type before this operation.
    const num = Number(value as string);
    return Number.isFinite(num) ? num : null;
  }
  return null;
}

/** readString that also rejects the empty string — the shape mint/authority
 *  fields arrive in (present-but-empty means "no authority"). */
function readNonEmptyString<T>(value: T): string | null {
  const s = readString(value);
  return s !== null && s.length > 0 ? s : null;
}

/** Holder owner as a cluster key: blank/whitespace is "owner unknown" (null),
 *  never a key of its own — unrelated holders would merge under "". */
function readOwnerString<T>(value: T): string | null {
  const s = readString(value);
  if (s === null) return null;
  const trimmed = s.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/** Parse the raw `risks` array; non-object entries are skipped. */
function parseRugCheckRisks<T>(raw: T): RugCheckRisk[] {
  const risks: RugCheckRisk[] = [];
  if (!Array.isArray(raw)) return risks;
  for (const risk of raw) {
    if (!isNonNullObject(risk)) continue;
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const r = risk as RawRisk;
    risks.push({
      name: readString(r.name) ?? "unknown risk",
      value: readString(r.value),
      description: readString(r.description),
      level: readString(r.level),
    });
  }
  return risks;
}

interface ParsedTopHolders {
  readonly holders: RugCheckTopHolder[];
  /** False when ANY raw entry could not be parsed into a holder. */
  readonly complete: boolean;
}

/** Parse the raw `topHolders` array. Entries without a usable address or pct
 *  are skipped, but the loss is recorded so every share DERIVED from the list
 *  (top-10, insider, single-owner) stays unknown instead of understating a
 *  concentration the discarded entry could belong to. */
function parseRugCheckTopHolders<T>(raw: T): ParsedTopHolders {
  const holders: RugCheckTopHolder[] = [];
  if (!Array.isArray(raw)) return { holders, complete: true };
  let complete = true;
  for (const holder of raw) {
    if (!isNonNullObject(holder)) {
      complete = false;
      continue;
    }
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    const h = holder as RawHolder;
    const address = readString(h.address);
    if (address === null || address.length === 0) {
      complete = false;
      continue;
    }
    const pct = readFiniteNumber(h.pct);
    if (pct === null || pct < 0 || pct > 100) {
      complete = false;
      continue;
    }
    holders.push({
      address,
      owner: readOwnerString(h.owner),
      pct,
      insider: readBoolean(h.insider),
    });
  }
  return { holders, complete };
}

function sumInsiderPct(
  holders: ReadonlyArray<RugCheckTopHolder>,
  complete: boolean,
): number | null {
  // A discarded holder may also be an insider: a partial population cannot
  // bound concentration, so the derived share stays unknown.
  if (!complete) return null;
  if (holders.length === 0) return null;
  let insiderPct = 0;
  for (const holder of holders) {
    // A partial flag set cannot bound concentration — an unclassified holder
    // may also be an insider — so the sum is only reported when every flag is
    // known. All-null stays unknown (null), never a fabricated zero.
    if (holder.insider === null) return null;
    if (holder.insider) insiderPct += holder.pct;
  }
  return insiderPct;
}

/** Largest single-owner cluster share from top holders (owner groups the
 *  associated wallets). An unknown owner cannot be clustered: grouping it by
 *  address (or under a shared blank key) would present an understated or
 *  inflated share as measured, so the derived share stays unknown. */
function singleOwnerClusterPct(
  holders: ReadonlyArray<RugCheckTopHolder>,
  complete: boolean,
): number | null {
  // A discarded holder may share an owner with a kept one: a partial population
  // cannot bound the largest cluster, so the derived share stays unknown.
  if (!complete) return null;
  if (holders.length === 0) return null;
  const byOwner = new Map<string, number>();
  for (const holder of holders) {
    // A missing owner may belong to any existing cluster (or to another
    // unknown-owner wallet), so the largest cluster cannot be bounded.
    if (holder.owner === null) return null;
    byOwner.set(holder.owner, (byOwner.get(holder.owner) ?? 0) + holder.pct);
  }
  let max = 0;
  for (const pct of byOwner.values()) {
    if (pct > max) max = pct;
  }
  return max;
}

const LOW_LP_PROVIDER_RISK_NAME = /low\s*(?:lp|liquidity\s*providers?)/i;

function parseLowLpProviderRisk<T>(raw: T, risks: ReadonlyArray<RugCheckRisk>): boolean | null {
  const explicit = readBoolean(raw);
  if (explicit !== null) return explicit;
  return risks.some((risk) => LOW_LP_PROVIDER_RISK_NAME.test(risk.name)) ? true : null;
}

function readFirstFinite<T>(...values: ReadonlyArray<T>): number | null {
  for (const value of values) {
    const parsed = readFiniteNumber(value);
    if (parsed !== null) return parsed;
  }
  return null;
}

interface RugCheckExtendedFields {
  readonly totalLpProviders: number | null;
  readonly marketLiquidityUsd: number | null;
  readonly lowLpProviderRisk: boolean | null;
  readonly insiderPct: number | null;
  readonly singleOwnerPct: number | null;
}

function parseExtendedFields(
  report: RawRugCheckReport,
  risks: ReadonlyArray<RugCheckRisk>,
  topHolders: ReadonlyArray<RugCheckTopHolder>,
  topHoldersComplete: boolean,
): RugCheckExtendedFields {
  return {
    totalLpProviders: readFirstFinite(report.totalLPProviders, report.totalLpProviders),
    marketLiquidityUsd: readFirstFinite(report.totalMarketLiquidity, report.totalStableLiquidity),
    lowLpProviderRisk: parseLowLpProviderRisk(report.lowLpProviderRisk, risks),
    // An explicit scalar always wins; the derived share is only computed from a
    // fully parsed holder list.
    insiderPct: readFirstFinite(report.insiderPct) ?? sumInsiderPct(topHolders, topHoldersComplete),
    singleOwnerPct:
      readFirstFinite(report.singleOwnerPct, report.ownerPercentage) ??
      singleOwnerClusterPct(topHolders, topHoldersComplete),
  };
}

/**
 * Parse a raw RugCheck report payload. Returns null when the payload is not a
 * usable report object. Individual fields degrade to null / empty lists — the
 * caller's gate decides which absences are fail-closed vs fail-open.
 */
export function parseRugCheckReport<T>(raw: T): RugCheckReport | null {
  if (!isNonNullObject(raw)) return null;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const report = raw as RawRugCheckReport;
  const mint = readNonEmptyString(report.mint);
  if (mint === null) return null;

  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const token = isNonNullObject(report.token) ? (report.token as RawTokenFields) : null;
  // SAFETY: The enclosing statement has validated or constructed the asserted contract before this value is consumed.
  const tokenMeta = isNonNullObject(report.tokenMeta)
    ? // SAFETY: The runtime guard or typed fixture immediately above this assertion establishes the required invariant.
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      (report.tokenMeta as RawTokenMetaFields)
    : null;

  const risks = parseRugCheckRisks(report.risks);
  const parsedHolders = parseRugCheckTopHolders(report.topHolders);
  const topHolders = parsedHolders.holders;
  // A discarded entry may belong in the top 10, so a partial list cannot bound
  // the concentration: the sum is only reported over a fully parsed list.
  const top10HolderPct =
    parsedHolders.complete && topHolders.length > 0
      ? topHolders.slice(0, 10).reduce((sum, h) => sum + h.pct, 0)
      : null;

  return {
    mint,
    scoreNormalised: readFiniteNumber(report.score_normalised),
    rugged: report.rugged === true,
    mintAuthority: readNonEmptyString(token?.mintAuthority),
    freezeAuthority: readNonEmptyString(token?.freezeAuthority),
    tokenMetaMutable: readBoolean(tokenMeta?.mutable),
    totalHolders: readFiniteNumber(report.totalHolders),
    topHolders,
    risks,
    top10HolderPct,
    dangerRiskCount: risks.filter((r) => r.level === "danger").length,
    ...parseExtendedFields(report, risks, topHolders, parsedHolders.complete),
  };
}

/**
 * Fetch a RugCheck report for a mint. NEVER throws and NEVER crashes the scan:
 * 404/429/5xx, timeout, fetch failure, or parse failure all return null so the
 * caller treats the security as unknown (fail-closed for the positive gate).
 * Logs ONE warning per failing fetch.
 */
/** Resolve the report base URL: an empty/blank override falls back to the default. */
function resolveRugCheckBase(baseUrl: string | undefined): string {
  const base = (baseUrl ?? process.env.RUGCHECK_API_URL ?? DEFAULT_BASE_URL)
    .trim()
    .replace(/\/+$/, "");
  return base.length > 0 ? base : DEFAULT_BASE_URL;
}

/** Parse the report body; an unparseable body is fail-open null (one warn). */
function parseRugCheckBody<T>(body: T, mint: string): RugCheckReport | null {
  const parsed = parseRugCheckReport(body);
  if (parsed === null) {
    logger.warn("RugCheck returned an unparseable report", { mint });
    return null;
  }
  return parsed;
}

export async function getRugCheckReport(
  mint: string,
  options: {
    readonly baseUrl?: string;
    readonly timeoutMs?: number;
    readonly fetchImpl?: FetchLike;
  } = {},
): Promise<RugCheckReport | null> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? REQUEST_TIMEOUT_MS;
  const url = `${resolveRugCheckBase(options.baseUrl)}/tokens/${mint}/report`;

  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) {
      logger.warn("RugCheck report unavailable — security unknown", {
        mint,
        status: res.status,
      });
      return null;
    }
    const body: unknown = await res.json();
    return parseRugCheckBody(body, mint);
  } catch (err) {
    logger.warn("RugCheck fetch failed — security unknown", {
      mint,
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}

const RUGCHECK_REPORT_TTL_MS = 60 * 60_000;
const RUGCHECK_FAILURE_RETRY_MS = 60_000;
const MAX_RUGCHECK_CACHE_ENTRIES = 1000;

interface RugCheckCacheEntry {
  readonly report: RugCheckReport | null;
  readonly expiresAt: number;
}

const rugcheckReportCache = new Map<string, RugCheckCacheEntry>();

/** Test and maintenance hook; production callers rely on TTL expiry. */
export function clearRugCheckReportCache(): void {
  rugcheckReportCache.clear();
}

/** Cache reports for an hour and failures briefly so outages can recover. */
export async function getCachedRugCheckReport(
  mint: string,
  options: {
    readonly baseUrl?: string;
    readonly timeoutMs?: number;
    readonly fetchImpl?: FetchLike;
  } = {},
): Promise<RugCheckReport | null> {
  const now = Date.now();
  const cached = rugcheckReportCache.get(mint);
  if (cached !== undefined && now < cached.expiresAt) return cached.report;
  if (cached !== undefined) rugcheckReportCache.delete(mint);

  const report = await getRugCheckReport(mint, options);
  rugcheckReportCache.set(mint, {
    report,
    expiresAt: Date.now() + (report === null ? RUGCHECK_FAILURE_RETRY_MS : RUGCHECK_REPORT_TTL_MS),
  });
  while (rugcheckReportCache.size > MAX_RUGCHECK_CACHE_ENTRIES) {
    const oldest = rugcheckReportCache.keys().next().value;
    if (oldest === undefined) break;
    rugcheckReportCache.delete(oldest);
  }
  return report;
}
