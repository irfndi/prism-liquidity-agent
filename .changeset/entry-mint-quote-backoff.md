---
"prism-liquidity-agent": patch
---

Add per-mint quote-failure backoff for live ENTERs: when `prepareEntryTokens` fails with `SWAP_QUOTE_FAILED`, the non-major pool mint(s) now enter the same exponential backoff as the pool address, so sibling pools sharing an unquotable token stop retrying the doomed swap every cycle (live 7d: 86 approved ENTERs failed execution, ~55 `SWAP_QUOTE_FAILED` across a handful of repeated mints). The normal ENTER gate and idle-redeploy pass both honor the mint backoff; a successful ENTER clears it. Native SOL and allowlisted stablecoins are never mint-backed-off.
