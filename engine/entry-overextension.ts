/**
 * Opt-in 1-hour entry-overextension guard (`ENTRY_MAX_1H_PUMP_PCT`).
 *
 * Field basis (prism-new forensic audit, 2026-12): entering after a >+8% 1h
 * vertical pump lost -$14.18 across 21 trades, including 4 of the 8 worst
 * loss-cap disasters (Cheese +25.7%, +18.4%, TAPP +17.3%, SOLC +14.9%),
 * whereas entries at <=+8% netted +$8.86 across 61 trades. The guard has no
 * EXIT or REBALANCE authority: it only refuses an ENTER while the measured
 * ~1h change is above the configured ceiling.
 *
 * Both thresholds are PERCENT points (8 = +8%), matching the audit's
 * reporting. A cold/young pool with no ~1h snapshot history has an unknown
 * change and fails OPEN, exactly like `isKnownFallingKnife` — the guard never
 * blocks a pool on missing data.
 */

import { windowPriceChangePct } from "./scan-set.js";
import type { PoolSnapshot } from "./types.js";

/** The measured window the guard evaluates: one hour. */
export const ENTRY_OVEREXTENSION_WINDOW_MS = 60 * 60 * 1000;

/** How much older than exactly one hour the newest usable anchor may be.
 *  Snapshots are persisted once per scan cycle, so a 1h anchor can land a
 *  full interval short of the mark; beyond this gap the change is unknown. */
export const ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS = 30 * 60 * 1000;

type PriceAnchor = Pick<PoolSnapshot, "currentPrice" | "timestamp">;

interface EntryOverextensionInput {
  /** Measured ~1h price change in PERCENT points (8 = +8%). Unknown = null. */
  readonly priceChange1hPct: number | null | undefined;
  /** Configured ceiling in PERCENT points; `<= 0` or non-finite = off. */
  readonly max1hPumpPct: number;
}

interface EntryOverextensionVerdict {
  readonly blocked: boolean;
  readonly reason: string | null;
}

/** True when an input is a usable finite number. */
function isFiniteNumber(value: number | null | undefined): value is number {
  return value !== null && value !== undefined && Number.isFinite(value);
}

/**
 * Pure ENTER verdict. Inert when the ceiling is off, fail-open when the 1h
 * change is unknown, and strict above the ceiling (`8.01 > 8` blocks while
 * `8 === 8` passes).
 */
export function evaluateEntryOverextension(
  input: EntryOverextensionInput,
): EntryOverextensionVerdict {
  if (!isFiniteNumber(input.max1hPumpPct) || input.max1hPumpPct <= 0) {
    return { blocked: false, reason: null };
  }
  if (!isFiniteNumber(input.priceChange1hPct)) {
    return { blocked: false, reason: null };
  }
  if (input.priceChange1hPct <= input.max1hPumpPct) {
    return { blocked: false, reason: null };
  }
  return {
    blocked: true,
    reason: `[overextension-gate] 1h price jump +${input.priceChange1hPct.toFixed(1)}% exceeds max +${input.max1hPumpPct.toFixed(1)}%`,
  };
}

function resolveAnchorGraceMs(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : ENTRY_OVEREXTENSION_ANCHOR_GRACE_MS;
}

/** Newest usable anchor at or before one hour ago, inside the grace window.
 *  Rows that are too young, too old, or carry an unusable price are skipped. */
function selectOneHourAnchor(args: {
  readonly anchors: ReadonlyArray<PriceAnchor>;
  readonly oneHourAgo: number;
  readonly graceMs: number;
}): PriceAnchor | null {
  let anchor: PriceAnchor | null = null;
  for (const candidate of args.anchors) {
    if (!isFiniteNumber(candidate.timestamp)) continue;
    if (!isFiniteNumber(candidate.currentPrice) || candidate.currentPrice <= 0) continue;
    if (candidate.timestamp > args.oneHourAgo) continue;
    if (args.oneHourAgo - candidate.timestamp > args.graceMs) continue;
    if (anchor === null || candidate.timestamp > anchor.timestamp) anchor = candidate;
  }
  return anchor;
}

/**
 * Measured ~1h price change (PERCENT points) from the newest usable snapshot
 * anchor at or before one hour ago, or null when the pool has no such history
 * (cold/young pool) or the anchor is older than the scan-cadence grace.
 *
 * The window is anchored to `nowMs` (the current pool observation timestamp)
 * and the change is computed by the same `windowPriceChangePct` helper the
 * ~24h falling-knife gate uses, so the finite/positive price guards cannot
 * drift between the two gates.
 */
export function resolveEntry1hPriceChangePct(args: {
  readonly anchors: ReadonlyArray<PriceAnchor>;
  readonly currentPrice: number;
  readonly nowMs: number;
  readonly graceMs?: number | undefined;
}): number | null {
  if (!isFiniteNumber(args.currentPrice) || args.currentPrice <= 0) return null;
  if (!isFiniteNumber(args.nowMs)) return null;
  const oneHourAgo = args.nowMs - ENTRY_OVEREXTENSION_WINDOW_MS;
  const anchor = selectOneHourAnchor({
    anchors: args.anchors,
    oneHourAgo,
    graceMs: resolveAnchorGraceMs(args.graceMs),
  });
  if (anchor === null) return null;
  const changeFraction = windowPriceChangePct(
    [anchor],
    undefined,
    args.currentPrice,
    args.nowMs,
    ENTRY_OVEREXTENSION_WINDOW_MS,
  );
  return changeFraction !== null && Number.isFinite(changeFraction) ? changeFraction * 100 : null;
}
