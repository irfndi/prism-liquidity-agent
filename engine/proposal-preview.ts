/**
 * Rich proposal preview + stale-price recheck (pure).
 *
 * `prism propose --preview` and the normal `prism propose` envelope render this
 * structure from the latest DB pool snapshot + effective config. `prism
 * approve` compares the recorded anchor against the newest snapshot before a
 * human approval lands, so a proposal previewed at one price can never be
 * rubber-stamped after the market moved without an explicit `--force`.
 *
 * Bin boundaries are QUANTIZED: DLMM bin `b` sits at
 * `(1 + binStep / 10_000)^(b - activeBinId)` relative to the active bin, so a
 * flat "lowerBinId - activeBinId" percentage would lie about the real range.
 * This module always reports the true quantized percentages (or null when the
 * price is unpriceable), never an unquantized approximation.
 */
import type { ProposalPreviewSnapshot } from "./proposal-preview-anchor.js";
import type { ActionType } from "./types.js";
import { MAX_SINGLE_POSITION_WIDTH_BINS } from "./strategy-service.js";

/** Refundable position + bin-array rent, SOL. Conservative live estimate. */
const ESTIMATED_RENT_SOL = 0.06;
/** Open + rent + close reserve buffer the operator should keep liquid, SOL. */
const RECOMMENDED_RESERVE_SOL = 0.1;
/** Code default for `MAX_POSITION_LOSS_PCT` (the config field when absent). */
const DEFAULT_LOSS_CAP_PCT = 0.35;
/** Default price-drift allowance for the approve recheck (5%). */
const DEFAULT_PREVIEW_MAX_PRICE_DRIFT_PCT = 0.05;
/** Default preview age before approval asks for a fresh preview (3 min). */
const DEFAULT_PREVIEW_MAX_AGE_MS = 3 * 60_000;
/** A snapshot older than this is called out in the preview warnings. */
const PREVIEW_SNAPSHOT_STALE_MS = 3 * 60_000;

type PreviewDepositMode = "two-sided" | "single-sided-x" | "single-sided-y";

interface PreviewPoolSnapshot {
  readonly activeBinId: number;
  readonly currentPrice: number;
  readonly binStep: number;
  readonly observedAtMs: number;
  readonly tokenXSymbol?: string | undefined;
  readonly tokenYSymbol?: string | undefined;
}

interface ProposalPreviewConfig {
  /** `MAX_POSITION_LOSS_PCT`; undefined uses the code default (35%), 0 disables. */
  readonly maxPositionLossPct?: number | undefined;
  /** Optional tighter cap for single-sided deposits (0 disables that cap). */
  readonly singleSidedMaxPositionLossPct?: number | undefined;
  readonly trailingStopPct?: number | undefined;
  readonly takeProfitEnabled?: boolean | undefined;
  readonly takeProfitPct?: number | undefined;
  /** Base-fee transaction estimate, USD (`HARVEST_TX_COST_USD_EST`). */
  readonly harvestTxCostUsdEst?: number | undefined;
  /** Per-swap slippage + fee fraction (`RUNNER_SWAP_COST_PCT`). */
  readonly runnerSwapCostPct?: number | undefined;
  readonly maxEntrySizeUsd?: number | undefined;
  readonly minEntrySizeUsd?: number | undefined;
  readonly maxRebalanceRangeBins?: number | undefined;
}

interface ProposalPreviewInput {
  readonly action: ActionType;
  readonly poolAddress: string;
  readonly positionSizeUsd?: number | undefined;
  readonly rebalanceParams?:
    | { readonly lowerBinId: number; readonly upperBinId: number }
    | undefined;
  /** Effective entry half-width the engine would resolve for this pool. */
  readonly entryRangeHalfWidthBins?: number | undefined;
  readonly snapshot: PreviewPoolSnapshot | null;
  readonly config: ProposalPreviewConfig;
  readonly paperTrading: boolean;
  readonly nowMs: number;
}

