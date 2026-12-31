---
"prism-liquidity-agent": minor
---

Add continuous post-entry security re-checks for held positions (Issue #554 Track 1): a pure `evaluatePostEntrySecurityRecheck` evaluator (blacklist never exempted, Jupiter `isSus` / GoPlus hard-risk before verified exemptions, untrusted-freeze only on a positive signal respecting `STABLECOIN_MINTS` / Data-API verified / Jupiter verified / `FREEZE_SMART_SCREENING`, transport/missing data fails safe) wired into `runPhase1ExitEvaluation` through a thin `evaluatePostEntrySecurityExit` adapter that reuses the cycle's Data API stats and fails safe on every transport error. A newly blacklisted, suspicious, hard-risk, or untrusted-freeze held pool now emits a deterministic confidence-1 `[post-entry-security]` EXIT before the hot-window skip and before every mark-dependent exit.
