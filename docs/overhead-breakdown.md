# Entry-overhead breakdown and opt-in controls (PRIS-234)

The live 30d book (2026-12-30, n=156 small tickets, ~$80 ticket) measured
`entry_overhead_usd` averaging **$1.29/trade** against **$0.715/trade** gross
fees. That measured number is the wallet cash spent beyond the deposit, so it
includes **refundable** DLMM account rent. Pricing the actual on-chain stack
(see `engine/overhead-breakdown.ts` and `bun run overhead-breakdown`) shows:

| component | at $80 ticket / SOL $30.79 | refundable | share |
|---|---:|---|---:|
| DLMM position account rent (first 70 bins, `POSITION_FEE`) | $1.2900 | yes | 100.0% |
| extra-bin position rent (per bin over 70, 112 bytes) | $0.0000 | yes | 0.0% |
| new bin-array rent (0.07143744 SOL each, when initialized) | $0.0000 | no (shared pool account) | 0.0% |
| new bitmap-extension rent (0.01180416 SOL, when initialized) | $0.0000 | no (shared pool account) | 0.0% |
| token ATA rent (new pool-token account) | $0.0000 | yes | 0.0% |
| temporary wSOL account rent | $0.0000 | yes | 0.0% |
| base transaction fee (5,000 lamports/tx) | $0.0002 | no | 0.0% |
| priority fee (capped at `MAX_PRIORITY_FEE_LAMPORTS`) | $0.0000 | no | 0.0% |
| entry prep swap fee / extra route-hop fee / price impact | $0.0000 | no | 0.0% |
| Jito tip (the dontfront marker is read-only, pays nothing) | $0.0000 | no | 0.0% |

The implied SOL price is $1.29 / 0.04189984 SOL ≈ $30.79. The breakdown lands
on the measured overhead: **~99.9% of the reported entry overhead is the
refundable position-account rent lock, and the sunk entry cost is well under
$0.01/trade at the shipped defaults.** That is why the head-to-head
"$1.29 overhead vs $0.715 fees" comparison is misleading: rent is returned on
close, whereas fees are received.

The runnable readout is:

```bash
bun run overhead-breakdown --ticket=80 --overhead=1.29 --fees=0.715
bun run overhead-breakdown --db=$HOME/.local/share/prism/prism.db --json
```

`--db` summarises real LIVE ledger rows (closed positions with a `position_pubkey`,
`entry_overhead_usd`, `deposited_usd`, `entry_sol_price_usd`, and their ENTER-event
`adapterOverheadUsd` / `prepCostUsd` metadata). Measured and modeled totals are
reported separately; any unexplained measured residual stays visible as
`unallocatedMeasuredUsd` rather than being folded into the model. A missing,
unreadable, or empty `--db` exits non-zero instead of silently falling back to
the aggregate.

## Where the real per-trade cost lives

When an entry uses prep swaps (SOL-funded mode), additional components become
sunk. Example at $40 swapped notional, 2 route hops, 10 bps impact, 50,000
micro-lamports priority price:

- first-hop pool fee: $0.100
- extra route-hop fee: $0.100
- price impact: $0.040
- priority fee: $0.0022
- base fee: $0.0002

The same model produces the opt-in reduction estimates:

| lever | estimated saving / trade | notes |
|---|---:|---|
| Single-hop routes (`onlyDirectRoutes`) | $0.10 for a 2-hop, $40 prep swap | entry-prep only; avoids one extra pool fee/hop |
| Trim prep-swap input buffer (100 → 25 bps) | ~$0.001 | small over-swap dust only |
| Priority-fee clamp (100k → 20k lamports cap) | ~$0.0015 | zero when priority fees are off (default) |
| Ticket-size floor | not a per-trade saving | moves rent/sunk share: at $80, sunk <0.01% and all-in rent = 1.6% of ticket |
| ATA rent reclaim | 0.00203928 SOL per reclaimed account | already default-on (`ATA_RENT_RECLAIM_ENABLED`) |
| Jito tip | $0 | dontfront marker is a read-only account marker |

## Opt-in code added (no live default changed)

- `engine/overhead-breakdown.ts` — pure breakdown and savings model; constants
  match `@meteora-ag/dlmm` and Solana rent math.
- `SwapRequest.onlyDirectRoutes` — when a caller sets it, the Jupiter quote
  URL appends `onlyDirectRoutes=true`; omitted by default.
- `EntryPrepApi.prepareEntryTokens` accepts optional `onlyDirectRoutes` and
  `prepBufferBps` (default 100 = the shipped 1% buffer); neither is passed by
  the live call site, so live behavior is unchanged.
- `scripts/overhead-breakdown.ts` (`bun run overhead-breakdown`) — read-only
  ledger/aggregate report plus scenario estimates.

## Recommendation

- Do not change live defaults. Most of the reported $1.29 is a refundable
  balance-sheet lock, not a PnL drag; the sunk stack is already tiny at the
  shipped priority-fee (off) and routing defaults.
- When enabling priority fees or prep swaps, use `PRIORITY_FEE_MICRO_LAMPORTS`
  with the existing `MAX_PRIORITY_FEE_LAMPORTS` clamp, and prefer
  `onlyDirectRoutes: true` on prep swaps where direct liquidity exists.
- Keep ranges at or under 70 bins where possible: each extra bin adds
  rent-exempt data, and each newly initialized bin array locks 0.07143744 SOL
  (bitmap extension 0.01180416 SOL) in a shared pool account that is not
  returned to the position owner on close.
- Use `--db` against a live ledger copy for the exact per-component split
  before changing any downstream gate.
