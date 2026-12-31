---
"prism-liquidity-agent": patch
---

Add pure-Everystate TLA+ state-machine specs for the AX-CAP derived capital policy (`native/tla/CapitalPolicy.tla`: `CapitalPolicyFixed.cfg` plus negative controls `CapitalPolicyRefusedEnterBuggy.cfg`, `CapitalPolicyFloorBuggy.cfg`, `CapitalPolicyCeilingBuggy.cfg`, `CapitalPolicyDeployedCapBuggy.cfg`, `CapitalPolicyExitBlockedBuggy.cfg` for `RefusedNeverEnters`, `TicketRespectsFloor`, `TicketRespectsCeiling`, `DeployedRespectsCap`, `ExitNeverBlockedByCapitalRefusal`) and the win-aware daily churn cap (`native/tla/WinAwareChurnCap.tla`: `WinAwareChurnCapFixed.cfg` plus `WinAwareChurnCapLossBonusBuggy.cfg`, `WinAwareChurnCapUnpricedBonusBuggy.cfg`, `WinAwareChurnCapExceedBuggy.cfg`, `WinAwareChurnCapExitBlockedBuggy.cfg` for `LossNeverGetsWinBonus`, `UnpricedNeverGetsWinBonus`, `EntriesNeverExceedEffectiveCap`, `ExitNeverBlockedByChurnCap`), registered in `scripts/tla-verify.sh`.
