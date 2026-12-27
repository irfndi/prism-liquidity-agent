---
"prism-liquidity-agent": patch
---

Make companion chat cards Blood-only: `prism bot card open|pnl` and the bot router's `/open` and `/pnl` replies render through the Blood `companion-card` frame via `requireBloodFrame`, and delete the old TypeScript text formatter (`renderCompanionCard` output leg, the TS-oracle golden generator and the hydration helper). The shared Blood binary resolver moved to `engine/blood-binary.ts` so the engine renderer can use it; `--json` output and the card layout are unchanged. Also deletes the unreachable duplicate `clmm_paper_kernels.orca_exit_reason` Blood function so `bun run blood:bandage` reports 0 errors.
