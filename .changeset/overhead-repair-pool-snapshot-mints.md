---
"prism-liquidity-agent": patch
---

Allow `audit-pnl --apply-overhead-repair` to recover pool token mints from an unambiguous `pool_snapshots` pair when legacy position rows have NULL `token_x_mint`/`token_y_mint`. Conflicting or missing snapshot mints still fail closed (no fabricated overhead), and SOL-leg deposit handling remains fail-closed.
