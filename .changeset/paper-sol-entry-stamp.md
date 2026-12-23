---
"prism-liquidity-agent": patch
---

Paper entry SOL stamp: a paper ENTER no longer carries the static SOL_PRICE_USD
fixture as its entry SOL price. When the cycle had no validated cycle SOL price
the paper path stamped that config value into `entry_sol_price_usd`, which
contradicts the documented contract for that column (it is an event-time
measurement, never the config fixture) and — because the SOL-denominated launch
take-profit compares exit proceeds at a validated live SOL price against the
entry basis at the stamped entry price — turned the denomination ratio into a
phantom SOL move. With the shipped fixture of 150 against a roughly $59 market,
a +15% SOL take-profit fired at a 54.6% loss. Paper now matches live ENTER:
stamp the validated cycle price, else NULL (SOL-denominated figures stay
unknown). No live path changes.