interface ProposalPreviewGeometry {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly binCount: number;
  readonly binStep: number;
  readonly activeBinId: number;
  readonly currentPrice: number;
  /** Quantized price change at the lower edge (negative = below spot). */
  readonly pctBelowSpot: number | null;
  /** Quantized price change at the upper edge (positive = above spot). */
  readonly pctAboveSpot: number | null;
  readonly depositMode: PreviewDepositMode;
  readonly source: "proposal" | "derived-config";
}

interface ProposalPreview {
  readonly action: ActionType;
  readonly poolAddress: string;
  readonly poolSymbol: string | null;
  readonly mode: "paper" | "live";
  readonly generatedAtMs: number;
  readonly snapshotAgeMs: number | null;
  readonly geometry: ProposalPreviewGeometry | null;
  readonly positionSizeUsd: number | null;
  readonly estimatedRentSol: number;
  readonly recommendedReserveSol: number;
  readonly estimatedTxFeeUsd: number | null;
  readonly estimatedSwapCostUsd: number | null;
  /** Effective loss cap as a fraction (0.35 = 35%); null when disabled. */
  readonly effectiveStopLossPct: number | null;
  readonly trailingStopPct: number | null;
  readonly takeProfitPct: number | null;
  readonly warnings: ReadonlyArray<string>;
  readonly previewSnapshot: ProposalPreviewSnapshot | null;
}

type ProposalStalenessResult =
  | {
      readonly stale: false;
      readonly priceDriftPct: number | null;
      readonly binDrift: number | null;
      readonly ageMs: number | null;
      readonly note: string | null;
    }
  | {
      readonly stale: true;
      readonly code: "price_moved_preview_again" | "preview_expired";
      readonly reason: string;
      readonly priceDriftPct: number | null;
      readonly binDrift: number | null;
      readonly ageMs: number | null;
    };

interface ProposalStalenessInput {
  readonly previewSnapshot: ProposalPreviewSnapshot | null | undefined;
  readonly latestSnapshot:
    | {
        readonly activeBinId: number;
        readonly currentPrice: number;
        readonly observedAtMs: number;
      }
    | null
    | undefined;
  readonly nowMs: number;
  /** Fraction (0.05 = 5%). Defaults to 5%. */
  readonly maxPriceDriftPct?: number | undefined;
  /** Preview age limit in ms; 0 disables expiry. Defaults to 3 minutes. */
  readonly maxAgeMs?: number | undefined;
}

function finitePositive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

function finiteNonNegative(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value >= 0;
}

function configuredLossCap(value: number | undefined, fallback: number | null): number | null {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value <= 0) return null;
  return Math.min(value, 1);
}

function isSingleSided(mode: PreviewDepositMode): boolean {
  return mode !== "two-sided";
}

/** Effective left-tail stop: single-sided override > global cap > code default. */
function resolveEffectiveMaxPositionLossPct(input: {
  readonly config: ProposalPreviewConfig;
  readonly depositMode: PreviewDepositMode | null;
}): number | null {
  if (input.depositMode !== null && isSingleSided(input.depositMode)) {
    if (input.config.singleSidedMaxPositionLossPct !== undefined) {
      return configuredLossCap(input.config.singleSidedMaxPositionLossPct, null);
    }
  }
  return configuredLossCap(input.config.maxPositionLossPct, DEFAULT_LOSS_CAP_PCT);
}

function resolveDepositMode(
  activeBinId: number,
  lowerBinId: number,
  upperBinId: number,
): PreviewDepositMode {
  if (activeBinId < lowerBinId) return "single-sided-x";
  if (activeBinId > upperBinId) return "single-sided-y";
  // Active on an edge: every bin in range sits on one side of the active bin,
  // so the deposit can only be funded by that one leg.
  if (activeBinId === lowerBinId) return "single-sided-x";
  if (activeBinId === upperBinId) return "single-sided-y";
  return "two-sided";
}

