# Robinhood Chain scope and Blood kernel spec

Status: **scope + `robinhood` and `robinhood-permissions` pure-kernel families
+ read-only EVM chain seam wired to the Blood-primary descriptor guard.** The TS
read-only seam (chain descriptor, `ChainContext`, JSON-RPC context, EVM CLMM
pool read, `PoolFacts` normalization and a read-only venue adapter) landed and
the adapter now evaluates the Blood `robinhood-permissions` descriptor guard
before every pool read (fail-closed to null). There is still no signing,
transaction construction, submission, engine execution wiring or ledger
migration. Existing Solana paths are unchanged.

Facts this scope is built on:

- **Chain:** Robinhood Chain, an Arbitrum Orbit L2 on Ethereum (Ethereum blobs
  for data availability, ETH gas), EVM-compatible.
- **Chain IDs:** `4663` mainnet, `46630` testnet.
- **RPC:** Alchemy or public endpoints. EVM tooling is compatible.
- **Assets:** tokenized Stock Tokens and ETFs are ERC-20-style with 18-decimal
  base units (`uint256` amounts). Gas and EIP-1559 fee fields are wei amounts.
- **Repo state:** no EVM support exists today. Unlike the Solana lane there is
  no legacy TypeScript decision oracle to port 1:1, so the Blood kernels are
  the primary implementation of these pure decisions and their golden fixtures
  are the spec.

## 1. Ownership line

TypeScript owns everything with an external side effect or a secret:

- EVM **RPC/HTTP** calls, request pacing, provider failover and error mapping.
- **Nonce** management and **gas estimation** (including fee-market polling).
- **Transaction construction** (calldata, `to`, `value`, `chainId`, EIP-1559
  fields) and replay protection.
- **secp256k1 signing** and key handling. Keys never enter Blood.
- **Submission** (`eth_sendRawTransaction`) and receipt tracking.
- The **SQLite ledger** with an explicit `chain_id` (positions, fills, closes,
  and paper rows must be chain-scoped).

Blood owns **only pure integer decisions**:

- No HTTP/TLS, no RPC credentials, no filesystem or DB writes, no keys, no
  signing and no transaction submission.
- Inputs are integer projections passed by the TypeScript seam (wide integers
  as decimal strings); outputs are booleans, small integers or decimal strings.
- Every kernel is deterministic, overflow-safe and fails closed on malformed
  input or missing data.

This matches the existing Blood boundary: keys, signing, settlement, RPC auth
and the SQLite ledger stay in TypeScript, and the Blood lane is proven on the
integer kernel surface first.

## 2. Kernel family candidates

Because there is no legacy TS oracle for this chain, each new family is
specified by its Blood kernels plus a golden fixture table (and an independent
BigInt reference used only by the fixture generator and parity gate). Candidate
families:

| Candidate family | Pure decision | Notes |
| --- | --- | --- |
| **Trading calendar / market hours** | US equity session open/closed vs 24/7 crypto | integer UTC seconds; host resolves DST and holidays. **Drafted now.** |
| **Stock-token units / lots** | whole-token scaling, lot floor/remainder, checked lot order | 18-decimal base units (`uint256`); zero lot size fails closed. **Drafted now.** |
| **EIP-1559 fee checks** | fee-cap validity, effective priority fee, worst-case fee vs budget | wei fields (`uint256`); overflow-safe comparison. **Drafted now.** |
| **Transfer restriction / permission screen** | whitelist/blacklist, freeze/pause, transfer-agent or jurisdiction restrictions | inputs are decoded flags supplied by the TS adapter; fail closed when a token is restricted or unknown. Next family. |
| **Chain-constant descriptor checks** | chain ID is mainnet/testnet, gas token is ETH with 18 decimals, stock-token decimals is 18 | descriptor guard before any quote or transaction is accepted. |
| **Robinhood DEX pool/liquidity gates** | TVL, liquidity depth, fee/volume sanity, utilization and tick/range gates for any Robinhood DEX venue | venue-specific parameter forms, same integer grid as the existing Solana pool gates. |
| **Quote sanity / slippage** | minimum out, max slippage, lot-aligned quantity, quote freshness | TS fetches quotes; kernel checks integer amounts/freshness. |

The first family implemented in this slice is the `robinhood` kernel family
covering the three pure decisions that need no external data: EIP-1559
fee-cap/priority checks, stock-token lot/decimal rounding, and market-hours
window checks against integer UTC seconds.

