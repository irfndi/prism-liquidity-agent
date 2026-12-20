---
"prism-liquidity-agent": patch
---

Strengthen the Settlement TLA+ model (formal verification only, no production behavior change): the overhead-cover clause now bites (`EntryOverheadC` exceeds both direct-leg amounts), `jobsConfirmed` is a modeled input to finalization instead of a hardcoded true, and the actualization lane models the full plan gate (epsilon diff, measured overhead, withdrawn anchor) with its residual identity and negative-residual flag. Adds five negative controls — unconfirmed-job finalization, overhead-cover drop, actualization residual drift, actualization gate drop, and negative-residual flag suppression — each failing on exactly its named invariant, alongside the verify-settlement-composition skill coverage update.
