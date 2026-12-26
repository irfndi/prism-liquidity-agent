---
"prism-liquidity-agent": minor
---

`prism feedback`, `prism issue`, and `prism support` now work locally-first with GitHub issues by default

Bare `prism feedback "..."` and `prism issue "..."` no longer require a registered Prism account or the undeployed Prism Cloud API: they build the sanitized diagnostic report and file it on GitHub, using the authenticated `gh` CLI first and a `GITHUB_TOKEN`/`GH_TOKEN` REST fallback (`POST https://api.github.com/repos/irfndi/prism-liquidity-agent/issues`) when `gh` is unavailable. When neither is configured, the command prints the pre-filled GitHub new-issue URL with an actionable auth hint. Tokens are never printed or echoed in results. `--github` remains an explicit alias for the default, `--cloud` preserves the legacy cloud feedback store, `prism support` now points at GitHub Issues and the issue/feedback commands, and `skills/prism/SKILL.md` documents the GitHub-default flow.
