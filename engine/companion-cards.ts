/**
 * Deterministic companion chat cards: validated documents plus the Blood renderer.
 *
 * `/open` renders the open-position summary and `/pnl` renders a shareable
 * realized-PnL card for Telegram / Discord / Slack. Every USD amount arrives as
 * integer cents and every percentage as integer basis points, so the output is
 * byte-for-byte reproducible. No wallet address, RPC URL, secret, filesystem
 * path or clock is ever rendered — the document is the whole input.
 *
 * The card text is rendered in Blood (`native/blood/companion_card_frame.blood`,
 * the `companion-card` subcommand) from the flattened wire document, and frozen
 * as goldens (`native/blood/fixtures/companion-card-*.golden.txt`).
 * `scripts/blood/parity-companion-card.ts` diffs the Blood binary against those
 * goldens, and the renderer fails honestly when no Blood binary resolves.
 *
 * Privacy: the `/pnl` card supports `percent` mode, which hides every USD
 * figure (the output then contains no `$` at all) and keeps the percentage
 * return. A voluntary tip hint can be hidden with `hideTipHint`; the tip
 * destination is deliberately NOT part of the card (the operator shares it
 * out of band), so a shared card can never leak a wallet address. Every card
 * ends with `Powered by Prism`.
 */

import { requireBloodFrame } from "./blood-binary.js";

type CompanionCardLane = "normal" | "hot-window" | "launch" | "fallen-angel";
type CompanionCardRangeStatus = "in-range" | "below-range" | "above-range" | "unknown";
export type CompanionCardPeriod = "all-time" | "7d" | "30d" | "90d";
export type CompanionCardPrivacy = "usd" | "percent";

interface CompanionCardPosition {
  /** Printable-ASCII pair label, e.g. `SOL/USDC`. */
  readonly pair: string;
  readonly lane: CompanionCardLane;
  /** Range state from the latest observed pool bin; `unknown` never fabricates in-range. */
  readonly rangeStatus: CompanionCardRangeStatus;
  readonly entryUsdCents: number;
  readonly currentUsdCents: number;
  readonly feesUsdCents: number;
  readonly unrealizedPnlUsdCents: number;
  /** Position unrealized PnL in basis points of entry (10_000 = +100%). */
  readonly unrealizedPnlBps: number;
  readonly ageMinutes: number;
}

interface CompanionCardTotals {
  readonly entryUsdCents: number;
  readonly currentUsdCents: number;
  readonly feesUsdCents: number;
  readonly unrealizedPnlUsdCents: number;
  readonly unrealizedPnlBps: number;
}

export interface CompanionOpenCardDocument {
  readonly card: "open";
  readonly positions: ReadonlyArray<CompanionCardPosition>;
  readonly totals: CompanionCardTotals;
}

export interface CompanionPnlCardDocument {
  readonly card: "pnl";
  readonly period: CompanionCardPeriod;
  readonly privacy: CompanionCardPrivacy;
  readonly hideTipHint: boolean;
  readonly closedPositions: number;
  /** Wins / decided closes in basis points (10_000 = 100%). */
  readonly winRateBps: number;
  readonly realizedPnlUsdCents: number;
  /** Realized PnL in basis points of deployed capital (10_000 = +100%). */
  readonly realizedPnlBps: number;
  readonly capitalUsdCents: number;
  readonly feesEarnedUsdCents: number;
  readonly bestTradeUsdCents: number;
  readonly worstTradeUsdCents: number;
}

export type CompanionCardDocument = CompanionOpenCardDocument | CompanionPnlCardDocument;

/** Bot-facing `/open` input: floats from `GET /v1/positions` (or `prism portfolio --json`). */
export interface CompanionOpenCardPositionInput {
  readonly pair: string;
  readonly lane: CompanionCardLane;
  readonly inRange: boolean | null;
  readonly oorSide: "above" | "below" | null;
  readonly entryUsd: number;
  readonly currentUsd: number;
  readonly feesUsd: number;
  readonly unrealizedPnlUsd: number;
  readonly unrealizedPnlPct: number;
  readonly ageMinutes: number;
}

