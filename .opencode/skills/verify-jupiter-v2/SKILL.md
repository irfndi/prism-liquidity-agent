---
name: verify-jupiter-v2
description: Check the Jupiter Swap V2 quote → verify → compare → execute/fallback invariants (off/shadow never submit live V2, unknown fee/expired/unverified quotes fall back to v1, V1 ComputeBudget instruction always fails the fee cap, legacy compute-budget fee cap, RFQ byte immutability, net-output monotonicity and tie/margin preference) against TLA+ fixed/buggy configs, Lean laws/parity vectors, and the real Jupiter V2 tests. Use when touching engine/jupiter-v2-route.ts, engine/jupiter-v2-verify.ts, engine/jupiter-v2.ts, engine/jupiter-v2-schemas.ts, engine/adapter/live/swaps-and-quotes.ts Jupiter V2 wiring, native/lean jupiter_v2_* kernels/Laws, native/tla/JupiterSwapV2*, or bench/lean-parity.test.ts.
---

# Verify Jupiter Swap V2 formal invariants

## The promise

- V2 can only execute in an enabled execution mode (`canary`/`live`) after a
  quote that is present, fee-known, unexpired, locally verified, and strictly
  better than v1 net expected output; `off` and `shadow` never submit live V2
  execution (`shadow` observes only, and `runJupiterV2ShadowComparison`
  always returns to v1 on `off`, missing wallet, transport/parse error, or
  invariant failure).
- Unknown fee, expired/invalid expiry, failed local verification, malformed
  quotes/options, or non-improving/tie net output all fail closed to v1
  (`fallback-v1`, or normal `v1` when disabled/unavailable) — never V2.
- Net expected V2 output subtracts the clamped platform fee (bps + extra
  atomic fee), landing-probability adjustment, and priority fee converted to
  output atomic units, clamping at 0. Increasing the V2 fee or priority fee
  never increases V2 net output and can never flip a tie/non-improvement into
  a preferred route.
