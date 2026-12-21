---
"prism-liquidity-agent": patch
---

Allow a once-finalized confirmed settlement group to re-finalize when its direct leg was unpriced and persisted direct-leg atomics can now be repriced (e.g. a live SOL price/price source recovered). Previously `settlementGroupReady` rejected any group whose jobs all carried `finalized_at`, making the unpriced/null booking permanent and leaving booked spot realized unactualized. The revisit path only fires when `repriceDirectLegFromAtomics` returns a newly priced direct leg, so ordinary finalized groups (and legacy overhead-unknown rows) are not rewritten or duplicated.
