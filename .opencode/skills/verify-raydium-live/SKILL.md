---
name: verify-raydium-live
description: Check the Raydium CLMM live-execution seam invariants (fail-closed live gate, decrease-then-close sequencing, both-legs-or-NULL realized booking, direct-leg composition once) against TLA+ fixed/buggy configs, Lean laws/parity vectors, and the adapter tests. Use when touching engine/venue-execution.ts, engine/raydium-clmm-live.ts, RAYDIUM_LIVE_ENABLED config, native/tla/RaydiumLive*, native/lean raydium_live_*/raydium_close_* kernels/Laws, or bench/raydium-clmm-live*.test.ts.
---

# Verify Raydium CLMM live seam

## The promise

The venue-agnostic live contract (`engine/venue-execution.ts`) + Raydium
CLMM adapter (`engine/raydium-clmm-live.ts`, NOT wired into the scan loop):

- refuses every live action unless ALL preconditions hold
  (`RAYDIUM_LIVE_ENABLED=true`, `PAPER_TRADING=false`, wallet present,
  execution port available) — refusal happens BEFORE any port call;
- reads (pool/list/read/value/claimable) stay available while gated off;
- close is sequenced decrease-full → NFT-close, and a landed decrease with
  a failed close surfaces as a partial-close error (position open at zero
  liquidity), never a booked close; an unreadable position-liquidity or
  owed-balance atomic fails closed before any decrease/close/claim port call
  instead of being treated as zero-liquidity;
- realized PnL books only when both withdrawn legs priced AND entry
  overhead was like-measured; otherwise NULL (never 0, never last mark),
  and pricing never blocks the close transaction itself;
- direct-leg proceeds = native-SOL delta + stablecoin legs exactly once,
  NULL when any component is unpriceable;
- the production port (`createUnavailableRaydiumClmmSdkPort`) fails closed
  on every method until the SDK pin lands (checklist in
  docs/raydium-live-clmm.md).

## The harm if it breaks

A gate bypass would put live capital behind a flag the operator never
enabled (or worse, in paper mode). A close-before-decrease or partial-close
misbook strands an NFT position or fabricates realized PnL — the exact
ledger-drift class the both-legs-or-NULL rule exists to prevent. A
double-counted direct leg corrupts settlement actualization.

## Where the property lives

- `engine/venue-execution.ts` — `evaluateVenueLiveGate`,
  `priceWithdrawnUsd`, `composeDirectLegProceedsUsd`,
  `netWithdrawnAfterOverheadUsd`, `computeVenueRealizedUsd`,
  `measureEntryOverheadUsd`, `cappedOtherAmountMaxAtomic`.
- `engine/raydium-clmm-live.ts` — `RaydiumClmmSdkPort`,
  `createUnavailableRaydiumClmmSdkPort`, `createRaydiumClmmLiveAdapter`,
  `raydiumLiveGateFromConfig`.
- `engine/config/sections/launch-venues.ts` + `engine/config/fields.ts` —
  `RAYDIUM_LIVE_ENABLED` (default false; composed into `engine/config-service.ts`).
- Formal:
  - `native/tla/RaydiumLive.tla` — invariants `NoActionWithoutGate`,
    `CloseOnlyAfterDecrease`, `RealizedOnlyWhenPriced`;
    `RaydiumLiveFixed`/`RaydiumLiveUnpricedFixed` pass;
    `RaydiumLiveGateBuggy`/`RaydiumLiveCloseBuggy`/
    `RaydiumLiveUnpricedBuggy` fail exactly one each.
  - `native/lean/PrismFormal/Kernels.lean` — `raydium_live_runs`,
    `raydium_close_after_decrease`; laws in `Laws.lean`; dispatch in
    `Main.lean`; parity in `bench/lean-parity.test.ts`.
- Tests: `bench/raydium-clmm-live.test.ts`,
  `bench/raydium-clmm-live-e2e.test.ts`, fake port in
  `bench/raydium-clmm-fake.ts`.

## Run the check

```bash
bun run verify:tla && bun run verify:lean && bun run test -- bench/raydium-clmm-live.test.ts bench/raydium-clmm-live-e2e.test.ts bench/lean-parity.test.ts
```

Pass:

