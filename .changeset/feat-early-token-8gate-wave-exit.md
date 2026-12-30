---
"prism-liquidity-agent": minor
---

feat(early-token): add pure fail-closed 8-gate discovery filter and wave-riding exit state machine (Issue #554 Slice 1)

Adds two standalone, zero-IO pure modules:

- `engine/early-token-gates.ts`: evaluates 8 ordered early-token discovery
  gates (measured TVL floor, market-cap/FDV band, age window, holder count and
  top-10 concentration cap, authority/rug safety, turnover authenticity band,
  buy/sell order-flow ratio with trade-count floor, 1h overextension ceiling
  with 5m anti-knife floor). Each gate returns `pass | fail |
  unknown-fail-closed` with structured reasons; any missing/null/NaN/non-finite
  input fails closed as `unknown:<gate>` and unmeasured (`heuristic`) stats are
  rejected. Comparisons quantize to micro-USD, basis points, milliseconds, and
  parts-per-million.
- `engine/wave-riding-exit.ts`: deterministic exit state machine with
  monotonically ratcheting trailing profit floor (tightening after the surge
  threshold), arming at `armProfitBps`, and fixed exit priority (hard loss-cap
  sovereignty, wave exhaustion after min hold, trailing floor, max-hold).
  Invalid or non-finite observations return `hold-unknown` without corrupting
  `peakPnlBps` or lowering `floorBps`.

No live engine wiring or default change; tests in
`bench/early-token-wave-exit.test.ts`.