function quantizedPctFromActiveBin(
  binId: number,
  activeBinId: number,
  binStep: number,
): number | null {
  if (!Number.isFinite(binId) || !Number.isInteger(activeBinId) || !(binStep > 0)) return null;
  const pct = Math.pow(1 + binStep / 10_000, binId - activeBinId) - 1;
  return Number.isFinite(pct) ? pct : null;
}

function resolveRange(input: {
  readonly action: ActionType;
  readonly rebalanceParams:
    | { readonly lowerBinId: number; readonly upperBinId: number }
    | undefined;
  readonly activeBinId: number;
  readonly entryRangeHalfWidthBins: number | undefined;
}): {
  readonly lowerBinId: number;
  readonly upperBinId: number;
  readonly source: "proposal" | "derived-config";
} | null {
  if (input.action === "REBALANCE") {
    const params = input.rebalanceParams;
    if (
      params === undefined ||
      !Number.isInteger(params.lowerBinId) ||
      !Number.isInteger(params.upperBinId) ||
      params.lowerBinId >= params.upperBinId
    ) {
      return null;
    }
    return { lowerBinId: params.lowerBinId, upperBinId: params.upperBinId, source: "proposal" };
  }
  if (input.action === "ENTER") {
    const halfWidth = input.entryRangeHalfWidthBins;
    if (!finitePositive(halfWidth)) return null;
    const half = Math.floor(halfWidth);
    return {
      lowerBinId: input.activeBinId - half,
      upperBinId: input.activeBinId + half,
      source: "derived-config",
    };
  }
  return null;
}

function buildGeometry(input: {
  readonly action: ActionType;
  readonly snapshot: PreviewPoolSnapshot;
  readonly rebalanceParams:
    | { readonly lowerBinId: number; readonly upperBinId: number }
    | undefined;
  readonly entryRangeHalfWidthBins: number | undefined;
}): ProposalPreviewGeometry | null {
  const { snapshot } = input;
  if (!Number.isInteger(snapshot.activeBinId) || !(snapshot.binStep > 0)) return null;
  if (!Number.isFinite(snapshot.currentPrice) || snapshot.currentPrice <= 0) return null;
  const range = resolveRange({
    action: input.action,
    rebalanceParams: input.rebalanceParams,
    activeBinId: snapshot.activeBinId,
    entryRangeHalfWidthBins: input.entryRangeHalfWidthBins,
  });
  if (range === null) return null;
  return {
    lowerBinId: range.lowerBinId,
    upperBinId: range.upperBinId,
    binCount: range.upperBinId - range.lowerBinId + 1,
    binStep: snapshot.binStep,
    activeBinId: snapshot.activeBinId,
    currentPrice: snapshot.currentPrice,
    pctBelowSpot: quantizedPctFromActiveBin(
      range.lowerBinId,
      snapshot.activeBinId,
      snapshot.binStep,
    ),
    pctAboveSpot: quantizedPctFromActiveBin(
      range.upperBinId,
      snapshot.activeBinId,
      snapshot.binStep,
    ),
    depositMode: resolveDepositMode(snapshot.activeBinId, range.lowerBinId, range.upperBinId),
    source: range.source,
  };
}

function validPreviewSnapshot(snapshot: PreviewPoolSnapshot): ProposalPreviewSnapshot | null {
  if (!Number.isInteger(snapshot.activeBinId)) return null;
  if (!Number.isFinite(snapshot.currentPrice) || snapshot.currentPrice <= 0) return null;
  if (!Number.isFinite(snapshot.observedAtMs)) return null;
  return {
    activeBinId: snapshot.activeBinId,
    currentPrice: snapshot.currentPrice,
    capturedAtMs: snapshot.observedAtMs,
  };
}

function snapshotAgeMs(snapshot: PreviewPoolSnapshot | null, nowMs: number): number | null {
  if (snapshot === null || !Number.isFinite(snapshot.observedAtMs)) return null;
  return Math.max(0, nowMs - snapshot.observedAtMs);
}

function formatUsd(value: number): string {
  return `$${value.toFixed(2)}`;
}

