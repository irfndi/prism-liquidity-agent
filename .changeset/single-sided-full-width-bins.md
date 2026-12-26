---
"prism-liquidity-agent": patch
---

Preserve the full requested position width when a normal symmetric entry executes as a balance-driven single-sided Y (SOL) or X deposit. A symmetric 69-bin range now becomes `[active - 68, active]` (Y) or `[active, active + 68]` (X) instead of being clipped to 35 bins, capped at the 70-bin Meteora position account. Explicit forced single-sided bands (runner, hot-window SOL bid, sol-bid research, maker unwind) and already one-sided bands keep their exact bounds.
