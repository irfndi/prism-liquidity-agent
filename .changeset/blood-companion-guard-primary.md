---
"prism-liquidity-agent": patch
---

Blood: flip the companion chat command guard (`companion-guard`) to the Blood kernel as the primary and only decision computation, dispatched through the shared primary batch path regardless of the worker/shadow flags. Delete the duplicated TypeScript evaluation oracle (`evaluateCompanionCommandGuard` / `authorizeCompanionCommand`) from `engine/companion-guard.ts`, keeping the frozen command-code/verdict tables, hard-blocked key set and config-key/request projection data, and migrate every caller to `authorizeCompanionCommandKernel`. Worker-unavailable, malformed and non-integer-input failures fail CLOSED to verdict `unknown-command` (denied, no confirmation prompt). The frozen fixtures, parity harness, oracle copy and Lean twins remain.
