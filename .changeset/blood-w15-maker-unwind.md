---
"prism-liquidity-agent": patch
---

Port the W15 normal-lane maker-unwind policy (`engine/maker-unwind.ts`) to Lean 4 and the Blood `0.0.23` kernel lane: the conservative relist-gas bps ceiling (`maker_unwind_gas_bps`) and the full `evaluate_maker_unwind` decision kernel (loss-cap EXIT sovereignty, timeout supremacy, strictly-above-active Ask geometry, non-negative economic edge, non-quote/non-empty X guard) land in `native/lean/PrismFormal/Kernels.lean` + `Laws.lean` with zero `sorry`, `Main.lean` probes, `native/blood/maker_unwind_kernels.blood`, a 776-row fixture table (`scripts/blood/gen-maker-unwind-fixtures.ts`) and a new `maker-unwind` parity family. The Blood binary now exposes 38 subcommands (31 integer kernel families + 7 frames); `blood test` runs 244 tests and `blood lint` reports 0 findings.
