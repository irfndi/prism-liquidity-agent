---
"prism-liquidity-agent": patch
---

feat(tui): golden-frame harness for the dashboard, the parity seam for a Blood renderer

The TUI is the next Blood candidate with no capability blocker, but it had no way to be
compared against anything: a SolidJS component tree over a live poll produces no text a test
can diff. This adds the harness that makes the comparison possible, without porting the TUI.

- `scripts/blood/tui-frame.tsx` renders the real dashboard headlessly — a real renderer
  writing into an in-memory stream at a fixed 100x30 viewport, with polling pinned to a
  fixture `WatchStatus` — and reads the rendered cell grid back as plain text. The frame is a
  pure function of the payload: no clock, no DB, no filesystem.
- `native/blood/golden/tui/` holds two fixtures (`full`, `empty`) and their golden frames.
  The contract: input is the `prism status --json` payload, viewport is fixed, output is cell
  text with trailing padding trimmed, colour is out of scope.
- `bench/tui-golden.test.ts` asserts both frames equal the goldens, checks the frame is
  sensitive to the payload (clearing positions changes the frame and renders the empty state),
  and pins the viewport, so a wording, ordering, alignment or dropped-row change is a diff that
  has to be deliberate.
- `cli/tui.tsx` exports `App` with an optional pinned `status` prop; with no prop the
  `prism tui` path polls exactly as before.
- `knip.json` tracks `scripts/**/*.tsx` so the harness's import of `App` counts.

Regenerate the goldens with `bun --conditions=browser run scripts/blood/tui-frame.tsx --write`.
