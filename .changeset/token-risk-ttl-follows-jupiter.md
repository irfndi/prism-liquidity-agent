---
"prism-liquidity-agent": patch
---

Derive the GoPlus token-risk cache TTL from Jupiter's

The token-risk overlay had two freshness knobs for one question — a mint's risk
verdict — both defaulting to 30 minutes. `GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` now
defaults to `JUPITER_TOKEN_RISK_CACHE_TTL_MIN` instead of a separate pinned
constant, so the overlay has one cache lifetime to reason about.

`GOPLUS_TOKEN_RISK_CACHE_TTL_MIN` keeps working as an explicit override for this
release: setting it is honoured, reported by the config warnings as an override,
and the variable is removed next release. An invalid value (non-integer, below
1) warns and falls back to the derived TTL rather than to a guess.

No trading behaviour changes: with both keys unset the effective TTLs are the
same 30 minutes as before.
