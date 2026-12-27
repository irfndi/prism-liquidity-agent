---
"prism-liquidity-agent": minor
---

Add opt-in live DLMM Pro capital-efficiency guards (all six new knobs default `0`, disabling the new gates and the range/hold/above-range overrides; measured stable-yield candidate ordering applies unconditionally whenever windowed fee data is present, falling back to `expectedFeeAprPct` when unmeasured)

- `DLMM_PRO_LIVE_RANGE_HALF_WIDTH_PCT` / `DLMM_PRO_LIVE_MAX_HOLD_HOURS` override the live range width and hold timebox (inheriting the paper values at `0`); a 3,200-tick band at 0.15 becomes 640 ticks at 0.03 on tick spacing 128.
- `DLMM_PRO_LIVE_MIN_BASE_FEE_PCT` / `DLMM_PRO_LIVE_MAX_TVL_USD` add measured base-fee and maximum-TVL admission floors (`[base-fee-floor]`, `[max-tvl]`).
- Stable multi-window measured-yield admission and candidate ordering (`engine/dlmm-pro-capital-efficiency.ts`): the MIN of the API's `fees.{1h,4h,12h,24h}` annualizations always ranks candidates (falling back to `expectedFeeAprPct` when unmeasured), and `DLMM_PRO_LIVE_OVERHEAD_PAYBACK_MULT` (when `> 0`) additionally rejects under-payback tickets (`[overhead-payback]`, fail-closed on unmeasured windows).
- `DLMM_PRO_LIVE_ABOVE_RANGE_GRACE_MS` tracks `outOfRangeAboveSinceMs` and recycles an above-range idle position with a new `above-range-idle` EXIT instead of waiting out the full timebox.
