---
"prism-liquidity-agent": minor
---

Make the `copy-signal` and `rebalance-force` Blood kernel families primary on the live paths (Phase 4 batch 20): the Blizz disqualification/boost predicates and the copy-signal v2 follower action mapping dispatch the Blood `copy-signal` kernels over integer codes, and the crystallization debit, minimum-benefit gate and recovery-force carry guard dispatch the Blood `rebalance-force` kernels over cent/bps projections. The mirrored TypeScript predicates (`isBlizzDisqualified`, `blizzBoostIncluded`, the inline follower action map, `adjustedRebalanceBenefitUsd`, `phase2RebalanceVerdict`) are deleted; envelope verification/sizing, the float probability compare and the effective minimum-benefit floor stay TypeScript, and the committed fixtures plus frozen oracles remain the parity contract.