## 3. Integer width and overflow safety

On-chain quantities do not fit in a u64:

- **u64** is enough for timestamps (UTC seconds), weekday indices, gas limits,
  decimals, chain IDs, basis-point rates and counts. It is also the JSON scalar
  for these fields.
- **`uint.U256`** (`pkg/uint`, added as a Blood dependency) is required for
  wei fee fields (`baseFeePerGas`, `maxPriorityFeePerGas`, `maxFeePerGas`,
  `feeBudgetWei`) and 18-decimal stock-token base units. ERC-20 balances and
  amounts are `uint256`; a 1 ETH budget is `10^18` wei and stock token amounts
  exceed `2^53` immediately, so neither JSON numbers nor u64 are safe.
- **`uint.U128`** is available as a narrower intermediate but is not required
  by this family; keeping fee and token amounts at U256 avoids mixed-width
  conversions at the seam.

Overflow-safe rules used by the family:

- `maxFeePerGas >= baseFeePerGas && maxPriorityFeePerGas <= maxFeePerGas - baseFeePerGas`
  instead of `base + priority <= maxFee` (no addition wrap).
- Effective priority is `min(maxPriority, maxFee - base)` after an ordering
  guard, and `0` when the cap does not cover the base fee (never underflow).
- Budget checks use `maxFee <= feeBudget / gasLimit` instead of
  `gasLimit * maxFee <= feeBudget`; a zero gas limit is trivially in budget.
- Lot products and whole-token scaling use `checked_mul`; overflow returns
  `None` (fail-closed) rather than wrapping. Zero lot size yields zero lots and
  zero remainder instead of dividing by zero.
- Wide fields travel across the JSON seam as **decimal strings** and are parsed
  with `uint.U256.parse_dec`; parse failure rejects the payload.

`docs/blood-migration.md` records the same width policy for the existing
families: u64/i64 for integer grid values, and exact wide arithmetic where the
domain requires it.

## 4. What TypeScript must provide

The kernels are unusable without an adapter seam. The TS side owns:

1. **Chain descriptor** — `chainId` (`4663`/`46630`), name, RPC endpoints,
   native gas token (`ETH`, 18 decimals), explorer and the stock-token list.
   The descriptor is checked before any mode is enabled. *Landed read-only:*
   `engine/chains/robinhood.ts` carries the network/chain-id/native-asset/
   stock-token-decimals descriptor and reads `ROBINHOOD_RPC_URL`; the
   stock-token address list and explorer URL await the venue metadata slice
   and are never fabricated.
2. **EVM RPC adapter** — typed methods for `eth_chainId`, latest block
   `baseFeePerGas`, `eth_getTransactionCount`, `eth_estimateGas`,
   `eth_sendRawTransaction` and receipt reads, with pacing, provider failover
   and breaker behavior matching the existing adapter architecture. *Landed
   read-only:* `evm_chainId`, latest-block `baseFeePerGas` and `eth_call`
   through `engine/chain-context.ts` + `engine/chains/robinhood.ts`; nonce,
   gas estimation for a transaction, submission and receipts stay future TS
   work behind the same ownership line.
3. **EIP-1559 fee source** — supplies `baseFeePerGas`, a priority-fee
   suggestion and the caller's fee budget in wei as decimal strings. It may
   call the `robinhood` kernel checks before constructing a transaction.
   *Landed read-only:* `readBaseFeePerGasWei()` returns an exact wei bigint;
   priority-fee suggestion and transaction construction are not in this slice.
4. **Stock-token metadata and quote source** — decimals, lot size in base
   units, minimum/tradable amounts, plus a quote source for the DEX venue
   (pool liquidity, price, estimated fill). The adapter converts amounts to
   decimal strings; the kernel decides whole lots and lot remainders.
   *Landed read-only:* the EVM adapter reads token `decimals()`/`symbol()`,
   pool `slot0()`/`liquidity()`/`fee()`/`tickSpacing()` and normalizes them
   into `VenuePoolSnapshot` + `PoolFacts`; no swap quote source yet.
5. **Trading calendar input** — the host computes US equity session boundaries
   in UTC seconds (with DST and holidays) and the venue kind; holidays can be
   encoded as a closed/empty window. The kernel does not read a clock or a
   timezone database.
6. **Permission/token restriction flags** — decoded booleans for transfer
   restrictions (allowlist/blacklist/freeze/pause/transfer agent) supplied by
   the TS metadata reader for the later permission family.
