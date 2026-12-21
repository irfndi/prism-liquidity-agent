---
"prism-liquidity-agent": patch
---

Harden two CLI security gaps: the updater now rejects tarballs containing symlink, hardlink, device, FIFO, or other non-regular entries before extraction (and extracts with `--no-same-owner --no-same-permissions`), failing closed instead of letting a link entry redirect writes outside the install directory; and `prism wallet import` no longer accepts inline keypair JSON via argv — it is rejected with a `--file`/`--stdin` directive, while `--file`, `--stdin`, and a positional path to an existing keypair file continue to work.
