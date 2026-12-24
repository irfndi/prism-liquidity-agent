---
"prism-liquidity-agent": minor
---

feat(blood): make the Blood TUI renderer the default and ship its binary in the release bundle

`prism tui` now defaults to `--renderer auto`: it draws the dashboard with the Blood renderer
binary when one resolves and falls back to the Solid dashboard with the existing one-line stderr
notice when it does not. `--renderer solid` and `--renderer blood` keep their explicit behavior.

- Binary resolution order is documented and fixed: `PRISM_BLOOD_BIN` (explicit override; a
  missing path fails closed), bundled `lib/prism-blood-kernels` (`$PRISM_INSTALL_DIR/lib` or
  the install root next to the CLI bundle), `prism-blood-kernels` on `PATH`, then the
  `native/blood/.out/prism-blood-kernels` parity build in a source checkout.
- The release workflow builds the Blood TUI binary with the pinned Blood 0.0.21 toolchain
  (linux-x86_64 sha256 pinned like the parity job), stages it into the linux-x64 bundle tarball
  at `lib/prism-blood-kernels`, and publishes it as a versioned release asset with a checksum.
- The renderer binary is a pure frame function over the `prism status --json` payload: no
  credentials, no database, no persisted state. The Solid path stays as the fallback and golden
  oracle (no stage-5 deletion in this change).
