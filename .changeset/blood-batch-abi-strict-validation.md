---
"prism-liquidity-agent": patch
---

Harden the Blood kernel NDJSON wire contract: accept only exact, correlated batch responses (declared count, response count, order and per-item family must match the request; unknown/duplicate request ids, missing results, stray items and failed batches that carry results or a lying count fail closed as `protocol_error`), cap response frames at 4 MiB, treat truncated frames as protocol errors, and restart the worker/sidecar cleanly after a violation. Additive top-level response metadata stays tolerated for forward compatibility, while required correlation fields remain strictly validated. Adds negative wire-contract tests (reordered, omitted, duplicate, wrong-family, unknown-id, count-lie, failed-batch results/count, truncated and oversized frames) against both transports.
