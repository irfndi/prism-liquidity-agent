# Strategy reference

This file previously held a fork of the strategy/decision-loop documentation
that drifted stale against the code (it cited the pre-#275 cost model,
pre-#276 TVL-only universe fetch and raw-APR ranking, pre-#278 fee-blind
trailing stop, and pre-#279 modeled-fee rounding). The single source of
truth now lives in:

- [`AGENTS.md`](../AGENTS.md) — decision loop, market-scan/runner lanes,
  wallet reserve gate, position persistence, PnL accounting, entry shapes,
  farm rewards, fee accumulation, IL protection, token-risk overlay,
  depeg/drain alerts, copy signals, agent overlay, Telegram alerts.
- [`docs/environment.md`](environment.md) — every environment variable and
  its default/config meaning (canonical source: `engine/config-service.ts`).

Do not restate strategy prose here — edit `AGENTS.md` (which is
CLAUDE.md-symlinked and covered by `bun run docs:audit` path/script/env
checks). Historical design docs remain under `docs/plan/` and
`docs/superpowers/`.
