---
"prism-liquidity-agent": patch
---

feat(epoch-regression): surface deploy/config epoch regressions to users and agents

- Engine cycle-boundary watch reuses the #813 `evaluateEpochRegression` thresholds for both deploy epochs (close-time attribution) and config epochs (entry-time attribution), raising one idempotent warning per epoch (keyed by kind + epoch id) plus the existing Telegram alert path when configured.
- `prism status` exposes `currentEpochRegression` (human line + additive JSON field), typed in `engine/harness-contracts.ts` and documented in `docs/agent-harness.md`.
- New agent surfaces: MCP `prism_epoch_regression` / `prism_epoch_regression_file` and CLI `prism epoch-regression [--json|--file|--dry-run]` build a maintainer-ready, redacted, bounded evidence payload and file it to GitHub idempotently per epoch id using `gh` auth or `GITHUB_TOKEN` (actionable failure when unauthenticated; never closes issues or opens PRs).