function snapshotWarnings(snapshot: PreviewPoolSnapshot | null, ageMs: number | null): string[] {
  if (snapshot === null) {
    return [
      "No pool snapshot recorded: preview omits bin geometry and can only warn, not verify the range.",
    ];
  }
  if (ageMs !== null && ageMs > PREVIEW_SNAPSHOT_STALE_MS) {
    const minutes = (ageMs / 60_000).toFixed(1);
    return [
      `Latest pool snapshot is ${minutes} min old: preview geometry may be stale; the approve recheck will use fresh drift.`,
    ];
  }
  if (snapshot.currentPrice <= 0 || !Number.isFinite(snapshot.currentPrice)) {
    return ["Pool snapshot price is not usable: quantized range boundaries were not computed."];
  }
  return [];
}

function modeWarnings(paperTrading: boolean): string[] {
  return [
    paperTrading
      ? "Paper mode: approval never sends an on-chain transaction."
      : "Live mode: approved execution can send an on-chain transaction.",
  ];
}

function riskWarnings(action: ActionType, effectiveStopLossPct: number | null): string[] {
  if (action === "EXIT" || effectiveStopLossPct !== null) return [];
  return ["No stop-loss configured (effective loss cap disabled): losses can run to zero."];
}

function sizeWarnings(
  action: ActionType,
  positionSizeUsd: number | null,
  config: ProposalPreviewConfig,
): string[] {
  if (action === "EXIT") return [];
  const warnings: string[] = [];
  if (action === "ENTER" && positionSizeUsd === null) {
    warnings.push("ENTER proposal has no positionSizeUsd: the engine rejects it before execution.");
  }
  if (positionSizeUsd === null) return warnings;
  const maxSize = config.maxEntrySizeUsd;
  if (finitePositive(maxSize) && positionSizeUsd > maxSize) {
    warnings.push(
      `Position size ${formatUsd(positionSizeUsd)} exceeds MAX_ENTRY_SIZE_USD ${formatUsd(maxSize)}: the engine caps the final size.`,
    );
  }
  const minSize = config.minEntrySizeUsd;
  if (finitePositive(minSize) && positionSizeUsd > 0 && positionSizeUsd < minSize) {
    warnings.push(
      `Position size ${formatUsd(positionSizeUsd)} is below MIN_ENTRY_SIZE_USD ${formatUsd(minSize)}: the engine skips sub-ticket entries.`,
    );
  }
  return warnings;
}

function depositModeWarning(mode: PreviewDepositMode): string[] {
  if (mode === "two-sided") return [];
  return [
    mode === "single-sided-y"
      ? "Single-sided Y deposit: the range sits below market, so only token Y is deposited (no token X exposure)."
      : "Single-sided X deposit: the range sits above market, so only token X is deposited (no token Y exposure).",
  ];
}

function geometryWarnings(
  action: ActionType,
  geometry: ProposalPreviewGeometry | null,
  config: ProposalPreviewConfig,
): string[] {
  if (geometry === null) return [];
  const warnings: string[] = [];
  if (geometry.binCount > MAX_SINGLE_POSITION_WIDTH_BINS) {
    warnings.push(
      `Range spans ${geometry.binCount} bins, above the ${MAX_SINGLE_POSITION_WIDTH_BINS}-bin single-position cap: the on-chain initialize will fail.`,
    );
  }
  warnings.push(...depositModeWarning(geometry.depositMode));
  if (
    geometry.activeBinId === geometry.lowerBinId ||
    geometry.activeBinId === geometry.upperBinId
  ) {
    warnings.push(
      "Active bin sits on a range edge: the two-sided deposit guard requires strict containment.",
    );
  }
  const maxRange = config.maxRebalanceRangeBins;
  if (action === "REBALANCE" && finitePositive(maxRange) && geometry.binCount > maxRange) {
    warnings.push(
      `Range spans ${geometry.binCount} bins, above MAX_REBALANCE_RANGE_BINS (${maxRange}): approval will be rejected.`,
    );
  }
  return warnings;
}

