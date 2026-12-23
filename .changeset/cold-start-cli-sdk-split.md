---
"prism-liquidity-agent": patch
---

CLI cold start: keep the Solana SDK graph out of command groups that never touch a pool. The adapter
layers moved to a dedicated `cli/runtime-adapter.ts` that only the live-read commands (portfolio,
report, close) import statically and that `status` awaits at run time, so `cli/runtime.ts` — imported
by every command group — no longer drags `@meteora-ag/dlmm`, `@coral-xyz/anchor` and
`@solana/web3.js` into `proposals`, `mcp`, `feedback`, `resume`, `config` and friends. `status` now
reads its wallet/SOL delegates from `cli/lib/portfolio-state.ts` instead of `cli/portfolio.ts`, so
registering that group stays off the adapter graph; it still reaches `@solana/web3.js` through
`cli/wallet.ts` for the pubkey display line, and that exemption is recorded in the boundary check.

The status read model imports `@solana/web3.js` at the wallet-derivation call instead of module scope
and reports the outcome as a discriminated result: an SDK LOAD failure is no longer flattened into
"no wallet" and then into the `paper` wallet namespace. A live agent fails that read closed; a paper
agent proceeds and the model carries `walletAddressError` so the paper-scope read cannot be mistaken
for a deliberate paper run. Healthy derivation is unchanged: same `Keypair.fromSecretKey` →
`publicKey.toBase58()` address, and an unparseable key still reports no wallet without an error.

Measured on commit 7a8c2c5 (7 cold runs per case, median): `prism proposals --help` 0.56 s / 93.8 MB
RSS -> 0.25 s / 67.1 MB, `prism config --help` 0.51 s -> 0.26 s, `prism mcp --help` 0.53 s / 99.7 MB ->
0.31 s / 80.2 MB, `prism proposals` 0.62 s / 137.1 MB -> 0.38 s / 114.4 MB, `cli/runtime.ts` import
442 ms / 91 MB -> 249 ms / 63 MB. Engine bootstrap (`engine/program.ts`) and backtest imports are
unchanged — they use the SDK at cycle one by design — and `prism status --offline` is unchanged at run
time because its wallet and settlement reads are chain reads.

`bun run check:boundaries` now fails if a guarded cold-start root regains a static SDK import chain,
matching package subpaths, comment-injected imports and same-line statements while ignoring type-only
statements; negative controls live in `bench/import-boundaries.test.ts`, the wallet-scope decision is
pinned by `bench/harness-wallet-scope.test.ts`, and `bun run perf` reports the CLI graph cost next to
the engine probes.
