---
"prism-liquidity-agent": minor
---

Add a Fabriq-aligned internal LP score diagnostic to `prism report`: month-to-date UTC closed-position scoring in SOL and USD with the documented five dimensions/weights (profit earned 30 / capital efficiency 20 / fee efficiency 20 / consistency 15 / loss control 15), fee breakdown, retained-fee and profit-source metrics, coverage exclusions, and win-rate/consistency/loss-control evidence. Clearly marked as an internal heuristic (Fabriq's exact curves are not public), additive to the frozen report JSON contract, and read-only with no execution or risk-gate changes.