/** Bot-facing `/pnl` input: settled performance a bot formats into a share card. */
export interface CompanionPnlCardInput {
  readonly period: CompanionCardPeriod;
  readonly privacy?: CompanionCardPrivacy;
  readonly hideTipHint?: boolean;
  readonly closedPositions: number;
  readonly winRatePct: number;
  readonly realizedPnlUsd: number;
  readonly realizedPnlPct: number;
  readonly capitalDeployedUsd: number;
  readonly feesEarnedUsd: number;
  readonly bestTradeUsd: number;
  readonly worstTradeUsd: number;
}

function requireSafeInteger(value: number, label: string, minimum: number): number {
  if (!Number.isSafeInteger(value) || value < minimum) {
    throw new Error(`companion card ${label} must be a safe integer >= ${minimum}: ${value}`);
  }
  return value;
}

function requireSignedSafeInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value)) {
    throw new Error(`companion card ${label} must be a safe integer: ${value}`);
  }
  return value;
}

function usdToCents(usd: number, label: string): number {
  if (!Number.isFinite(usd)) {
    throw new Error(`companion card ${label} must be finite: ${usd}`);
  }
  return requireSignedSafeInteger(Math.round(usd * 100), label);
}

function pctToBps(pct: number, label: string): number {
  if (!Number.isFinite(pct)) {
    throw new Error(`companion card ${label} must be finite: ${pct}`);
  }
  return requireSignedSafeInteger(Math.round(pct * 100), label);
}

const PAIR_LABEL_RE = /^[\x20-\x7E]{1,32}$/;

function requirePairLabel(pair: string): string {
  if (!PAIR_LABEL_RE.test(pair)) {
    throw new Error(`companion card pair label must be 1-32 printable ASCII chars: ${pair}`);
  }
  return pair;
}

function rangeStatusOf(
  inRange: boolean | null,
  oorSide: "above" | "below" | null,
): CompanionCardRangeStatus {
  if (inRange === true) return "in-range";
  if (inRange === false && oorSide === "below") return "below-range";
  if (inRange === false && oorSide === "above") return "above-range";
  return "unknown";
}

/** Build a validated `/open` document from float inputs, computing the totals. */
export function buildCompanionOpenCard(
  positions: ReadonlyArray<CompanionOpenCardPositionInput>,
): CompanionOpenCardDocument {
  let entryUsdCents = 0;
  let currentUsdCents = 0;
  let feesUsdCents = 0;
  let unrealizedPnlUsdCents = 0;
  const rendered: CompanionCardPosition[] = [];
  for (const position of positions) {
    const entry = usdToCents(position.entryUsd, "entryUsd");
    const current = usdToCents(position.currentUsd, "currentUsd");
    const fees = usdToCents(position.feesUsd, "feesUsd");
    const pnl = usdToCents(position.unrealizedPnlUsd, "unrealizedPnlUsd");
    rendered.push({
      pair: requirePairLabel(position.pair),
      lane: position.lane,
      rangeStatus: rangeStatusOf(position.inRange, position.oorSide),
      entryUsdCents: requireSafeInteger(entry, "entryUsdCents", 0),
      currentUsdCents: requireSafeInteger(current, "currentUsdCents", 0),
      feesUsdCents: requireSafeInteger(fees, "feesUsdCents", 0),
      unrealizedPnlUsdCents: pnl,
      unrealizedPnlBps: pctToBps(position.unrealizedPnlPct, "unrealizedPnlPct"),
      ageMinutes: requireSafeInteger(Math.round(position.ageMinutes), "ageMinutes", 0),
    });
    entryUsdCents += entry;
    currentUsdCents += current;
    feesUsdCents += fees;
    unrealizedPnlUsdCents += pnl;
  }
  const totalBps =
    entryUsdCents === 0 ? 0 : Math.round((unrealizedPnlUsdCents * 10_000) / entryUsdCents);
  return {
    card: "open",
    positions: rendered,
    totals: {
      entryUsdCents,
      currentUsdCents,
      feesUsdCents,
      unrealizedPnlUsdCents,
      unrealizedPnlBps: totalBps,
    },
  };
}

