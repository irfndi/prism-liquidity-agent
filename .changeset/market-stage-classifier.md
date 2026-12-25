---
"prism-liquidity-agent": minor
---

feat(market-stage): add pure deterministic market-stage classifier (Issue #574 Slice 1)

Adds `engine/market-stage.ts`, an observation-only, zero-IO classifier returning
`growth`, `reversal`, `crash`, `thin`, or `unknown` from a pre-fetched SOL/USD
daily series, measured datapi aggregate fee altitude vs its trailing baseline,
cross-pool herding (`assessHerding`), and optional drawdown/ATR crash inputs.
Missing or non-finite required signals resolve to `unknown` with explicit
`known` flags and deterministic reasons; crash has highest precedence, thin
requires sustained low measured fee altitude, reversal covers herding or a
confirmed SOL downtrend, and growth requires a confirmed uptrend plus healthy
measured fee altitude. No gate, sizing, exit, risk, or engine-loop wiring is
changed.
