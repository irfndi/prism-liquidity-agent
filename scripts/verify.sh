#!/usr/bin/env bash
# The verification gate. Anything that claims to work must pass ALL of it:
#
#   0. toolchain + boundaries      — coupled pins still agree (see
#                                    scripts/check-toolchain.ts), the import
#                                    layering holds (see
#                                    scripts/check-import-boundaries.ts), and
#                                    the god-file ratchet + dead-export ledger
#                                    only shrink (check-file-size /
#                                    check-unused-exports)
#   1. typecheck + lint + format + docs + build — the code is well-formed and
#                                    the shipped bundles still emit
#   2. Lean kernels + proofs       — lake build proves every law; the
#                                    prism-kernels exe is built first so the
#                                    parity vectors below run against it
#   3. unit/property tests         — the accounting identities hold
#   4. TLA+ (fixed models)         — ledger, settlement, positions/risk, proposals,
#                                    cooldown, policy, TA-exhaustion, RPC-resilience,
#                                    paper lanes and other invariants/liveness hold
#   5. TLA+ (buggy models)         — MUST fail, proving each model detects its regression
#                                    (everystate native checker: ZERO Java)
#
# Step 5 is the negative control. A verification suite that cannot fail is
# decoration; it is checked on every run, by construction.
set -euo pipefail
cd "$(dirname "$0")/.."

LAKE="${LAKE_BIN:-$HOME/.elan/bin/lake}"
command -v "$LAKE" >/dev/null 2>&1 || LAKE="lake"
echo "== 0/5 toolchain matrix =="
bun run check:toolchain
bun run check:boundaries --quiet
bun run check:file-size --quiet
bun run check:unused-exports --quiet

echo "== 1/5 typecheck + lint =="
bun run lint

echo "== 1/5 anti-slop rule tests (Node; RuleTester refuses Bun) =="
bun run test:lint-rules

echo "== 1/5 format =="
bun run format:check

echo "== 1/5 docs =="
bun run docs:audit --quiet

echo "== 1/5 production build =="
bun run build

echo "== 2/5 Lean kernels + proofs =="
if ! command -v "$LAKE" >/dev/null 2>&1; then
  echo "FAIL: lake not found (install Lean via elan: https://lean-lang.org/install/)"
  exit 1
fi
(cd native/lean && "$LAKE" build)
KERNEL_PIN="$(native/lean/.lake/build/bin/prism-kernels main)"
if [ "$KERNEL_PIN" != "300" ]; then
  echo "FAIL: prism-kernels main returned '$KERNEL_PIN' (expected 300)"
  exit 1
fi
if grep -rnE '\b(sorry|axiom|native_decide|unsafe|implemented_by|extern)\b' native/lean --include='*.lean'; then
  echo "FAIL: forbidden soundness escape found in Lean formal sources"
  exit 1
fi

export LEAN_BIN="$PWD/native/lean/.lake/build/bin/prism-kernels"
export LEAN_PARITY_REQUIRED=1

echo "== 3/5 tests =="
bun run test
bun run test:evals

echo "== 3/5 deterministic Tear models =="
bun run test:tear

echo "== 3/5 Rust host tests (when cargo is installed) =="
if command -v cargo >/dev/null 2>&1; then
  cargo fmt --check --manifest-path native/rust/Cargo.toml
  cargo test --manifest-path native/rust/Cargo.toml
else
  echo "skip: cargo not found (CI's rust-host job runs these with the stable toolchain)"
fi

echo "== 4-5/5 TLA+ models =="
bash scripts/tla-verify.sh

echo
echo "VERIFIED: all five gates passed."
