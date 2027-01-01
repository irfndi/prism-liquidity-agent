---
"prism-liquidity-agent": patch
---

Bump the pinned Blood toolchain from 0.0.29 to 0.0.30 across the parity, canary and release
workflows, the local bundle script, the workflow pin tests and the docs, refresh the verified
release digests (the installer digest is unchanged this time) and the `package.lock` refs to
`v0.0.30` (commit `c28f09053cb2`, all eight dependency hashes byte-identical), and re-verify the
lane on the new compiler: `blood rewrite` reports 0 files to change, `blood load` / `blood check`
are clean, every kernel family, text renderer and read-only ledger read agree, `blood test` is
391/391, and `blood lint` output is byte-identical between the two compilers (88 findings:
74 advice + 14 warnings, no new finding) — the tightened ownership rules and the new
`pkg/grammar` compile limit needed no source change in `native/blood/`.
