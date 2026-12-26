---
"prism-liquidity-agent": patch
---

Reject impossible position-share/bin-supply shapes in the sliced position mark: a positive share in a zero-supply bin or a share larger than the bin's total supply now returns null instead of inflating or under-reporting the mark, and a desynced pool's cached ±20 bins-around window is dropped and retried once from fresh bin-array slices before the full SDK fallback. Add a trailing-equity peak plausibility guard (max 5× `max(priorPeak, depositedUsd)` per verified step, non-finite/non-positive observations never advance) so one glitched mark can no longer latch a 1,489× peak and trip the trailing stop on the next real mark; rejections log pool, position, deposit, prior peak and observed equity.