function uncapturedWarnings(input: {
  readonly action: ActionType;
  readonly snapshot: PreviewPoolSnapshot | null;
  readonly ageMs: number | null;
  readonly paperTrading: boolean;
  readonly positionSizeUsd: number | null;
  readonly config: ProposalPreviewConfig;
  readonly effectiveStopLossPct: number | null;
  readonly geometry: ProposalPreviewGeometry | null;
}): string[] {
  return [
    ...snapshotWarnings(input.snapshot, input.ageMs),
    ...modeWarnings(input.paperTrading),
    ...riskWarnings(input.action, input.effectiveStopLossPct),
    ...sizeWarnings(input.action, input.positionSizeUsd, input.config),
    ...geometryWarnings(input.action, input.geometry, input.config),
  ];
}

function resolvePositionSizeUsd(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

function resolveTrailingStopPct(value: number | undefined): number | null {
  return finitePositive(value) ? Math.min(value, 1) : null;
}

function resolveTakeProfitPct(
  enabled: boolean | undefined,
  value: number | undefined,
): number | null {
  return enabled === true && finitePositive(value) ? value : null;
}

function resolveSwapCostUsd(
  positionSizeUsd: number | null,
  costPct: number | undefined,
): number | null {
  if (positionSizeUsd === null || positionSizeUsd <= 0 || !finiteNonNegative(costPct)) return null;
  return positionSizeUsd * costPct;
}

function resolveTxFeeUsd(value: number | undefined): number | null {
  return finiteNonNegative(value) ? value : null;
}

function resolvePoolSymbol(snapshot: PreviewPoolSnapshot | null): string | null {
  if (snapshot === null) return null;
  return snapshot.tokenXSymbol !== undefined && snapshot.tokenYSymbol !== undefined
    ? `${snapshot.tokenXSymbol}/${snapshot.tokenYSymbol}`
    : null;
}

/**
 * Build the structured preview for a proposed action. Pure: every input is
 * explicit, so the same proposal + snapshot + config always renders the same
 * card (tests pin the quantized math).
 */
export function buildProposalPreview(input: ProposalPreviewInput): ProposalPreview {
  const snapshot = input.snapshot;
  const geometry =
    snapshot === null
      ? null
      : buildGeometry({
          action: input.action,
          snapshot,
          rebalanceParams: input.rebalanceParams,
          entryRangeHalfWidthBins: input.entryRangeHalfWidthBins,
        });
  const ageMs = snapshotAgeMs(snapshot, input.nowMs);
  const positionSizeUsd = resolvePositionSizeUsd(input.positionSizeUsd);
  const effectiveStopLossPct = resolveEffectiveMaxPositionLossPct({
    config: input.config,
    depositMode: geometry?.depositMode ?? null,
  });
  const warnings = uncapturedWarnings({
    action: input.action,
    snapshot,
    ageMs,
    paperTrading: input.paperTrading,
    positionSizeUsd,
    config: input.config,
    effectiveStopLossPct,
    geometry,
  });
  return {
    action: input.action,
    poolAddress: input.poolAddress,
    poolSymbol: resolvePoolSymbol(snapshot),
    mode: input.paperTrading ? "paper" : "live",
    generatedAtMs: input.nowMs,
    snapshotAgeMs: ageMs,
    geometry,
    positionSizeUsd,
    estimatedRentSol: ESTIMATED_RENT_SOL,
    recommendedReserveSol: RECOMMENDED_RESERVE_SOL,
    estimatedTxFeeUsd: resolveTxFeeUsd(input.config.harvestTxCostUsdEst),
    estimatedSwapCostUsd: resolveSwapCostUsd(positionSizeUsd, input.config.runnerSwapCostPct),
    effectiveStopLossPct,
    trailingStopPct: resolveTrailingStopPct(input.config.trailingStopPct),
    takeProfitPct: resolveTakeProfitPct(input.config.takeProfitEnabled, input.config.takeProfitPct),
    warnings,
    previewSnapshot: snapshot === null ? null : validPreviewSnapshot(snapshot),
  };
}

function validAnchor(
  anchor: ProposalPreviewSnapshot | null | undefined,
): anchor is ProposalPreviewSnapshot {
  return (
    anchor !== null &&
    anchor !== undefined &&
    Number.isInteger(anchor.activeBinId) &&
    Number.isFinite(anchor.currentPrice) &&
    anchor.currentPrice > 0 &&
    Number.isFinite(anchor.capturedAtMs)
  );
}

function validLatest(latest: ProposalStalenessInput["latestSnapshot"]): latest is {
  readonly activeBinId: number;
  readonly currentPrice: number;
  readonly observedAtMs: number;
} {
  return (
    latest !== null &&
    latest !== undefined &&
    Number.isInteger(latest.activeBinId) &&
    Number.isFinite(latest.currentPrice) &&
    latest.currentPrice > 0 &&
    Number.isFinite(latest.observedAtMs)
  );
}

function resolveMaxPriceDriftPct(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_PREVIEW_MAX_PRICE_DRIFT_PCT;
  }
  return value;
}

