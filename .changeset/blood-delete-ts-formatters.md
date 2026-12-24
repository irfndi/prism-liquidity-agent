---
"prism-liquidity-agent": minor
---

Blood is now the only text renderer for `prism scan-diag` and the `prism backtest` summary: the TypeScript formatter legs, their golden generators, and their TS-oracle tests are deleted, and the committed goldens under `native/blood/golden/` are the contracts. When the Blood binary does not resolve (or cannot render), both commands exit 1 with an actionable message — reinstall Prism (or set `PRISM_BLOOD_BIN`) in a release install, or run `bun run scripts/blood/parity.ts --build` in a source checkout — and point at `--json`, which needs no binary.
