---
"prism-liquidity-agent": patch
---

Pin the Linux release builders in `release.yml` to `ubuntu-24.04` (glibc 2.39) instead of `ubuntu-latest`, which rolled over to `ubuntu-26.04` (glibc 2.42): the linux-x64 bundle row's `prism-blood-kernels` and the `native-extras` job's `prismd` + `prism-kernels` linked against the newer libc, so released binaries failed on Ubuntu 24.04 LTS deploy hosts with `GLIBC_2.42 not found`. The pinned Blood 0.0.23 toolchain only requires `GLIBC_2.27`, so it runs on 24.04.
