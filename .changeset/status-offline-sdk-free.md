---
"prism-liquidity-agent": patch
---

Keep `prism status --offline` (and the `--json`/`--message` rendering paths) off the Solana SDK graph: offline runs on the SDK-free `buildCliAuditLayer`, and the wallet-pubkey derivation in `cli/wallet.ts` is imported lazily only for the online human summary. Measured `status --offline` on the audit device: CPU-profile duration 3.79 s -> 0.46 s (samples 821 -> 222), wall 1.5 s -> 0.6 s, RSS 112 MB -> 95 MB, with byte-identical output.
