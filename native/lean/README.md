# Lean formal kernels (native/lean)

Pure strategy/risk/gate math ported from the TS source of truth
(`engine/strategy-service.ts`, `engine/cycle/live-evaluate-pool.ts` and its
`engine/cycle/` helpers — `engine/cycle/evaluate-pool.ts`,
`engine/cycle/live-exit-evaluation.ts`, `engine/cycle/live-entry-gates.ts`,
`engine/cycle/live-decision-risk.ts`, `engine/cycle/launch-helpers.ts` —
`engine/ta-exhaustion.ts`, `engine/ta-signals.ts`, `engine/pnl.ts`,
`engine/hold-policy.ts`; `engine/program.ts` is now only wiring/bootstrap).
This directory replaces the retired Bend assets (`native/bend/*.bend`, deleted
in the Lean migration): same fixed-point Nat encoding (hundredths, saturating
sub, floored division), same law statements, now proved in Lean 4.

Strength, honestly: the build is zero-`sorry` with ~510 closed `decide` pins
plus quantified laws proved by definitional reduction, and TS equivalence is
claimed only where `bench/lean-parity.test.ts` carries a parity vector (123
parity tests at the last census). Not every law models TS behaviour — some
kernels pin policy boundaries (caps, holds, booking identities) that have no
direct TS counterpart — so a proved law is a proof about its kernel, and only
a parity vector ties that kernel to the float TS code within its documented
quantization band.

## Layout

- `PrismFormal/Kernels.lean` — kernel definitions (snake_case names identical
  to the Bend kernels so parity vectors map 1:1).
- `PrismFormal/Laws.lean` — one theorem per law (names match the former Bend
  law names). Closed/Bool-quantified laws close by `decide`; Nat-quantified
  laws reduce definitionally after `intro`. No Mathlib dependency — Lean core
  only, so the gate needs just an elan toolchain.
- `Main.lean` — the `prism-kernels` probe CLI. prismd's shadow bridge and the
  TS parity harness spawn it with kernel name + argv args (Nat decimal,
  Bool `true`/`false`) and parse stdout; any failure collapses to the
  caller's native fallback (fail-open, same contract as the Bend probes).
- `lean-toolchain` — pins `leanprover/lean4:v4.37.1` for elan.

## Build / verify

```sh
cd native/lean && lake build          # proves every law + builds prism-kernels
.lake/build/bin/prism-kernels main    # 300 (band_runaway ceiling pin)
```

`bun run verify` runs this build before the test suite (so
`bench/lean-parity.test.ts` executes against the real exe) and fails on any
`sorry` in the formal sources. CI: the `lean-proof` job; the `rust-host` job
also builds the exe so prismd's subprocess-parity tests run for real.

## Adding a law

1. Add/extend the kernel definition in `Kernels.lean` (mirror the TS source;
   keep the fixed-point discipline and document quantization bands in comments).
2. Add the theorem to `Laws.lean`.
3. Add TS parity vectors in `bench/lean-parity.test.ts` when the kernel has a
   TS counterpart.
4. `lake build` must stay green — a wrong constant fails the build.

Quantization caveats from the Bend era carry over unchanged (they are parity
bands against the TS float code, not prover limits): cent/hour rounding in
the TA-maturity and drawdown kernels, exact-half rounding exclusions in the
confidence kernels. See the inline comments in `Kernels.lean`.
