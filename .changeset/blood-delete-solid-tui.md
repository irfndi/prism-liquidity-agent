---
"prism-liquidity-agent": minor
---

Blood is now the only renderer for `prism tui`: the Solid dashboard component tree (now `cli/tui.ts`), its golden harness (scripts/blood/tui-frame.tsx) and the Solid-oracle golden test were deleted, and `@opentui/core`, `@opentui/solid` and `solid-js` are removed from the root project. The golden frames under `native/blood/golden/tui/` stay as the contracts. When the Blood binary does not resolve (or cannot render), `prism tui` exits 1 with an actionable message — reinstall Prism (or set `PRISM_BLOOD_BIN`) in a release install, or run `bun run scripts/blood/parity.ts --build` in a source checkout — and points at `prism watch`. `--renderer solid` now exits 1 naming the removal, and `auto`/`blood` both select Blood.
