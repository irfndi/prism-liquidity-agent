---
"prism-liquidity-agent": minor
---

Make the DLMM Pro paper lane mirror live execution so canary paper results are trustworthy evidence. The lane now opens SOL-quoted pools as the live below-market single-sided SOL bid (out of range above at entry, $0 fees until price dips), values it with the exact single-sided-Y CLMM curve (100% SOL above the band, full token-X downside below it), accrues fees from the conservative stable windowed daily print at the flat `deposited / TVL` share instead of the scheduled forecast × silent 5× concentration, debits the live ~0.005 SOL entry overhead from realized PnL, ranks candidates by measured stable APR, and refuses blacklisted or freeze-enabled-unverified pools like the live cycle. Pre-change two-sided rows keep their legacy mark until `prism dlmm-pro-paper reset`; the shared Raydium/Orca paper model is unchanged.
