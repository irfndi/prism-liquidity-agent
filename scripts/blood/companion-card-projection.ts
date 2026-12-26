// Shared flat wire document for the W16 companion-card frame.
//
// The TS renderer takes a discriminated union (`engine/companion-cards.ts`);
// the Blood frame decodes one flat JSON struct (`native/blood/companion_card_frame.blood`).
// The fixture generator flattens a union document into the wire shape and the
// parity driver hydrates it back, so the two lanes share one contract.
import type {
  CompanionCardDocument,
  CompanionCardPeriod,
  CompanionCardPosition,
  CompanionCardPrivacy,
  CompanionCardTotals,
} from "../../engine/companion-cards.js";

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

/** Flatten a union document into the single wire shape the Blood frame decodes. */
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

/** Hydrate the wire shape back into the union the TS renderer consumes. */
export function hydrateCompanionCard(flat: CompanionCardFlatDocument): CompanionCardDocument {
  if (flat.card === "open") {
    return { card: "open", positions: flat.positions, totals: flat.totals };
  }
  return {
    card: "pnl",
    period: flat.period,
    privacy: flat.privacy,
    hideTipHint: flat.hide_tip_hint,
    closedPositions: flat.closed_positions,
    winRateBps: flat.win_rate_bps,
    realizedPnlUsdCents: flat.realized_pnl_cents,
    realizedPnlBps: flat.realized_pnl_bps,
    capitalUsdCents: flat.capital_cents,
    feesEarnedUsdCents: flat.fees_earned_cents,
    bestTradeUsdCents: flat.best_trade_cents,
    worstTradeUsdCents: flat.worst_trade_cents,
  };
}
