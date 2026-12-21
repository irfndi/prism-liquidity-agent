---
"prism-liquidity-agent": patch
---

Count priced wallet holdings in live idle capital for the opt-in idle-redeploy pass: USDC at par, SPL holdings with a known live USD price, and free native SOL after the gas reserve at the live SOL price now feed idle capital (SOL-funded modes use the remaining cycle SOL budget). Unknown or failed token/SOL prices contribute 0 (fail closed, never a fabricated idle USD figure); paper mode, the default-off switch, the threshold, and every risk gate are unchanged.
