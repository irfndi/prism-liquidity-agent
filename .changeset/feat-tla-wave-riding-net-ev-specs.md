---
"prism-liquidity-agent": patch
---

Add two pure-Everystate TLA+ specifications with fixed models and negative controls: `native/tla/WaveRidingExit.tla` (Issue #554 M1 wave-riding ladder exit machine — security-breach and hard-stop exit sovereignty, monotonic stage/peak, ratcheting trailing floor) and `native/tla/NetEvEntryGate.tla` (PR #1319 Wave 5 unified Net-EV entry gate — unknown fail-closed, negative Net-EV and low fee/cost ratio never enter, EXIT never blocked by the ENTER-only gate), both registered in `scripts/tla-verify.sh`.
