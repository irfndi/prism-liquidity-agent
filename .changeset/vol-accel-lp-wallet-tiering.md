---
"prism-liquidity-agent": minor
---

feat(entry): default-off volume acceleration + LP-wallet tiering ENTER gate (Wave A G7)

Two inert-by-default ENTER knobs, implemented as the `vol-accel-lp-tier`
TS → Lean → Blood integer kernel family:

- `ENTRY_MIN_VOLUME_ACCEL_RATIO` (default `0` = off): the pool's measured 1h
  volume must cover the configured multiple of its 24h average hourly pace
  (`vol1h >= ratio × vol24h / 24`), evaluated as exact integer
  cross-multiplication in micro-USD (`vol1h × 24 × 10000 >= minAccelBps ×
  vol24h`) with no division or float drift. Unknown 1h volume or a zero 24h
  base fails OPEN; a below-floor print skips the ENTER with an audited
  `[vol-accel]` row.
- `ENTRY_LP_WALLET_TIERING_ENABLED` (default `false` = off): a KNOWN
  LP-wallet count `< 20` skips the ENTER (`[lp-wallet-tier]`), `20..49`
  multiplies the FINALIZED ticket by 5000 bps and `>= 50` keeps it full. An
  unknown count fails OPEN (the Data API payloads carry no LP-wallet count
  today, so the tier stays inert until a provider supplies one — never
  proxied from holders).

The multiplier is shrink-only by construction (`<= 10000` bps), applied in the
ENTER execution tail after sizing and before the exit-impact probe; EXIT,
REBALANCE, settlement and risk gates never read it. Zero DB migrations and no
live config changes. The Lean twin (`vol_accel_lp_tier` with default-off,
fail-open, shrink-only and tier-exactness laws), the Blood family (36-row
fixture table, oracle/parity/generator, `blood test` cases, probe registration)
and `bench/lean-parity.test.ts` / `bench/vol-accel-lp-tier.test.ts` cover the
three oracles.
