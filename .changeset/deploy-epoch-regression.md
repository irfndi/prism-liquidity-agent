---
"prism-liquidity-agent": minor
---

Deploy epochs: `prism report` can now answer "did performance drop after the
last deploy?" in one command, so a redeploy that changes no config still opens
its own epoch.

The config-history journal only opens an epoch when a non-secret config value or
the Prism version changes, so redeploying the same build — the most common case
after a fix — recorded nothing and left no boundary to compare against. Boot
now writes a deploy-epoch marker (`deploy_epoch:<id>` in the local metadata
table) when the running release identity differs from the last recorded one.

Identity is `prismVersion` + commit sha + BUNDLE sha, never the version string
alone: several builds ship under one frozen version while a Version Packages PR
is held (the live agent's 2026-12-23 deploy went out as 0.20.0 at commit
8dedb2a3 / bundle 6abea7c8), and keying on the version would fuse them into a
single epoch. A different commit, a different bundle, a version bump or a
rollback each open an epoch; repeated restarts of one build never split one. A
sha is compared only when both sides know it, so a build without metadata
cannot flap an epoch per boot. The commit comes from
`PRISM_GIT_SHA`/`COMMIT_SHA`/`GIT_SHA`, else the checkout's own `.git` (loose
ref, packed-refs, detached HEAD, `gitdir:` worktree pointer); the bundle sha
comes from the deploy's `PRISM_BUNDLE_SHA`/`BUNDLE_SHA` stamp — the only
evidence a bundle install without `.git` has — and `recordDeployEpoch` also
accepts explicit values for a deploy tool that already knows them.

`prism report` gains an additive `deployEpochs` block (`--json`) and a human
table: per epoch its start/end, Prism version + short commit/bundle sha,
closed/priced/unpriced closes with W/L/N, net realized PnL, win rate, fees
captured, capital-days and return per capital-day, plus the delta against the
previous epoch (net PnL, win rate in percentage points, return per capital-day)
and a `regression` flag. A closed trade is attributed to the epoch it CLOSED in
(the question is about results realized after a deploy) and capital-days accrue
only for the share of each position's lifetime overlapping the epoch window.
Closes with no realized PnL are counted as `unpricedTrades` and excluded from
PnL and win rate — never folded in as zero — an epoch with no closes reports
null, and trades closed before the first marker stay an explicit `pre-marker`
row instead of disappearing.

The regression thresholds are constants, documented at their definition and
echoed in the block and the human footnote: `DEPLOY_EPOCH_MIN_PRICED_TRADES` (5
priced closes in BOTH compared epochs — the live agent closes in the low tens
per day, so smaller samples are noise), `DEPLOY_EPOCH_WINRATE_DROP_PP` (10pp
absolute), and net PnL must fall by both `DEPLOY_EPOCH_PNL_DROP_RELATIVE` (50%)
and `DEPLOY_EPOCH_PNL_DROP_MIN_USD` ($5 absolute, because a $20-ticket ledger
turns one close into a large percentage swing). Diagnostic only: no decisor,
gate, sizing or execution path reads these numbers.

Checked against the real 60-day ledger export (282 rows, captain handoff
2026-12-23): the report cohort resolves to 180 closes / 177 priced, and the
epoch rollup reproduces the headline win rate and net PnL exactly (48.0%,
-$12.33) with the three unknown-PnL rows counted as unpriced rather than as
flat closes. A deploy epoch is only as good as its stamp: the deploy hook
should export `PRISM_BUNDLE_SHA` (or `PRISM_GIT_SHA`) so a same-version
redeploy is distinguishable.
