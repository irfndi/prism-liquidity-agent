---
"prism-liquidity-agent": patch
---

Fix the Blood `clmm-paper` runtime wire contract: make the fixture-harness `expected_*` fields optional on the Blood case structs so the Raydium and Orca candidate payloads (which omit them) decode instead of failing every admission with `malformed_args`, and add a real-binary contract test that replays every wired family's production payload through `prism-blood-kernels serve`.
