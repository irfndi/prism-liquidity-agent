---
"prism-liquidity-agent": minor
---

feat: Jupiter Swap V2 groundwork (Issue #498 §2) — typed `/order`, `/build`, and `/execute` schemas/client routed through the shared `jupiterFetch` choke point with per-endpoint bucket telemetry, pure net-expected-output comparison (`v2` / `v1` / fail-closed `fallback-v1`), local pre-submit transaction invariant verification (signers, program allowlist + ALT resolution, compute/priority-fee caps, blockhash/expiry, recipient/authority/transfer guards, simulation deltas, JupiterZ RFQ immutability), observational shadow A/B comparison metrics, and disabled-by-default config knobs (`JUPITER_SWAP_V2_MODE`, `JUPITER_SWAP_V2_BASE_URL`, `JUPITER_SWAP_V2_MAX_PRIORITY_FEE_LAMPORTS`). Live V2 execution stays disabled; v1 behavior is unchanged.
