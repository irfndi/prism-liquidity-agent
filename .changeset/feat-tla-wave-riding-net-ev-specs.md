---
"prism-liquidity-agent": patch
---

Add two pure-Everystate TLA+ specifications with fixed models and 9 negative controls: `native/tla/WaveRidingExit.tla` (Issue #554 M1 wave-riding exit state machine aligned 1:1 with `engine/wave-riding-exit.ts` — security-breach and hard-stop exit sovereignty, monotonic peak, deterministic ratcheting trailing floor, and fail-closed unknown observations) and `native/tla/NetEvEntryGate.tla` (PR #1319 Wave 5 unified Net-EV entry gate — unknown fail-closed, below-MinNet and low fee/cost ratio including measured zero-cost branch never enter, and EXIT never blocked by the ENTER-only gate), all 11 configs registered in `scripts/tla-verify.sh`.