/**
 * Compare a proposal's preview anchor with the newest pool snapshot.
 *
 * Fail-open by design: a missing/corrupt anchor or snapshot returns
 * `stale: false` with an explanatory note, so offline CLI/unit workflows never
 * break and a human can still approve an intent that was never previewed.
 */
export function evaluateProposalStaleness(input: ProposalStalenessInput): ProposalStalenessResult {
  const anchor = input.previewSnapshot;
  if (!validAnchor(anchor)) {
    return {
      stale: false,
      priceDriftPct: null,
      binDrift: null,
      ageMs: null,
      note: "No preview snapshot recorded: price-drift recheck skipped.",
    };
  }
  const ageMs = Math.max(0, input.nowMs - anchor.capturedAtMs);
  const maxAgeMs = input.maxAgeMs === undefined ? DEFAULT_PREVIEW_MAX_AGE_MS : input.maxAgeMs;
  if (maxAgeMs > 0 && ageMs > maxAgeMs) {
    const ageMinutes = (ageMs / 60_000).toFixed(1);
    const limitMinutes = (maxAgeMs / 60_000).toFixed(1);
    return {
      stale: true,
      code: "preview_expired",
      reason: `Preview snapshot is ${ageMinutes} min old (limit ${limitMinutes} min): re-preview the proposal for a fresh price anchor.`,
      priceDriftPct: null,
      binDrift: null,
      ageMs,
    };
  }
  const latest = input.latestSnapshot;
  if (!validLatest(latest)) {
    return {
      stale: false,
      priceDriftPct: null,
      binDrift: null,
      ageMs,
      note: "No usable current pool snapshot: price-drift recheck skipped.",
    };
  }
  if (latest.observedAtMs <= anchor.capturedAtMs) {
    return {
      stale: false,
      priceDriftPct: null,
      binDrift: null,
      ageMs,
      note: "Latest pool snapshot is not newer than the preview: price-drift recheck skipped.",
    };
  }
  const priceDriftPct = Math.abs(latest.currentPrice - anchor.currentPrice) / anchor.currentPrice;
  const binDrift = latest.activeBinId - anchor.activeBinId;
  const maxPriceDriftPct = resolveMaxPriceDriftPct(input.maxPriceDriftPct);
  if (priceDriftPct > maxPriceDriftPct) {
    return {
      stale: true,
      code: "price_moved_preview_again",
      reason: `Pool price moved ${(priceDriftPct * 100).toFixed(2)}% since the preview (limit ${(maxPriceDriftPct * 100).toFixed(0)}%): ${formatUsd(anchor.currentPrice)} → ${formatUsd(latest.currentPrice)}.`,
      priceDriftPct,
      binDrift,
      ageMs,
    };
  }
  return { stale: false, priceDriftPct, binDrift, ageMs, note: null };
}