- The V1 message fee-cap check validates `transactionConfig` priority fee
  (finite non-negative safe integer, capped without truncation) and
  compute-unit limit **and rejects any ComputeBudget program instruction in a
  v1 message** (fail-closed; prevents a hostile `SetComputeUnitPrice` /
  `SetComputeUnitLimit` from bypassing `maxPriorityFeeLamports` — the M1
  bypass caught in PR #539 review). Legacy/v0 messages enforce the
  per-instruction compute-budget caps, per-unit price cap, duplicate
  rejection, and `ceil(effectiveLimit × maxPrice / 1_000_000) ≤
  maxPriorityFeeLamports`.
- JupiterZ RFQ last-look immutability verifies the candidate message bytes are
  byte-identical to the `/order` transaction; any byte mutation, missing
  signature, verification failure, or non-live mode fails closed. The strict
  RFQ submit gate (`live` mode + signed + locally verified + immutable RFQ
  bytes) is currently encoded in the formal model (Lean
  `jupiter_v2_rfq_submit_ok` + `native/tla/JupiterSwapV2.tla`) as the contract
  for future live execution wiring; the raw HTTP client
  `executeJupiterV2Order` validates only the request/response envelope and
  remains unwired from every live execution path.
- Rejection/outage always has a reachable fallback-v1 path (v1 remains the
  default execution lane).
- Quote-declared route intermediate mints are a bounded hop allowance, never a
  way around the swap's constraints: the swap's own `inputMint`/`outputMint`
  are excluded from the intermediate hop set and its budget map at the direct
  caller boundary, so an input spend still hits `expectedInputAtomic` and an
  output-token send still hits the drain rejection. A cumulative intermediate
  spend is authorized only against a positive quoted budget and only while
  `spent + amount ≤ budget`; an absent (projected-zero) budget always rejects.

## The harm if it breaks

The V2 lane is high-value infrastructure handling wallet-signed swap
transactions. A fee-cap bypass lets a remote quote/transaction builder add
unbounded priority fees; a missing V1 ComputeBudget rejection is the M1 bypass
already identified in review. Skipping RFQ byte immutability lets a last-look
counterparty mutate accounts/instructions after quoting (draining user funds
or changing the recipient). Accepting an unknown-fee/expired/unverified quote
executes on stale or untrusted prices; mis-comparing net output pays more to
V2 than v1. A shadow/off-mode submit or missing fallback could sign live V2
transactions when the operator only enabled observation.

## Where the property lives

- `engine/jupiter-v2-route.ts` — pure net-output computation
  (`computeJupiterV2NetOutputBreakdown`, `computeNetExpectedSwapOutput`),
  fail-closed comparison (`compareV2AgainstV1Route`), and mode/route selection
  (`resolveJupiterV2ModeRoute`).
- `engine/jupiter-v2-verify.ts` — `verifyJupiterV2Transaction`,
  `inspectComputeBudget` (v1 config fee cap + ComputeBudget instruction
  rejection; legacy/v0 instruction caps), `assertRfqTransactionUnmodified`
  (JupiterZ message-byte immutability), signer/program/recipient checks, and
  options/caps fail-closed validation.
- `engine/swap-tx-verify.ts` — shared decoded-instruction core used by the
  v1 verifier and this verifier (`inspectResolvedSwapInstructions`:
  SPL Token/Token-2022 tag-complete guard, System transfer-only, ATA
  create/recover policy, ComputeBudget decode + caps, ALT-program
  rejection), canonical multi-table ALT account resolution
  (`resolveVersionedAccountKeys`), and simulated inner-instruction drain
  bounds (`verifySimulatedInnerInstructions`) shared by both paths. The
  simulation filters the swap endpoints out of `routeIntermediateMints` and
  `intermediateBudgetByMint` before either branch can see them.
- `engine/swap-token-policy.ts` — SPL Token/Token-2022/System/ATA instruction
  policy and the cumulative route-intermediate authorization predicate
  `intermediateSpendAllowed` (positive budget AND `spent + amount ≤ budget`).
- `engine/jupiter-v2.ts` — observational shadow A/B helper
  (`runJupiterV2ShadowComparison`): advisory lane, local verify only, always
  fail-closed `fallback-v1` on missing wallet/`off`/transport/order errors.
- `engine/jupiter-v2-schemas.ts` — strict parsers for `/order`, `/build`,
  `/execute` and expiry timestamp normalization.
- `engine/jupiter-v2-client.ts` — raw HTTP client (`fetchJupiterV2Order`,
  `fetchJupiterV2Build`, `executeJupiterV2Order`): request validation +
  response-envelope parsing only; `executeJupiterV2Order` is unwired from
  every live execution path.
- `engine/adapter/live/swaps-and-quotes.ts` — shadow probe wiring gated on
  `JUPITER_SWAP_V2_MODE=shadow` (config enum currently `off` | `shadow`).
- Formal:
  - `native/tla/JupiterSwapV2.tla` with `JupiterSwapV2Fixed.cfg` (must pass)
    and negative controls `JupiterSwapV2FeeCapBypassBuggy.cfg`
    (`SubmittedOnlyWithValidFeeCap`), `JupiterSwapV2RfqMutatedBuggy.cfg`
    (`SubmittedOnlyUnmutatedRfq`), registered in `scripts/tla-verify.sh`.
  - `native/lean/PrismFormal/Kernels.lean` — `jupiter_v2_net_out`,
    `jupiter_v2_prefers_v2`, `jupiter_v2_route_select`,
    `jupiter_v2_quote_gate`, `jupiter_v2_v1_fee_cap_ok`,
    `jupiter_v2_legacy_fee_cap_ok`, `jupiter_v2_fee_cap_ok`,
    `jupiter_v2_rfq_bytes_immutable`, `jupiter_v2_rfq_submit_ok`,
    `intermediate_spend_allowed` plus the existing `jupiter_v2_route_action` /
    `jupiter_v2_sim_gate` / `jupiter_v2_rfq_gate` kernels.
  - `native/lean/PrismFormal/Laws.lean` — proved monotonicity (fee and
    priority-fee antitone in net out), tie/margin non-preference, off/shadow
    never-live, fail-closed unknown fee/expired/unverified/quote-unavailable
    fallbacks, V1 ComputeBudget instruction rejection, legacy/v0 ceiling
    boundary and instruction-validity failures, RFQ mutation/signature/
    verification/mode rejection laws, and the cumulative intermediate-spend
    laws (`intermediate_spend_zero_budget_rejects`,
    `intermediate_spend_over_budget_rejects`,
    `intermediate_spend_within_budget_accepts_and_is_monotone`) with a
    floor-less negative control and the at-budget boundary pin.
  - `native/lean/Main.lean` dispatch + `bench/lean-parity.test.ts` parity
    block testing TS route/verify functions against the compiled
    `prism-kernels` exe (net output breakdown, full route-selection table,
    preference vectors, V1/legacy fee-cap transactions, RFQ digest and submit
    gate, and the cumulative intermediate spend grid/boundary).
- Behavioural tests: `bench/jupiter-v2.test.ts` (parsers, client gates,
  verifier, route comparison, shadow fallback, fixtures under
  `bench/fixtures/jupiter-v2`).

## Run the check

```bash
bun run verify:tla && bun run verify:lean && \
  bun run test -- bench/jupiter-v2.test.ts bench/lean-parity.test.ts
```

Pass: every `JupiterSwapV2*` line reports `ok`; Lean builds with zero
`sorry`; `prism-kernels main` prints `300`; both test files pass with 0
skipped.

## Failure map

- `SubmittedOnlyWithValidFeeCap` → v1 ComputeBudget instruction rejection or
  fee-cap logic drifted in `inspectComputeBudget` / `jupiter_v2_v1_fee_cap_ok`
  / `jupiter_v2_fee_cap_ok`; check the M1 guard (a v1 message carrying any
  ComputeBudget instruction must always fail closed).
- `SubmittedOnlyUnmutatedRfq` → RFQ last-look immutability drifted in
  `assertRfqTransactionUnmodified` / `verifyJupiterV2Transaction` or
  `jupiter_v2_rfq_submit_ok`; mutated message bytes must never proceed.
- `NoSubmitInOffOrShadow` → `resolveJupiterV2ModeRoute` /
  `jupiter_v2_route_select` mode mapping or shadow wiring drifted.
- `SubmittedOnlyWhenLocallyVerified` / `SubmittedOnlyFreshVerifiedQuote` →
  signer/program/recipient checks, fee-known, expiry, improvement gate, or
  `verifyJupiterV2Transaction` ordering drifted.
- `FallbackOutcomeConsistent` / `FallbackOnRejectOrOutage` → fallback state
  transition or outcome recording drifted; rejected/outage paths must reach
  v1 fallback.
- `bench/lean-parity.test.ts` mismatch → TS boundary changed without updating
  the Lean port/Main dispatch, or net-output rounding/units drifted (exact
  integer bps/micros/atomic vectors).
- `bench/jupiter-v2.test.ts` failure → parser/client/verifier runtime behavior
  or fixtures drifted from the formal assumptions.

## Scratch-break proof

Temporarily flip `FeeCapBypassBug = TRUE` in `JupiterSwapV2Fixed.cfg` and
confirm `SubmittedOnlyWithValidFeeCap` fails alone; flip `RfqMutatedBug = TRUE`
and confirm `SubmittedOnlyUnmutatedRfq` fails alone (or remove the v1
ComputeBudget instruction guard / RFQ byte comparison in
`engine/jupiter-v2-verify.ts` and confirm the parity/behavioural tests catch
it). Restore before commit.

## Scope limits

The TLA+ model abstracts transaction bytes/instructions into booleans and
message digest equality, models a single quote/verify/compare/submit-or-fallback
pass per initialization, and does not model RPC transport/retry timing
(covered by the client tests and shadow fallback tests). Lean kernels quantize
fees to integer bps, landing probability to millionths, and priority fee to
output atomic units; they do not model float rounding bands or signature
cryptography. The strict RFQ submit gate allows only live mode (code 3);
canary/live route selection is formalized separately from raw submission, and
live V2 execution wiring is not enabled by the current shadow-only config enum.

## Last confirmed in sync

2026-12-29 — #1233 CodeRabbit follow-up: the simulated inner-instruction
verifier filters `inputMint`/`outputMint` out of `routeIntermediateMints` and
`intermediateBudgetByMint`, so a direct caller can never reclassify the swap
endpoints into the intermediate hop branch (input spends stay on
`expectedInputAtomic`; output sends stay on the drain rejection). Added the
`intermediate_spend_allowed` Lean kernel + zero-budget / over-budget /
within-budget monotonicity laws (floor-less negative control, boundary pin),
the `main` probe, a TS↔Lean parity grid against `intermediateSpendAllowed`, and
direct-caller regressions in `bench/swap-tx-verify-hardening.test.ts`.
`bun run verify:lean` (zero `sorry`, `main` = 300) and
`bun run test -- bench/swap-tx-verify-hardening.test.ts bench/lean-parity.test.ts`
passed; no TLA+ model changed.

2026-12-21 — #612/#624 swap-verifier hardening: v1 and v2 share the
decoded-instruction core in `engine/swap-tx-verify.ts` (canonical ALT
resolution, System transfer-only, ATA/ComputeBudget/token tag guards,
inner-instruction simulation bounds including the quoted minimum-output
arrival bound); targeted vitest
(`bench/jupiter-v2.test.ts`, `bench/swap-tx-verify-hardening.test.ts`,
`bench/adapter-swap.test.ts`, `bench/solana-rent-token2022-swap-safety.test.ts`,
`bench/tx-priority-and-rwa-hours.test.ts`) passed, and the full skill check
was rerun green: `bun run verify:tla` (121 configs, fixed pass / buggy fail),
`bun run verify:lean` (`lake build` clean), and
`bun run test -- bench/jupiter-v2.test.ts bench/lean-parity.test.ts`.

2026-12-20 — re-scanned at base `d8c3168`; `jupiter_v2_net_out` /
`jupiter_v2_prefers_v2` / `jupiter_v2_route_select` / fee-cap and RFQ
kernels+laws, differential parity vectors against the compiled kernels, and
`JupiterSwapV2.tla` with fixed + fee-cap-bypass + RFQ-mutated negative
controls still match the cited TS. Follow-up fix `ea920c2` (with `05b1910`)
rejects non-integer/unsafe v1 `transactionConfig.priorityFee` values instead
of truncating them before the cap check, with a regression test in
`bench/jupiter-v2.test.ts`; re-ran `verify:tla`, `verify:lean`,
`bench/jupiter-v2.test.ts`, and `bench/lean-parity.test.ts`.