7. **Kernel client and ledger seam** — a worker/serve or direct binary client
   that sends fixture-shaped payloads, maps outputs back to typed results and
   records decisions in the audit trail. The SQLite ledger needs a `chain_id`
   column (and position identity must include the chain) before any position
   is persisted. (The `chain_id` identity column landed in migration v63; no
   Robinhood position rows are written in this read-only slice.)

## 5. First family: `robinhood`

Files:

- `native/blood/robinhood_kernels.blood` — pure kernels and fixture runner.
- `native/blood/prism_kernels.blood` — `robinhood` subcommand dispatch.
- `native/blood/fixtures/robinhood-cases.json` — 14 fee + 13 stock + 11 session
  golden rows (38 rows).
- `scripts/blood/robinhood-spec.ts` — independent BigInt reference used by the
  generator and parity gate.
- `scripts/blood/gen-robinhood-fixtures.ts` — fixture generator.
- `scripts/blood/parity-robinhood.ts` — fixture staleness + Blood output diff,
  registered in `scripts/blood/parity.ts`.
- `native/blood/kernel_tests.blood` — boundary, invariant and negative-control
  tests.

Kernels:

- `eip1559_fee_cap_ok(baseFeePerGas, maxPriorityFeePerGas, maxFeePerGas)`
- `eip1559_effective_priority_fee(baseFeePerGas, maxPriorityFeePerGas, maxFeePerGas)`
- `eip1559_max_tx_fee_within_budget(gasLimit, maxFeePerGas, feeBudgetWei)`
- `stock_decimals_ok(decimals)`
- `stock_whole_to_base_units(wholeUnits, decimals)`
- `stock_lot_floor(amountBaseUnits, lotSizeBaseUnits)`
- `stock_lot_remainder(amountBaseUnits, lotSizeBaseUnits)`
- `stock_lot_order_base_units(lots, lotSizeBaseUnits)`
- `unix_weekday_utc(nowUtcSecs)`, `equity_weekday_utc(nowUtcSecs)`
- `market_window_open(nowUtcSecs, openUtcSecs, closeUtcSecs)`
- `equity_session_open(nowUtcSecs, openUtcSecs, closeUtcSecs)`
- `market_session_open(nowUtcSecs, openUtcSecs, closeUtcSecs, venueAlwaysOpen)`

The stock-token decimals descriptor (`STOCK_TOKEN_DECIMALS = 18`) is pinned in
the family and covered by tests; chain IDs `4663` / `46630` are also pinned by
the `robinhood-permissions` descriptor guard below.

### Second family: `robinhood-permissions` (Blood primary)

Files:

- `native/blood/robinhood_permissions_kernels.blood` — pure descriptor guard
  and transfer-restriction screen plus fixture runner.
- `native/blood/prism_kernels.blood` — `robinhood-permissions` subcommand.
- `native/blood/fixtures/robinhood-permissions-cases.json` — 10 descriptor +
  12 permission golden rows (22 rows).
- `scripts/blood/gen-robinhood-permissions-fixtures.ts` and
  `scripts/blood/parity-robinhood-permissions.ts` — fixture generator and
  parity gate over the independent BigInt reference in `robinhood-spec.ts`.
- `engine/blood-robinhood-kernels.ts` — shared Blood-primary client for both
  `robinhood` and `robinhood-permissions` (persistent worker, no TS twin).

Kernels:

- `chain_id_ok(chainId)` — accepts mainnet `4663` or testnet `46630` only.
- `descriptor_ok(networkCode, eip155ChainId, nativeDecimals, stockTokenDecimals)`
  — the network code selects the expected chain id, ETH stays 18 decimals and
  stock tokens stay 18-decimal ERC-20s; unknown network codes fail closed.
- `transfer_restriction_allows(known, paused, frozen, blacklisted,
  whitelistRequired, whitelisted, transferAgentBlocked, jurisdictionBlocked)` —
  fail closed on unknown or restricted tokens; an allowlist must explicitly
  list the token.

The read-only EVM adapter calls `robinhoodDescriptorGuardKernel` before every
pool read and returns null when the kernel is unavailable or the descriptor is
invalid. The fee/stock/session kernels are exposed through
`engine/blood-robinhood-kernels.ts` for the future quote/transaction path;
RPC/TLS/auth, nonce/gas estimation, transaction construction, signing,
submission and the SQLite ledger remain TypeScript. Token restriction flag
decoding is not yet implemented in the read-only adapter, so `safety` fields
remain null and downstream gates fail closed.

