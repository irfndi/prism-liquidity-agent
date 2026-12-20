---
"prism-liquidity-agent": patch
---

Wire the vendored anti-slop Oxlint rule tests into CI: the 16 `*.test.ts` files under `tools/oxlint/anti-slop/` (17 `RuleTester.run` cases) previously ran nowhere — they error under Bun, so they sat outside the vitest suite with no other gate. A new Node-based runner (`tools/oxlint/anti-slop/run-rule-tests.mjs`, exposed as `bun run test:lint-rules`) discovers and executes each file in its own Node >= 22 process, and the CI lint job now pins Node 26 and runs it, so a rule regression fails CI instead of silently drifting. `scripts/verify.sh` runs the same step locally.
