---
"prism-liquidity-agent": patch
---

Add a first-class `opencode-go` System One provider for Gemini Decision 2 via the OpenCode Go subscription endpoint (`SYSTEMONE_PROVIDER=opencode-go`, `OPENCODE_API_KEY`, optional `OPENCODE_ORG_ID`), support OpenCode Go responses and built-in `gemini-decision-2` capabilities, and clean up System One observability: local breaker/budget/limit refusals are no longer persisted as failed verdicts and are reported separately as `localSkips` excluded from total/failed/failureRate, while persisted breaker state is scoped per provider/model so switching providers cannot inherit an unrelated cooldown or failure streak.
