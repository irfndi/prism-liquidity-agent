---
"prism-liquidity-agent": patch
---

Fix the exit-impact gate failing open on thin pools. `quoteSwap` rejected any real Jupiter quote above the 100bps execution impact cap, so the AX-X exit-impact probe swallowed those quotes as `unavailable` and let exactly the high-impact pools it exists to block through (paper `HOT_WINDOW` INFR 3.9% / BCAT 5.9%). Add an explicit read-only `forMeasurementOnly` quote request: it skips only the impact cap (all other quote validation still applies), while `prepareSwap`/`simulateSwap`/`submitSwap` always re-enforce the hard cap so a measurement quote can never execute. The probe now requests measurement quotes and classifies the real output; a confirmed price-impact-cap refusal maps to `exceeds` instead of failing open, while transport/HTTP/429/timeout failures still resolve to `unavailable`.
