---
name: verify-ata-dust-burn
description: Check the opt-in guarded sub-dust burn + ATA close reclaim (all-guards-hold verdict, known live valuation under BOTH 0.0005 SOL and $0.03, non-major mint, classic or explicitly-safe Token-2022 extensions, no open position / active settlement / pending fee conversion, proven bot provenance, freeze/owner checks) against the Lean `ata_dust_burn_verdict` laws, the Blood `ata-reclaim` kernel/parity fixture, and the adapter send path. Use when touching engine/ata-dust-burn.ts, engine/ata-rent-reclaim.ts, engine/blood-ata-reclaim-kernels.ts, the dust-burn sections of engine/adapter/live/wallet-and-positions.ts, native/lean ata_dust_burn_*, or native/blood/ata_reclaim_kernels.blood.
---

# Verify the guarded sub-dust burn reclaim

## The promise

`engine/ata-rent-reclaim.ts` closes only ZERO-balance ATAs by default. The
opt-in `ATA_RENT_RECLAIM_DUST_BURN_ENABLED` (default **false**) pass is the one
path allowed to burn a NON-zero balance, and it may fire only when **every**
guard holds:

1. the explicit flag is on (missing/false refuses);
2. the live valuation is known — the mint price, SOL price and mint decimals
   all resolved live in this pass (any miss refuses);
3. dust value ≤ **0.0005 SOL** AND ≤ **$0.03 USD** (both ceilings, `≤`);
4. the mint is not a major/stablecoin (built-in quote majors + configured
   `STABLECOIN_MINTS`);
5. the mint is not in an open/pending-close position, not in a non-terminal or
   recently-landed `settlement_jobs` row, and not in a pending/partial
   `fee_conversion_pending` row;
6. the mint has Prism bot provenance — a closed position, a confirmed/terminal
   settlement job, or a converted/terminal fee-conversion row (unknown refuses);
7. the token account is wallet-owned, initialized, unfrozen, and Token-2022
   safe (only metadata extensions on the mint; only immutable-owner /
   zero-withheld transfer-fee extensions on the account; unknown extensions
   refuse);
8. the per-cycle cap bounds the number of burn+close transactions.

Only then does the adapter build ONE atomic transaction — `Burn(whole balance)`
then `CloseAccount` — and send it. **Nothing else may construct a dust burn.**

## The harm if it breaks

Burning a token is irreversible. A missed guard can destroy a valuable
position leg, a user-managed wallet holding, an in-flight settlement input, or
a token whose transfer-fee/hook semantics make the close unsafe. The
provenance + valuation + exclusion stack is the difference between reclaiming
~0.00204 SOL of dead rent and destroying real capital; there is no on-chain
recovery.

## Where the property lives

- `engine/ata-dust-burn.ts` — TS source of truth `evaluateAtaDustBurnVerdict`,
  the valuation projection, `token2022MintSafeForBurn`,
  `tokenAccountSafeForBurn`, `mintDecimalsForBurn`, `majorMintsFor`,
  `normalizeDustBurnMaxPerCycle`.
- `engine/ata-rent-reclaim.ts` — `buildDustBurnCloseInstructions` (Burn + Close
  in one size-checked plan); existing zero-balance selection is unchanged.
- `engine/adapter/live/wallet-and-positions.ts` — `collectDustBurnProvenance`
  and `dustBurnPass` (fresh account/mint read, fresh prices, kernel dispatch,
  one tx per account, `rent_reclaim_dust_burn` audit log).
- `engine/blood-ata-reclaim-kernels.ts` — shadow/fallback dispatch
  (`ata-reclaim` family) over the same integer verdict.
- `native/lean/PrismFormal/Kernels.lean` — `ata_dust_burn_verdict`; probe
  dispatch in `native/lean/Main.lean` (`ata_dust_burn_verdict`).
- `native/lean/PrismFormal/Laws.lean` — `ata_dust_burn_disabled_never_allows`,
  `..._unknown_valuation_never_allows`, `..._major_...`, `..._frozen_...`,
  `..._token2022_ineligible_...`, `..._open_position_...`,
  `..._active_settlement_...`, `..._pending_fee_conversion_...`,
  `..._non_bot_...`, `..._above_sol_ceiling_...`, `..._above_usd_ceiling_...`,
  plus the allow/ceiling pins.
- `native/blood/ata_reclaim_kernels.blood` + `scripts/blood/oracle-ata-reclaim.ts`
  + `scripts/blood/parity-ata-reclaim.ts` + fixture table.
- Tests: `bench/ata-dust-burn.test.ts` (every guard, both ceilings, Token-2022
  mint/account extensions, atomic instruction, adapter send/dry-run/flag-off).

## Run the check

```bash
bun run verify:lean \
  && bun run verify:blood -- ata-reclaim \
  && bun run test -- bench/ata-dust-burn.test.ts bench/lean-parity.test.ts
```

Pass: `lake build` has zero `sorry` and every `ata_dust_burn_*` law proves;
the `ata-reclaim` fixture table agrees with Blood (or the optional toolchain is
absent and the gate skips); the adapter suite passes including the atomic
Burn+Close send, the flag-off no-op, missing-provenance refusal, unknown-price
refusal and dry-run.

## If it fails

1. **Lean law failure** = a guard can be bypassed. Re-read
   `ata_dust_burn_verdict`; never reorder it so a safety guard comes after the
   allow path. A wrong constant (0.0005 SOL / $0.03) must be changed in the TS
   predicate, the kernel, the fixture generator and this skill together.
2. **Blood disagreement** = the TS predicate and the Blood/Lean twin mean
   different things; fix the kernel, not the fixture. Never regenerate a
   fixture to hide a disagreement.
3. **Adapter test failure** = the fresh re-read, provenance read, or send path
   no longer fails closed. Unknown provenance, missing price, missing mint
   decimals, a null fresh account or a changed on-chain state must SKIP, and a
   failed send must be reported as `burn-close-failed` without aborting the
   zero-balance reclaim.
4. **A guard added/removed** updates the kernel, the Lean law, the fixture
   generator and this skill in the same change.

## Scope limits

The kernel decides only eligibility; RPC, transaction construction, signing and
send stay TypeScript. The pass is not booked into trading PnL/loss halts (rent
reclaimed, not strategy income). Exits are never blocked by any dust-burn
condition, and the zero-balance reclaim path keeps its own exclusions
unchanged.

## Last confirmed in sync

2027-01-02: `ata_dust_burn_verdict` / `ata_dust_burn_*` laws proved; Blood
`ata-reclaim` 83-row fixture parity green; 34 adapter/predicate tests green.
