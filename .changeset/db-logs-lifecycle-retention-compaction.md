---
"prism-liquidity-agent": patch
---

Storage and log lifecycle hardening for long-running boxes: chunked SQLite retention pruning (audit, snapshots, Raydium snapshots, new `signal_snapshots` retention), hard TTL/row bounds for `vec_memory`, 64 MiB WAL journal limit + periodic optimize/checkpoint/incremental vacuum + 0600 DB files, offline-safe `prism db compact` (lock-guarded, legacy audit JSON compaction, VACUUM, incremental auto_vacuum, dbstat/row reports), lock-guarded restore with `--force` warning and `--keep` backup rotation, gzip audit/engine log rotation with configurable size/count and 0600 permissions, full secret redaction on console/setup/engine output, and bounded process-lifetime Map/Set caches in the engine and adapter.
