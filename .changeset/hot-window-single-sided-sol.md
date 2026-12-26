---
"prism-liquidity-agent": minor
---

feat(hot-window): opt-in single-sided SOL below-market bid (`HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED`)

The hot-window lane's default entry is a symmetric 2-sided 50/50 deposit that an upside wick moves out of range immediately. This adds an opt-in entry shape that places a flat SOL (quote Y) ladder wholly BELOW the active bin, so the deposit is 100% SOL and the volatile token is only acquired when price actually falls into the bid.

**Knobs (OFF by default — the symmetric lane is byte-identical when disabled):**

- `HOT_WINDOW_SINGLE_SIDED_SOL_ENABLED` (boolean, default `false`).
- `HOT_WINDOW_SOL_BID_DEPTH_PCT` (number, default `0.35`, bounded `0.05`–`0.80`): lower-edge price drop from the active bin as a FRACTION (`0.49` == −49%), matching the `SOL_BID_RESEARCH_DEPTH_PCT` convention.

**Geometry (`engine/hot-window-sol-bid.ts`, pure):**

- The band's upper edge is `activeBinId − 2`: strictly below market (`−1`) plus the `entry-range-guard` empty-bin margin a forced single-sided band must keep (a flush `−1` band is refused by the adapter, so a live-capable bid cannot end at `−1`).
- The lower edge is `activeBinId − ceil(ln(1/(1−depth))/ln(1+binStep/10⁴))`; the price drop at bin offset `−k` is `1 − (1 + binStep/10_000)^−k`.
- **70-bin cap:** one Meteora position holds at most `MAX_SINGLE_POSITION_WIDTH_BINS` (70) bins. A −49% bid needs 68 bin offsets at `binStep=100` (fits) but 135 at `binStep=50` — a wider-than-feasible request is REFUSED with an audited `[hot-window-sol-bid]` reason naming the required offsets, the cap and the max achievable depth at that bin step (≈30% at `binStep=50`), never silently shrunk. The ENTER is skipped capacity-style at the ENTER quality gates and at dispatch.
- A pool whose quote leg is not SOL is refused before any decision (`[hot-window-sol-bid] … requires token Y = SOL`), never funded single-sided in the wrong token.
- The deposit uses the lane's `HOT_WINDOW_ENTRY_STRATEGY_TYPE` shape (default `spot`, matching the flat deep-bid research lane).

**Exit lifecycle fix (`engine/hot-window.ts`):** a below-market bid opens ABOVE its own range, so the old "any out-of-range reading ⇒ exit" rule would have closed it on the very next cycle. For bid positions the OOR verdict is now geometric (`classifyOorSide`): an unfilled bid above the band keeps resting, a lower-edge breach stops out (the bid was blown through), a filled-and-recovered bag exits, and an in-range bid accrues fees until the timebox. Fill evidence is restart-safe: a booked fee or a persisted pool snapshot whose active bin sat inside the band since entry (`existsSnapshotInBinRange`). Classification reads persisted columns only (`position_mode = 'hot-window'` + the leg-implied deposit mode `entry_amount_x_usd = 0` + positive `entry_amount_y_usd`, via the shared `entryDepositModeFromLegs`). The daily-loss halt, the timebox, and — newly re-armed for bids — `[position-loss-cap]`, `[il-dominance]` and `[depeg]`/`[liquidity-drain]` still fire (the hot lane owns the pool, so those generic-exit arms are re-applied in a bid-scoped sovereign overlay). Symmetric hot positions keep their exact prior behavior.

**Paper + live plumbing:** the lane attaches the shared explicit `BelowSpotBidAskPlan` (renamed/widened from `NormalBelowSpotBidAskPlan`, `strategySpec` now the lane's `HOT_WINDOW_ENTRY_STRATEGY_TYPE`) carrying the exact `lowerBinId`/`upperBinId` and `forceSingleSided: "y"`; the ENTER quality gates validate it (`[hot-window-sol-bid]` refusal for a non-SOL quote, a forced-X side, a band not strictly below market, or more than 70 bins) and both executors already prefer its bounds/side, so the screened range, the funded range and the recorded range cannot drift. Entry-prep receives `onlySide: "y"` and the adapter `forceSingleSided: "y"` through that same plan (and `entrySingleSidedSide`). Paper entry costs no longer charge a phantom entry swap for a forced single-sided deposit (the deposit leg is already in the wallet), and paper marks use the outside-anchor CLMM path so a filled bid's real IL is visible instead of hidden behind a flat HODL.

`SOL_BID_RESEARCH_ENABLED` stays fully isolated: the research lane's config load gate, its band math, its cost model and its hot-lane suppression are untouched, and replay now refuses (`--source replay`) when the new bid lane is enabled because the replay driver does not model the bid geometry.
