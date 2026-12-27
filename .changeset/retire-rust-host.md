---
"prism-liquidity-agent": patch
---

Retire the frozen Rust shadow host (`native/rust/`, `prismd`): delete the host and its tests/parity scripts, drop the `rust-host` CI/release jobs and `prismd` release asset, remove `systemd/prismd-shadow.service`, relocate the shared screener gold fixture to `bench/fixtures/`, and update the Blood migration docs.
