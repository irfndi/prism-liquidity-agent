/**
 * Proposed venue allocation policy — DEFAULT-OFF, paper A/B only.
 *
 * This is a proposal for how capital could be routed between paper venues once
 * the evidence clears the bars below. Nothing in the live or paper runtime
 * reads it: `enabled` is `false`, and the read-only evaluator in
 * `engine/venue-allocation.ts` is the only consumer. Enabling it is a separate,
 * explicit decision that no live strategy default, risk gate or server config
 * inherits from this file.
 *
 * The bars are deliberately stricter than the diagnostic scorecard's
 * `promotionReady` flag: promotion requires enough priced closes for a
 * 95% lower bound on mean PnL per close to sit above zero, plus a one-week
 * observation window so a single hot day cannot promote a venue.
 */
export interface VenueAllocationPolicy {
  readonly enabled: boolean;
  readonly mode: "paper-ab";
  readonly confidenceLevelPct: 95;
  readonly evidence: {
    /** Below this many priced closes no verdict is issued in either direction. */
    readonly minPricedClosesForVerdict: number;
    /** Promotion needs at least this many priced closes. */
    readonly minPricedClosesForPromotion: number;
    /** Unpriced closes above this share of all closes block promotion. */
    readonly maxUnpricedSharePct: number;
    /** Promotion needs at least this many days between first and last priced close. */
    readonly minObservationDaysForPromotion: number;
  };
  readonly promotion: {
    readonly minProfitFactor: number;
    readonly maxDrawdownPct: number;
  };
  readonly demotion: {
    /** A hard risk stop: drawdown above this demotes regardless of the CI. */
    readonly maxDrawdownPct: number;
  };
  readonly allocation: {
    readonly controlArm: "equal-weight-all-paper-venues";
    readonly treatmentArm: "equal-weight-promoted-venues-only";
    /**
     * Hard per-venue capital ceiling in basis points. No routed venue may take
     * more than this share, and the router never allocates past 10,000 bps in
     * total (`venue_router_conserves_capital` in the Lean laws).
     */
    readonly maxVenueWeightBps: number;
  };
}

export const VENUE_ALLOCATION_POLICY: VenueAllocationPolicy = {
  enabled: false,
  mode: "paper-ab",
  confidenceLevelPct: 95,
  evidence: {
    minPricedClosesForVerdict: 20,
    minPricedClosesForPromotion: 50,
    maxUnpricedSharePct: 5,
    minObservationDaysForPromotion: 7,
  },
  promotion: {
    minProfitFactor: 1.2,
    maxDrawdownPct: 20,
  },
  demotion: {
    maxDrawdownPct: 25,
  },
  allocation: {
    controlArm: "equal-weight-all-paper-venues",
    treatmentArm: "equal-weight-promoted-venues-only",
    maxVenueWeightBps: 5_000,
  },
};