Negative control: the kernel tests include off-by-one boundary cases (one wei
over the fee cap, one second before/at session close, inverted and empty
windows) so a mutation of any comparison constant turns tests or parity red.

Verification:

```bash
bun run scripts/blood/gen-robinhood-fixtures.ts
bun run verify:blood robinhood      # with blood on PATH or BLOOD_BIN set
( cd native/blood && blood test . && blood lint . && blood check . )
bun run blood:bandage
```

## 6. Read-only EVM chain seam (landed)

Files:

- `engine/chain-context.ts` — `ChainContext`, `EvmReadOnlyChainContext`,
  `VenueReadOnlyAdapter` (the read-only subset of `VenueExecutionAdapter`:
  `venue` + `getPool`, plus `readPoolFacts`). No signer, nonce/gas mutation,
  transaction construction or submission method exists on the interface.
- `engine/chains/robinhood.ts` — Robinhood Chain descriptor (chain ids
  `4663`/`46630`, native ETH 18 decimals, stock-token decimals 18, ledger chain
  tag `"robinhood"`), EVM address boundary, and a read-only JSON-RPC context
  that verifies `eth_chainId` before any read. The RPC URL is resolved from
  `ROBINHOOD_RPC_URL` (or the explicit option); no endpoint is invented.
- `engine/venues/robinhood-evm-readonly.ts` — the `"robinhood-evm"` venue
  descriptor's read-only adapter. It reads a standard Uniswap-v3-style CLMM
  pool (`token0`, `token1`, `fee`, `tickSpacing`, `slot0`, `liquidity`) plus
  ERC-20 `decimals`/`symbol` via `eth_call`, and normalizes the result into
  `VenuePoolSnapshot` and `PoolFacts`.
- `engine/venue.ts` — the `"robinhood-evm"` descriptor is capability-only
  (`execution: null`, chain `"robinhood"`, concentrated-tick semantics,
  `quotingEntryPoint: "evm"`); it is never added to the Solana execution
  registry.

### Fields Robinhood Chain RPC does not expose (all explicitly `null`)

Plain chain RPC has no indexer, so these metrics are `null`, never zero:

- **TVL USD, 24h volume, 24h fees, APR, token USD prices** —
  `tvlUsd`/`volume24hUsd`/`fees24hUsd`/`aprPct`/`token.priceUsd` are null and
  `statsSource` is `"unknown"`. The engine's measured-volume/measured-fee
  signals therefore stay unmeasured and ENTER gates fail closed.
- **Safe metadata** — `blacklisted`/`verifiedX`/`verifiedY`/`freezeDisabledX`/
  `freezeDisabledY`/`hasWarning` stay null until the permission family
  decodes the token restriction flags; triage emits the safety-incomplete
  warning.
- **Net drift** — `PoolFacts.netDriftBps` is null (no snapshot history in this
  slice) and `driftGateRejectedFromFacts` rejects unknown drift, so the drift
  ENTER gate fails closed.
- **Bin geometry and utilization** — active/lower/upper bin, bin step, drift
  bins and bin utilization are null because the descriptor is a
  concentrated-tick venue and declares `hasBinUtilization: false`.
- **Position range** — `PoolFacts.inRange` and edge distances stay null unless
  a caller supplies the position tick range to `readPoolFacts(poolAddress,
  { lowerTick, upperTick })`; the read alone never guesses a range.
- **Safety/limits** — no swap quote, no position/NFT read, no transaction
  path and no execution-mode approval exist in this slice; the venue is
  capability-only read surface.

Reads fail closed to null on invalid address, chain-id mismatch, HTTP/RPC
error, timeout or malformed payload. Tests pin the normalization and every
null-metric outcome (`bench/robinhood-chain-seam.test.ts`).

## 7. Recommended next slice

1. **Wire the read-only adapter** into the venue inspector / a read-only CLI
   path once a concrete Robinhood DEX pool contract and RPC provider are
   selected, and add the venue quote source (still read-only); the Blood
   descriptor guard is already on the pool-read path.
2. **Permission flag decoding**: read transfer-restriction flags in the TS
   metadata reader and feed them to the already-wired
   `robinhoodTokenTransferAllowedKernel`, so `safety` metadata stops being
   null.
3. **Robinhood DEX liquidity gates**: pool/TVL/utilization kernels once a
   concrete venue quote source is selected — with TVL/volume/fees still
   unavailable from chain RPC unless a vetted indexer is added.
