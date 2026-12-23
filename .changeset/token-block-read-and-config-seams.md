---
"prism-liquidity-agent": patch
---

fix(token-block): honor RUG_TOKEN_BLOCK_MS on live closes and never block base legs on read

Stage 4 of the config-seam sweep (continuing #784 and #789) for the token-block
and live close-cost seams, plus a read-side base-leg guard:

- **Live rug exits ignored RUG_TOKEN_BLOCK_MS.** Both live call sites omitted
  `rugTokenBlockMs` when building the rug-block input, so live closes always
  hardcoded the 7-day fallback (604,800,000 ms) while paper mode honored the
  configured window. Live and paper rug blocks now share one persistence
  helper (`persistExitRugBlocks`) with required fields, so neither executor can
  drop or re-default the operator's window.
- **Base legs are exempt on READ too.** `findBlockedToken` checked `token_block`
  and `token_rug_block` metadata rows on both pool legs with no allowlist check.
  A stale or legacy row on USDC/USDT/PYUSD/SOL (for example written under an
  explicit `STABLECOIN_MINTS=""` run before the operator restored defaults)
  would block every pool holding that base leg. The new shared pure predicate
  `tokenBlockRowBlocksEnter` skips SOL and allowlisted stablecoins on read, with
  a Lean twin (`token_block_row_blocks_enter`), universal and boundary laws,
  and differential parity vectors.
- **Parser-populated config and executor cost knobs are required on the types.**
  `STABLECOIN_MINTS` (`stablecoinMints`), `TOKEN_FAILURE_BLOCK_MS`
  (`tokenFailureBlockMs`) and `RUG_TOKEN_BLOCK_MS` (`rugTokenBlockMs`) are always
  populated by the config parser and are now required on `AppConfig` (and
  `stablecoinMints` required on the pure mint-list helpers), removing the
  optional `undefined` state that partial callers treated as "no stablecoins
  allowlisted". `LiveExecDeps` close-cost knobs `runnerSwapCostPct` and
  `feeCaptureHarvestCostUsd` (already required on `AppConfig`) are now required
  on `LiveExecDeps` and `PaperExecDeps`'s rug knobs likewise, eliminating the
  executor-local `?? 0` / `?? 0.5` / `?? 604_800_000` fallbacks. Two duplicate
  `paperCostDispatchDeps()` spreads in paper dispatch literals are removed.
