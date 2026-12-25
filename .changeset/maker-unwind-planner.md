---
"prism-liquidity-agent": minor
---

Add the normal-lane maker-unwind planner and deterministic A/B benchmark.

- **Pure policy kernel (`engine/maker-unwind.ts`)**: integer-exact `evaluateMakerUnwind` places a single-sided Ask BidAsk range strictly above the active bin (`[activeBinId + minOffsetBins, + widthBins - 1]`) when a position filled out-of-range below and the taker-impact + maker-fee savings clear conservative gas overhead by `minExpectedSaveBps` (must be non-negative, and the net edge must be >= 0), holds an active window until timeout, and always falls back to `force-taker-exit` on loss-cap breach, timeout, downside break, quote/stable or empty X leg, disabled config, or malformed/inverted inputs. `enabled` defaults false for future opt-in live wiring.
- **Deterministic A/B benchmark (`ops/maker-unwind-ab.ts`, `bun run maker-unwind-ab --json`)**: compares immediate taker exit against the maker-unwind policy across post-dip bounce, mean-reverting chop, slow-bleed timeout, and flash-crash loss-cap canonical trajectories, using SDK ascending Ask BidAsk bin weights, geometric compounded bin thresholds/proceeds, and exact mid-interval timeout deadlines on the last-observed price, reporting per-regime and aggregate net PnL, fee retention, worst-case loss, and average unwind duration.
- **Tests (`bench/maker-unwind.test.ts`)**: exhaustive safety-invariant unit tests, fast-check property tests for exit sovereignty / timeout / above-active geometry, and deterministic A/B assertions (bounce + chop improve net PnL and fee retention; flash-crash exits on the loss-cap mark trigger with exit taker impact and gas applied on top, staying within the cap under the canonical fee input; slow-bleed never hangs past timeout).
