#!/usr/bin/env bash
# The verification gate. Anything that claims to work must pass ALL of it:
#
#   0. toolchain + boundaries      — coupled pins still agree (see
#                                    scripts/check-toolchain.ts) and the
#                                    import layering holds (see
#                                    scripts/check-import-boundaries.ts)
#   1. typecheck + lint + format   — the code is well-formed
#   2. Lean kernels + proofs       — lake build proves every law; the
#                                    prism-kernels exe is built first so the
#                                    parity vectors below run against it
#   3. unit/property tests         — the accounting identities hold
#   4. TLA+ (fixed models)         — ledger, policy, TA-exhaustion and RPC-resilience
#                                    invariants/liveness hold
#   5. TLA+ (buggy models)         — MUST fail, proving each model detects its regression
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

echo "== 1/5 typecheck + lint =="
bun run lint

echo "== 1/5 format =="
bun run format:check

echo "== 1/5 docs =="
bun run docs:audit --quiet

echo "== 2/5 Lean kernels + proofs =="
if ! command -v "$LAKE" >/dev/null 2>&1; then
  echo "FAIL: lake not found (install Lean via elan: https://lean-lang.org/install/)"
  exit 1
fi
(cd native/lean && "$LAKE" build)
native/lean/.lake/build/bin/prism-kernels main | grep -qx 300
if grep -rn "sorry" native/lean/PrismFormal native/lean/Main.lean; then
  echo "FAIL: sorry found in Lean formal sources"
  exit 1
fi

echo "== 3/5 tests =="
bun run test

echo "== 4-5/5 TLA+ models =="
bash scripts/tla-verify.sh

echo
echo "VERIFIED: all five gates passed."
