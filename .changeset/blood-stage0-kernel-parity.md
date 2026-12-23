---
"prism-liquidity-agent": patch
---

feat(blood): port the pool-score integer kernels to Blood with a fixture parity gate

Stage 0 of the Blood migration (docs/blood-migration.md): Blood runs as a second
lane beside TypeScript and Rust, and nothing is replaced, deleted, or wired into a
runtime path. The pool-score penalty and final-clamp kernels now have a third
implementation, checked against the TypeScript oracle over a committed fixture
table, because Blood is pre-alpha (unaudited crypto/TLS, no backward compatibility
before 1.0) and only pure integer logic is safe to move.

- `native/blood/` holds the port: `pool_score_penalty_bps` keeps the same tier
  ladder in the same order as the Lean twin and the TS implementation, and
  `pool_score_final` the same integer-centi clamp. The four known/measured flags
  travel in a `PenaltyInput` struct (Blood's `bool_param_flag` lint), with the
  scalar projection unchanged.
- The named Lean laws (`pool_score_*` in `native/lean/PrismFormal/Laws.lean`) are
  replayed as Blood tests, plus a property test for `penalty ≤ 10000` and
  `final ≤ 10000` in place of the Lean `∀` bound.
- `native/blood/fixtures/pool-score-cases.json` carries 312 generated cases:
  both sides of every tier threshold, worst-tier-wins combinations, and the
  unknown-input (unmeasured fees, unknown depth, unknown age) paths.
- `scripts/blood/gen-pool-score-fixtures.ts` regenerates that table from the
  TypeScript oracle, and `scripts/blood/parity.ts` (`bun run verify:blood`) gates
  on it: it fails on a stale fixture as well as on a disagreeing row, and skips
  with one warning when no Blood toolchain is present.
- `.github/workflows/blood-parity.yml` runs the gate as an OPTIONAL, non-blocking
  job (every step `continue-on-error`, not a required check, weekly drift canary),
  so the pre-alpha leg can never turn main red.
- `engine/pool-score.ts` exports the two kernels the live score path already calls
  (`poolScorePenaltyBps`, `poolScoreFinalCenti`), so the fixture is a snapshot of
  production behaviour and not of a test double. No behaviour changes: the score
  path calls the same functions it did before.
