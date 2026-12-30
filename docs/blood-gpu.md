# Blood on GPU: opt-in batch evaluation

Status: **dev/verification slice shipped (measured on the Asus GTX 1050 Ti).**
The live per-call decision kernels stay on the Blood CPU binary; the GPU path
accelerates batch sweeps (parity sweeps, oracle replays, parameter sweeps)
across the same Blood kernel math and is default-off.

## Hardware facts (Asus box, 2026-12-28)

| Fact | Value |
| --- | --- |
| GPU | NVIDIA GeForce GTX 1050 Ti Mobile (GP107M), PCI `01:00.0` |
| Compute capability | 6.1 (`sm_61`) |
| VRAM | 4096 MiB, idle at measurement |
| Driver | `580.196.11`, CUDA driver API 13.0 (`libcuda.so.1`) |
| Device nodes | `/dev/nvidia0`, `/dev/nvidia-uvm`, `/dev/nvidiactl` |
| CUDA toolkit | not installed (`nvcc` absent, no `cudart`/`nvrtc`) |
| OpenCL | no NVIDIA ICD (`/usr/lib/libnvidia-opencl*` absent) |
| Vulkan | 1.4 loader works (NVIDIA ICD 580.196.11, Mesa Intel UHD 630), `glslc` present |
| Compiler | clang 23 with the NVPTX backend, used directly without CUDA headers |

No CUDA toolkit is required: clang's NVPTX backend compiles device C to PTX
(`clang -x cuda --cuda-device-only --cuda-gpu-arch=sm_61 -nocudalib -nocudainc
-include __clang_cuda_builtin_vars.h -O3 -S`), and the Bun host launches it
through the CUDA driver API (`libcuda.so.1`) via `bun:ffi`.

## Blood toolchain findings

Blood is pinned to `BLOOD_PIN: 0.0.28` (`.github/workflows/blood-parity.yml`).
`blood build --help` exposes only CPU/web targets: `--emit exe|dylib|cdylib|staticlib|ir`,
`-o`, `--opt`, `--lto`, `--pgo`, `--asan/--tsan/--ubsan`, `--target TRIPLE`
(host triples) — there is no CUDA, SPIR-V, Vulkan, or other GPU backend in the
compiler, and `blood --help` lists no GPU verb or target. So the Blood source
itself cannot be compiled to a GPU kernel.

The slice therefore mirrors the integer math of three Blood kernel families
into PTX-compiled device C (`native/blood/gpu/kernels.cu`) and gate it by
bit-exact parity against the Blood CPU binary and the fixture's TypeScript
oracle expectations.

## What runs on the GPU

| Family | Blood source | GPU entry points |
| --- | --- | --- |
| `pool-score` | `native/blood/pool_score_kernels.blood` | `pool_score_batch` |
| `config-units` | `native/blood/config_units_kernels.blood` | `config_units_volatility_batch`, `config_units_cycles_batch` |
| `fee-il` | `native/blood/fee_il_kernels.blood` | `fee_il_batch` (64-iteration `mul_div`, `isqrt`) |

Everything is unsigned 64-bit wrapping arithmetic, identical to the Blood u64
kernels; no floating point touches the path. Fixture JSON numbers are below
2^53 (largest `fee-il` field: 4,969,832,157,589,883), so the host packer reads
them exactly.

## Usage

The GPU path is opt-in (`--gpu` or `PRISM_BLOOD_GPU=1`) and default-off. With
the flag off, `bun run blood:gpu --verify` runs the CPU Blood binary only. If
the driver, device, or clang is missing, or a driver call fails, the path fails
open to the Blood CPU binary (`native/blood/.out/prism-blood-kernels`, built by
`bun run verify:blood`) and then to the TypeScript oracle's fixture
expectations.

```sh
bun run blood:gpu --gpu --verify
bun run blood:gpu --gpu --bench --rows 1000,10000,50000 --rounds 5
bun run blood:gpu --gpu --verify --json
```

`--verify` diffs the GPU rows against both the Blood CPU binary output and the
fixture's expected values, row by row, for all 1,434 fixture rows (312
`pool-score`, 881 `config-units`, 241 `fee-il`) — every row matches. The
verification harness is `scripts/blood/gpu-batch.ts`; the CUDA driver/PTX
driver is `scripts/blood/gpu-cuda.ts`.

## Measured CPU vs GPU (GTX 1050 Ti, 5 rounds, median)

CPU time is one spawned `prism-blood-kernels <family> fixture out` run (JSON
read + kernel + JSON write). GPU time is H2D copy + launch + sync + D2H copy
with pre-packed buffers (one-time JSON pack/unpack excluded).

| Family | Rows | CPU ms | GPU total ms | GPU kernel ms | CPU rows/s | GPU rows/s | Speedup |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `pool-score` | 1,000 | 10.801 | 0.142 | 0.022 | 92,584 | 7,052,634 | 76.2x |
| `pool-score` | 10,000 | 53.020 | 0.589 | 0.087 | 188,607 | 16,988,803 | 90.1x |
| `pool-score` | 50,000 | 107.740 | 3.367 | 0.109 | 464,078 | 14,848,943 | 32.0x |
| `config-units` | 1,000 | 5.274 | 0.234 | 0.042 | 189,605 | 4,277,745 | 22.6x |
| `config-units` | 10,000 | 21.470 | 0.409 | 0.044 | 465,757 | 24,440,197 | 52.5x |
| `config-units` | 50,000 | 94.797 | 0.832 | 0.085 | 527,442 | 60,087,343 | 113.9x |
| `fee-il` | 1,000 | 38.027 | 0.726 | 0.607 | 26,297 | 1,376,919 | 52.4x |
| `fee-il` | 10,000 | 150.071 | 3.230 | 2.526 | 66,635 | 3,096,027 | 46.5x |
| `fee-il` | 50,000 | 674.119 | 14.671 | 11.618 | 74,171 | 3,408,165 | 46.0x |

Break-even: against a spawned Blood CPU binary the GPU path is faster from the
first row (pool-score 0.093 ms vs 13.803 ms at 1 row; config-units 0.038 ms vs
6.232 ms; fee-il 0.505 ms vs 5.523 ms). GPU fixed overhead is launch + sync
(from 0.02 ms on the trivial kernels to ~0.5 ms for a single `fee-il` lane
running its 64-iteration division loop), which is why the live
microsecond-scale per-call decision kernels remain on CPU Blood.

## What stays CPU / TypeScript

- Live per-call decision kernels: CPU Blood (launch overhead loses at
  microsecond scale).
- Keys, signing, settlement, RPC, TLS, SQLite ledger: TypeScript, unchanged.
- The GPU path never writes state; it is a batch evaluator used by dev tooling
  and only returns rows for comparison.

## What to do next

- Add more kernel families to `native/blood/gpu/kernels.cu` as they get heavier
  batch sweeps; `fee-il` shows the payoff (nested 64-bit division loops).
- Keystroke-level: keep `--verify --gpu` in the local dev loop and nightly
  sweeps; keep the default-off switch for CI without a GPU.
