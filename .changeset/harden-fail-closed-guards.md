---
"prism-liquidity-agent": patch
---

Close fail-open paths found in the deep audit: stale Jupiter/GoPlus hard-risk signals now survive repeated failed refreshes past the TTL (cache pruning removed, bounded entries retained); failed exit-cooldown writes latch a per-process fail-closed ENTER block and failed TP re-arm stamps fall back to the normal cooldown; proposal structural gates trust the deterministic original decision over a harness-supplied `originalAction`; and the herding regime gate now also covers hot-window, fallen-angel, and idle-redeploy ENTER lanes.
