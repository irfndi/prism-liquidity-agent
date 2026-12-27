---
"prism-liquidity-agent": patch
---

Integrate the pinned `anveld-dev/bandage` 0.2.0 analyzer (dead code, duplication, architecture, complexity) as an advisory Blood-lane tool: `bun run blood:bandage` resolves `PRISM_BANDAGE_BIN` → cached `~/.cache/prism-bandage/v0.2.0/bandage` → PATH → checksum-verified `--install` download, forwards bandage's own subcommands/flags, and skips with a warning (exit 0) when no binary is present. The non-blocking Blood parity job installs the same pinned linux-x86_64 artifact (SHA-256 verified) and runs it with `continue-on-error: true`. The first run matched `blood lint --dead` exactly (three dead definitions, now deleted with parity re-verified) and leaves only duplication/complexity advisories.