/** Build a validated `/pnl` document from float inputs. */
export function buildCompanionPnlCard(input: CompanionPnlCardInput): CompanionPnlCardDocument {
  const winRateBps = pctToBps(input.winRatePct, "winRatePct");
  if (winRateBps < 0 || winRateBps > 10_000) {
    throw new Error(`companion card winRatePct must be within 0-100: ${input.winRatePct}`);
  }
  return {
    card: "pnl",
    period: input.period,
    privacy: input.privacy ?? "usd",
    hideTipHint: input.hideTipHint ?? false,
    closedPositions: requireSafeInteger(Math.round(input.closedPositions), "closedPositions", 0),
    winRateBps,
    realizedPnlUsdCents: usdToCents(input.realizedPnlUsd, "realizedPnlUsd"),
    realizedPnlBps: pctToBps(input.realizedPnlPct, "realizedPnlPct"),
    capitalUsdCents: requireSafeInteger(
      usdToCents(input.capitalDeployedUsd, "capitalDeployedUsd"),
      "capitalUsdCents",
      0,
    ),
    feesEarnedUsdCents: requireSafeInteger(
      usdToCents(input.feesEarnedUsd, "feesEarnedUsd"),
      "feesEarnedUsdCents",
      0,
    ),
    bestTradeUsdCents: usdToCents(input.bestTradeUsd, "bestTradeUsd"),
    worstTradeUsdCents: usdToCents(input.worstTradeUsd, "worstTradeUsd"),
  };
}

/** The flat wire shape the Blood frame decodes (`companion_card_frame.blood`). */
export interface CompanionCardFlatDocument {
  readonly card: "open" | "pnl";
  readonly period: CompanionCardPeriod;
  readonly privacy: CompanionCardPrivacy;
  readonly hide_tip_hint: boolean;
  readonly positions: ReadonlyArray<CompanionCardPosition>;
  readonly totals: CompanionCardTotals;
  readonly closed_positions: number;
  readonly win_rate_bps: number;
  readonly realized_pnl_cents: number;
  readonly realized_pnl_bps: number;
  readonly capital_cents: number;
  readonly fees_earned_cents: number;
  readonly best_trade_cents: number;
  readonly worst_trade_cents: number;
}

const ZERO_TOTALS: CompanionCardTotals = {
  entryUsdCents: 0,
  currentUsdCents: 0,
  feesUsdCents: 0,
  unrealizedPnlUsdCents: 0,
  unrealizedPnlBps: 0,
};

/** Flatten a card document into the single wire shape the Blood frame decodes. */
export function flattenCompanionCard(doc: CompanionCardDocument): CompanionCardFlatDocument {
  if (doc.card === "open") {
    return {
      card: "open",
      period: "all-time",
      privacy: "usd",
      hide_tip_hint: false,
      positions: doc.positions,
      totals: doc.totals,
      closed_positions: 0,
      win_rate_bps: 0,
      realized_pnl_cents: 0,
      realized_pnl_bps: 0,
      capital_cents: 0,
      fees_earned_cents: 0,
      best_trade_cents: 0,
      worst_trade_cents: 0,
    };
  }
  return {
    card: "pnl",
    period: doc.period,
    privacy: doc.privacy,
    hide_tip_hint: doc.hideTipHint,
    positions: [],
    totals: ZERO_TOTALS,
    closed_positions: doc.closedPositions,
    win_rate_bps: doc.winRateBps,
    realized_pnl_cents: doc.realizedPnlUsdCents,
    realized_pnl_bps: doc.realizedPnlBps,
    capital_cents: doc.capitalUsdCents,
    fees_earned_cents: doc.feesEarnedUsdCents,
    best_trade_cents: doc.bestTradeUsdCents,
    worst_trade_cents: doc.worstTradeUsdCents,
  };
}

/**
 * Render one card document to its deterministic chat text through Blood
 * (`native/blood/companion_card_frame.blood`). Missing or failing Blood binaries
 * fail with an actionable message; `--json` emits the document without it.
 */
export function renderCompanionCard(
  doc: CompanionCardDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism bot card",
    "companion-card",
    JSON.stringify(flattenCompanionCard(doc)),
    "Run `prism bot card open --json` or `prism bot card pnl --json` to emit the card document without the renderer.",
    env,
  );
}
