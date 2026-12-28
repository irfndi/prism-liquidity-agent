---
"prism-liquidity-agent": patch
---

Blood: flip the cycle/watchdog `[tremor-exit]` gate to the Blood `tremor-exit` kernel as the primary computation and delete the duplicated `evaluateTremorStep` TypeScript state machine plus the `evaluateTremorExitTs` fallback. The gate fails safe (no exit, prior tremor state unchanged) when the Blood binary is missing, the worker crashes or times out, or the response is malformed, while disabled configs and non-finite inputs still return without dispatching. The committed fixture expectations and the parity script remain the frozen oracle.
