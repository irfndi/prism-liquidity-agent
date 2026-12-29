---
"prism-liquidity-agent": patch
---

Fix the engine boot crash in 0.31.0: the config graph picked up async seams (Blood kernel dispatch for the cycle-unit derivations) while `runEngine` still loaded `ConfigLive` through `Effect.runSync`, so every live start exited with "An asynchronous Effect was executed with Effect.runSync". The engine now awaits the shared `loadEngineConfig()` helper, with a regression test that loads a live-shaped config (wallet set) end to end.