- every `RaydiumLive*` line in `verify:tla` reports `ok`; each negative
  control violates exactly its named invariant;
- `verify:lean` builds;
- lean-parity live-gate (16 combos) + close-sequencing vectors pass;
- both adapter test files pass (gate-before-port-call assertions, close
  sequencing order in the fake port call log, transcript identity).

## If it fails

1. **Read the failing invariant/test name.**
   - `NoActionWithoutGate` → gate evaluation or `assertActionAllowed`
     drifted; actions must refuse before any port call.
   - `CloseOnlyAfterDecrease` → close sequencing drifted (NFT close must
     follow a landed decrease; zero-liquidity positions skip decrease by
     construction, not by flag).
   - `RealizedOnlyWhenPriced` → both-legs-or-NULL or overhead-measured
     check loosened in the exit path; restore NULL.
   - A buggy config passing (exit 0) → the model stopped detecting its
     defect; fix model/config before trusting green.
2. **Confirm against real code**, not only the model. If behavior
   intentionally changed, update TLA + Lean + parity together with code.
3. **Real bug = restore the guard/identity.** Never weaken an invariant,
   delete a negative control, or lower a law to get green.

## Prove the check still works

- remove the gate check in `openPosition` → gate-before-port-call test and
  `RaydiumLiveGateBuggy` class fail;
- swap close order (closePosition before decrease) → sequencing test on the
  fake call log fails;
- book realized from gross without overhead check → unpriced/overhead
  tests and `RaydiumLiveUnpricedBuggy` class fail.

Revert scratch breaks and re-run the command above.

## Scope and limits

- **Modeled (TLA+)**: gate conjunction, decrease→close phase order,
  priced+measured booking precondition. SDK transport, sizing, tick math,
  and persistence are out of model (covered by tests).
- **Modeled (Lean)**: gate truth table + close-sequencing projection only;
  float pricing/composition covered by TS fuzz/property tests.
- **Not covered**: live execution itself (deliberately unwired), the
  future SDK-pinning port, engine-loop wiring, settlement-job creation
  from exit results — all gated by docs/raydium-live-clmm.md checklist.

## Coverage record

| Covered files | Covered symbols |
| --- | --- |
| `engine/venue-execution.ts` | `evaluateVenueLiveGate`, `priceWithdrawnUsd`, `composeDirectLegProceedsUsd`, `netWithdrawnAfterOverheadUsd`, `computeVenueRealizedUsd`, `positionClosable` |
| `engine/raydium-clmm-live.ts` | `createRaydiumClmmLiveAdapter`, `createUnavailableRaydiumClmmSdkPort`, `raydiumLiveGateFromConfig`, `raydiumClmmCanRebalance`; strict unreadable-atomic close/claim guards |
| `engine/config/sections/launch-venues.ts`, `engine/config/fields.ts` | `RAYDIUM_LIVE_ENABLED` (default false; config sections/fields compose into `engine/config-service.ts`) |
| `native/tla/RaydiumLive.tla`, `RaydiumLiveFixed.cfg`, `RaydiumLiveUnpricedFixed.cfg`, `RaydiumLiveGateBuggy.cfg`, `RaydiumLiveCloseBuggy.cfg`, `RaydiumLiveUnpricedBuggy.cfg` | gate, close-sequencing, priced-booking invariants and negative controls |
| `native/lean/PrismFormal/Kernels.lean`, `Laws.lean`, `native/lean/Main.lean`, `bench/lean-parity.test.ts` | `raydium_live_runs`, `raydium_close_after_decrease`, venue capability/fee/lock kernels + parity vectors |
| `bench/raydium-clmm-live.test.ts`, `bench/raydium-clmm-live-e2e.test.ts`, `bench/raydium-clmm-fake.ts` | gate-before-port-call, sequencing order, unreadable-atomic refusal, fake-port transcript tests |

Last confirmed in sync at commit: `09fe7ba` (re-scanned from base `d8c3168`;
unreadable position liquidity or owed balances now fail closed before any
decrease/close/claim port call, with a companion test in
`bench/raydium-clmm-live.test.ts`). Move that commit forward only after
re-running the check **and** reading the cited TLA/Lean/TS sources to confirm
the models still describe them.
