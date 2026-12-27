---
"prism-liquidity-agent": minor
---

Add opt-in risk-budget and fractional-Kelly LP position sizing. `RISK_BUDGET_MAX_TRADE_RISK_PCT` caps every normal/fallen-angel entry so a stop-out loses at most that fraction of account equity, counting both the stop distance and modeled round-trip swap/tx drag (the stop is the widest configured loss cap, so wider single-sided bids size down automatically). `KELLY_SIZING_ENABLED` scales tickets by a conservative fraction of the closed-ledger Kelly edge (`KELLY_FRACTION_MULTIPLIER`, default 0.25, hard-capped at 0.5) after a 20-priced-trade minimum sample: a non-positive edge throttles to 0.25x and a confirmed edge restores up to 1x. Both knobs default off (byte-identical sizing), are DB-settable, and act as strict ceilings — neither can ever raise a ticket above `MAX_ENTRY_SIZE_USD`.
