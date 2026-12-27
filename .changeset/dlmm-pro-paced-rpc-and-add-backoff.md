---
"prism-liquidity-agent": patch
---

DLMM Pro live: paced 429-resilient RPC and bounded add-liquidity backoff

- The opt-in DLMM Pro live lane now routes its standalone `Connection` through
  `createPacedRpcFetch` (`engine/venues/dlmm-pro-rpc-fetch.ts`): one serial queue
  spaces every dispatch by `RPC_MIN_INTERVAL_MS` (including DLMM SDK-internal
  reads), HTTP 429/read-5xx responses retry up to three times with
  `Retry-After`-aware exponential backoff (600 → 1200 → 2400 ms cap), and
  configured `SOLANA_RPC_FALLBACK_URL` legs rotate in on a retryable failure.
  A `sendTransaction` retries 429 only (rejected before forwarding), never 5xx.
  Sequential SDK reads no longer burst the shared provider key — v0.28.1
  aborted a live ENTER after five consecutive HTTP 429s.
- `addLiquidity` now retries a pre-BROADCAST `AccountOwnedByWrongProgram`
  (3007 / 0xbbf) preflight failure or HTTP 429 up to three times with real
  `[1500, 3000, 4500]` ms backoff so a lagging load-balanced replica can catch
  up past the open slot (the v0.28.1 `C3thN6…` `$25` open landed on one replica
  while the add preflight hit another). A throttled/timed-out visibility
  re-poll no longer aborts the remaining retry budget, broadcast/confirmation
  errors still never retry, and an exhausted budget rethrows the last error so
  the entry intent stays fail-closed for `cleanupEntryIntent`.
