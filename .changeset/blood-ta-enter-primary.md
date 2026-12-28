---
"prism-liquidity-agent": patch
---

Blood: flip the cycle `[ta-gate]` ENTER damper to the Blood `exit-ta-guards` `ta_enter_blocked` kernel as the primary computation and delete the duplicated TypeScript `isTaEnterBlocked` predicate. The guard fails open (allows the normal-lane ENTER through the remaining gates, with a warning) when the Blood binary is missing, the worker crashes or times out, or the response is malformed; `TA_GATE_ENABLED=false` disables the gate without dispatching. The committed fixture expectations and the parity script remain the frozen oracle.
