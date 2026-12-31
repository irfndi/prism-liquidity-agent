---
"prism-liquidity-agent": patch
---

Add the `NormalBidAskFlip` pure-Everystate TLA+ lifecycle spec (fixed + five single-defect negative controls) for the normal-lane below-spot SOL Bid → maker-unwind Ask flip, pin it end-to-end in `bench/normal-bidask-maker-flip.test.ts`, and harden the maker-unwind wiring's fee-included PnL percentage, base-fee, and non-finite relist-gas/SOL-price domain guards.
