---
"prism-liquidity-agent": minor
---

Add bounded Jupiter Swap V2 shadow A/B evidence, promotion gate, and read-only report (Issue #498 Part 1).

- `engine/jupiter-v2-evidence.ts` persists a compact, secrets-free, bounded shadow A/B ledger (newest 300 entries + lifetime counters, fallback-reason/router maps) in the existing SQLite `metadata` table through an injectable fail-open recorder wired into the detached shadow probe; v1 quote/swap behavior is untouched and `JUPITER_SWAP_V2_MODE` stays `off`/`shadow` only.
- `engine/jupiter-v2-promotion.ts` adds the pure `evaluateJupiterV2PromotionGate` READY/NOT_READY evaluator over pre-registered thresholds (≥100 verified quotes, ≥14-day span, 100% invariant pass rate, ≤25% fallback-v1, positive mean net delta >0 bps, win rate ≥50%); missing/malformed/unknown evidence fails closed and the verdict never flips config or enables live execution.
- `prism jupiter-v2 report [--json] [--db <path>]` exposes the evidence summary + promotion verdict/thresholds/reasons read-only; `docs/jupiter-swap-v2.md` documents the protocol and remaining live-execution follow-up.
