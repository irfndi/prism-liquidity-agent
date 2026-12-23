---
"prism-liquidity-agent": minor
---

Make the ENTER volume-authenticity floor a real knob.

The ENTER candidate gate compared volume authenticity against a hardcoded 0.8
constant while the visible knob (VOLUME_AUTH_THRESHOLD, default 0.70) drove only
the pre-filter skip and the volume-authenticity EXIT. An operator lowering the
knob changed nothing and no audit row said why; the `[candidate-gate]` row
reported `required: 0.8`, a threshold no config value could move.

- New config key ENTRY_VOLUME_AUTH_MIN (default 0.85) is the ENTER floor at every
  candidate-gate site (live ENTER, idle-redeploy capture, replay). It is raised to
  VOLUME_AUTH_THRESHOLD — with a recorded config warning naming both values — when
  configured below it, so the stricter gate can never sit under the looser one.
- The volume-authenticity leg is now inclusive (auth >= floor). The score is a sum
  of fixed penalties, so its reachable tiers are 1.00 / 0.85 / 0.80 / 0.70 / …; the
  old strict `>` made the floor's own value unaddressable (0.70 could never admit a
  0.70 print). The shipped default 0.85 is the SAME bar as the old strict `> 0.8`
  on every reachable tier, so nothing changes at default; an operator can now set
  0.80 to admit the fee-rate-outlier tier, or 0.70 for the turnover tier.
- The other candidate legs (fee/IL ×1.5, bin utilization 0.4, TVL ×2) stay strict —
  they are multipliers, not operator-set thresholds, and their floors derive from
  MIN_FEE_IL_RATIO / MIN_POOL_TVL_USD.
- Lean kernel `candidate_gates` takes the floor as an operand instead of the
  embedded 0.8, with laws for at-floor (passes), one basis point under (fails)
  and an operand-governs case, and the TS/Lean parity vectors pass the same value.
