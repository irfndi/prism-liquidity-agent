---
"prism-liquidity-agent": minor
---

Wire the wave-riding exit state machine (`engine/wave-riding-exit.ts`) into the cycle exit evaluator behind the opt-in `WAVE_RIDING_EXIT_ENABLED` flag (default `false`, paper-first). Per-position `peakPnlBps`/`floorBps`/`waveArmed` state (plus the measured peak 1h fee flow used for fee-exhaustion decay) persists in SQLite metadata keyed by position id and is cleared on close, so restarts never reset the ratchet. The existing position-loss-cap and emergency exits run first and stay sovereign; stale/unknown marks and malformed persisted state fail closed without overwriting the blob.

Add the opt-in paper A/B `MARKET_STAGE_POSTURE_ENABLED` flag (default `false`, paper-first) over existing market-stage verdicts: crash → enter-halt (EXIT sovereign), thin → tighter measured fee-APR floor and 0.5× ticket scale, growth → full configured sizing and win-churn eligible, reversal/unknown → neutral no-op. The regime posture is logged in the cycle `[market-stage]` audit row and on ENTER audit rows. Legacy behavior stays byte-identical with both flags off.
