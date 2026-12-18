---
"prism-liquidity-agent": patch
---

Add opt-in live execution protections with inert/off defaults: env-only secret `SOLANA_SEND_TX_RPC_URL` for dedicated private transaction submission, hard-capped priority fees (`PRIORITY_FEE_MICRO_LAMPORTS`, `EXIT_PRIORITY_FEE_MICRO_LAMPORTS`, `MAX_PRIORITY_FEE_LAMPORTS`) with optional Jito dontfront marker (`JITO_DONTFRONT_ENABLED`), and a pure US-equity market-hours guard for RWA pools (`RWA_MARKET_HOURS_GUARD_ENABLED`, `RWA_MINTS`, `RWA_PRE_CLOSE_BUFFER_MINUTES`).
