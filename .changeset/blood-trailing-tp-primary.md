---
"prism-liquidity-agent": minor
---

Make the `trailing-tp` Blood kernel family Blood primary: the live trailing take-profit gate in the cycle exit evaluation and the 30 s position-risk watchdog now quantizes USD to integer micro-USD and activation/drop fractions to basis points at the edge and dispatches `trailing_tp_armed` + `trailing_tp_fires` through the shared primary batch path with no TypeScript twin (the mirrored TypeScript predicate is deleted). Worker absence, malformed responses, invalid trail bands and out-of-grid projections fail safe (no EXIT), with a 60 s post-timeout cooldown so repeated worker hangs cannot delay later protective checks; display P&L fields and the `[trailing-tp]` reasoning string stay host projections.
