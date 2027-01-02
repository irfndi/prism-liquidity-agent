---
"prism-liquidity-agent": minor
---

Add an opt-in (`ATA_RENT_RECLAIM_DUST_BURN_ENABLED`, default false) guarded
sub-dust burn-then-close ATA rent reclaim. Unswappable dead meme dust (a
terminal `fee_conversion_pending` leg whose swap can never fill) is not
zero-balance, so the existing empty-ATA sweep traps its rent forever. The new
pass burns the whole balance and closes the account in ONE atomic transaction
only when every guard holds: known live valuation at or under BOTH 0.0005 SOL
and $0.03 USD, non-major/stablecoin mint, classic SPL or explicitly-safe
Token-2022 mint/account extensions, no open position / active settlement /
pending fee conversion, and mint-level Prism bot provenance (closed position,
terminal settlement, terminal fee conversion). Any unavailable or unknown check
refuses; a configurable per-cycle cap bounds transactions and every burn emits
a `rent_reclaim_dust_burn` structured audit event with the mint, atomic amount,
USD/SOL valuation and reclaimed lamports. The per-cycle cap bounds burn
transactions after eligibility (a bounded scan continues past refused
accounts), paper-exited rows never establish provenance, a successful burn is
never also reported as a skipped non-zero ATA, and a submitted-but-unconfirmed
burn is retained as an unresolved receipt with its signature (never counted as
a confirmed burn). The verdict is the integer
`ata_dust_burn_verdict` kernel with a Lean no-allow law set and a Blood
`ata-reclaim` parity family (83 fixture rows), alongside 34 unit/E2E tests.
