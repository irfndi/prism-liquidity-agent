---
"prism-liquidity-agent": minor
---

LP-score lever report: `prism report` now emits `lpScore.levers.{usd,sol}`, an additive,
explicitly non-official audit of the five Fabriq-shaped dimensions. For each dimension it reports
Prism's own v2 score next to Fabriq's reported number, the missing points against the external
Fabriq snapshot (2026-12-23: 24/100 — profit <0.01, capital 8, fee 1, consistency 76, loss 73) and
the public healthy-LP example, the exact derivative of the curve (weighted points per unit of input,
evaluated at the level Fabriq reports so a saturating curve cannot flatten the lever), and the input
level the curve inverts to for the target. A ranked backlog names the real engine knob behind each
lever (`FEE_DECAY_EXIT_*`, `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES`, `MAX_ENTRY_SIZE_PCT`,
`MIN_ENTRY_SIZE_USD`, `TRAILING_STOP_PCT`, …) and labels every item measured / heuristic /
speculative, with `expectedPoints` null rather than guessed when the delta is not measurable.

The five curves and their reference constants move into `engine/lp-score-curves.ts` so both the score
and the lever derivatives use one formula; the score itself, its cohorts and every existing report
field are unchanged, and nothing in the engine reads the lever block.
