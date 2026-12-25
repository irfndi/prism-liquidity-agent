---
"prism-liquidity-agent": patch
---

Speed up `bun run docs:audit` ~15x (7.15s -> 0.48s on a warm host): environment-variable claims are checked against one token set built from a single regex pass over the repo source instead of compiling and running a whole-repo regex per claim. The audit's verdicts are unchanged.
