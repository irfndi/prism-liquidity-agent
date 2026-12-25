<p align="center"><img src="assets/prism-hero.jpg" alt="Prism autonomous Solana DLMM liquidity engine" width="100%" /></p>

<h1 align="center">Prism v0.8</h1>

<p align="center">
  <a href="https://github.com/irfndi/prism-liquidity-agent/actions/workflows/ci.yml"><img src="https://github.com/irfndi/prism-liquidity-agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" /></a>
  <img src="https://img.shields.io/badge/license-BUSL_1.1-orange" alt="Business Source License 1.1" />
  <img src="https://img.shields.io/badge/Bun-1.5-black" alt="Bun 1.5" />
  <img src="https://img.shields.io/badge/Solana-Meteora_DLMM-9945FF" alt="Solana / Meteora DLMM" />
  <img src="https://img.shields.io/badge/Lean_4_%2B_TLA%2B-Verified-16a34a" alt="Lean 4 + TLA+ Verified" />
</p>

<p align="center">Prism is an autonomous, formally verified liquidity engine for Solana Meteora DLMM pools that paper-trades locally by default and executes live only when you opt in.</p>

Concentrated liquidity earns fees only while the active bin stays inside the position range. Prism observes Meteora DLMM pools, scores volume authenticity and fee/IL quality, and runs a deterministic decision loop that rebalances or exits before range drift bleeds the position. Every on-chain action passes through ordered risk gates before a transaction is built. Live execution is Meteora DLMM only; Raydium and Orca lanes are read-only or paper-only.

## Quick start

Paper trading is the default. No Cloudflare account, registration, or wallet key is required to configure Prism and run the local agent.

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent
bun install
bun link                                  # expose the prism wrapper on PATH
HELIUS_API_KEY=$HELIUS_KEY prism setup --non-interactive
prism dev                                 # paper trading (default)
```

Inspect the local ledger from another terminal:

```bash
prism doctor
prism report --charts
prism portfolio history --charts
```

Secrets must be supplied via environment variables (`HELIUS_API_KEY`, `JUPITER_API_KEY`, keyed `SOLANA_RPC_URL`); secret argv flags are not accepted so keys never appear in shell history or process arguments. Prebuilt release bundles are available through the installer in [docs/install.md](docs/install.md).

## Architecture

<p align="center"><img src="assets/prism-architecture.jpg" alt="Prism verified hybrid architecture" width="100%" /></p>

Prism has three layers, and the TypeScript engine under `engine/` is the source of truth.

### 1. Market and on-chain data

- **Four-tier pool stats:** Meteora Data API, then DexScreener, then GeckoTerminal, then a heuristic fallback. Only the Data API provides measured fees and safety signals (blacklist, freeze, verification, farm). Secondary sources publish real volume and TVL with modeled fees, and those modeled or fabricated fees are excluded from every gate, accrual, and confidence score.
- **Safety screening:** blacklist gates are never exempted. Freeze-authority legs pass only through the stablecoin allowlist, a verified-token overlay, or explicit smart screening. Jupiter and GoPlus hard-risk signals are checked before any exemption. A raw-TLV Token-2022 gate rejects dangerous extensions and fee-bearing or live-authority transfer-fee configs unless explicitly allowed.
- **On-chain reads:** real per-bin reserves and positions come from Meteora DLMM reads, with sliced and batched RPC requests to keep wire bytes bounded.

### 2. Deterministic decision core

- **Fixed precedence:** `EXIT -> REBALANCE -> HOLD -> ENTER`. EXIT is always approved first, HOLD executes nothing, and at most one ENTER is allowed per pool per cycle with no same-cycle re-entry after an exit.
- **Ordered risk gates:** confidence floor, rolling PnL halt, per-pool position cap, portfolio drawdown, stop-loss, per-pool allocation headroom, and rebalance range limits; execution-tail checks add wallet SOL reserve, minimum ticket size, exit-impact probe, and safety pauses. Risk rejections are recorded as decisions, not execution failures.
- **Formal backing:** the shared decision, accounting, risk, sizing, settlement, and venue invariants are proven in Lean 4 (746 theorems over 207 kernels) and modeled in TLA+ (20 specs, 84 configurations, including must-fail negative controls). Both gates run in CI on every change.
- **Paper-first parity:** the same decision and risk kernel runs in paper, live, and replay paths; the bundled profiles are the conservative paper baseline `profiles/default.toml` and three starting-point presets (`conservative`, `balanced`, `research`), installable with `prism setup --preset <name>` or `prism config profile <name>`; tuned lanes stay enabled only by user-owned profiles kept outside the repo.

### 3. Execution and observability

- **Local-first state:** SQLite ledger plus `sqlite-vec` memory, with bounded retention, mode `0600` files, and offline maintenance through `prism db compact`.
- **Settlement and accounting:** realized PnL comes from the actual withdrawal, with entry overhead measured on the same basis, both legs priced or NULL, direct-leg settlement composition, a quoted-vs-spot sale-impact guard, and sale-derived actualization. `prism audit-pnl` and `prism audit-ledger` exit 1 on ledger drift.
- **Surfaces:** `prism dev`, `prism report`, `prism portfolio history --charts`, `prism status --json --offline`, the `prism mcp` stdio server, and an optional loopback read-only HTTP API on `AGENT_HTTP_PORT`.
- **Rust shadow host:** `prismd` under `native/rust/` is a paper-first shadow host that mirrors selected decisions and Lean kernels while the TypeScript engine remains authoritative.

## Core capabilities

| Capability | What it does | Key surfaces |
| --- | --- | --- |
| **Market scan and entry lanes** | `MARKET_SCAN_ENABLED=true` scans the Meteora universe, ranks pools by stable fee APR across fee/TVL windows, and turns `WATCHLIST_POOLS` into an optional overlay. Runner admission and rotation require persistence and use measured fees only. Opt-in lanes (runner, launch, hot-window, fallen-angel, bid-ask, support-range) are enabled only by user-owned local profiles kept outside the repo. | `prism config profile <path.toml>`, `prism dev` |
| **Safety and Token-2022 screening** | Blacklist gates are never exempted. Freeze-authority legs pass only through `STABLECOIN_MINTS`, a verified overlay, or `FREEZE_SMART_SCREENING`; Jupiter and GoPlus hard-risk signals are checked before exemptions. A raw-TLV Token-2022 gate rejects PermanentDelegate, NonTransferable, DefaultAccountState(Frozen), TransferHook, unknown extensions, and active Pausable or TransferFee configs (benign MetadataPointer and TokenMetadata extensions are allowed; transfer fees only with `ALLOW_TRANSFER_FEE_TOKENS=true`), failing closed on mint RPC or decode errors. | `prism doctor`, `prism dev` |
| **Settlement actualization and accounting truth** | Realized PnL is computed from the actual withdrawal plus prior claimed fees and rewards minus cost basis, with entry overhead measured on the same basis and close costs debited. Settlement sales use a quoted-vs-spot shortfall guard (`SETTLEMENT_MAX_IMPACT_PCT`, default 5%) with dyadic chunking, and finalization revises a booked figure by more than $0.05 to the sale-derived actual. Unpriced closes record NULL, never zero; USD and SOL PnL are tracked separately. | `prism audit-pnl`, `prism audit-ledger`, `prism report` |
| **VPS memory and wire budget** | Bounded LRU DLMM clients cap retained client state; SQLite uses a 4 MB page cache, no mmap, file temp store, and a 32 MiB WAL ceiling; retention prunes run in bounded chunks with row caps; logs rotate as gzip archives. `PRISM_WIRE_METER` (default `1`) reports request and response bytes per host and RPC method, while sliced and batched RPC reads reduce traffic. Systemd units set `MemoryMax` and `CPUQuota`, and `prism backup`, `prism restore`, and `prism db compact` cover host moves and maintenance. | `prism backup`, `prism restore`, `prism db compact` |
| **CLI and agent harness** | Harness writes enter the SQLite proposal queue as inert rows. `prism propose`, `prism proposals`, `prism approve`, and `prism reject` are the canonical write path, with one JSON envelope per call. `prism mcp` serves read, propose, and feedback tools over stdio and has no approve tool. `AGENT_PROPOSAL_MODE=autonomous` (default) stores proposals without applying them; `supervised` applies only human-approved, non-stale rows after full re-validation, and deterministic EXITs never need approval. `prism report` returns markout cohorts, capital-time metrics, and ASCII charts. | `prism propose`, `prism approve`, `prism mcp`, `prism report` |

## Formal verification and quality gates

| Gate | Command or workflow | Coverage |
| --- | --- | --- |
| Lean 4 proofs | `bun run verify:lean` | 746 theorems over 207 kernels with zero `sorry` or `axiom`; the compiled `prism-kernels` binary drives TypeScript differential parity vectors. |
| TLA+ models | `bun run verify:tla` | 20 specs and 84 configurations (31 must-pass fixed models and 53 must-fail negative controls) on Everystate with zero Java, no JDK, and no mutable jar download. |
| Mutation smoke | `bun run test:mutation` | 20 curated mutants across accounting, risk, cooldown, sizing, settlement, TA, and proposal safety; every mutant must be killed (weekly and on-demand CI). |
| Import boundaries | `bun run check:boundaries` | Layering rules and Tarjan SCC cycle detection across `engine/`, `cli/`, and `ops/`: 0 cycles and 0 allowlisted SCCs. |
| File-size ratchet | `bun run check:file-size` | Production modules capped at 2,000 lines with a shrink-only allowlist; currently 0 allowlisted files. |
| Agent contract evals | `bun run test:evals` | Offline docs, CLI, MCP parity, and safety fixtures with zero network access. |
| Secret scan | [CI Secret Scan workflow](.github/workflows/secret-scan.yml) | Pinned gitleaks 8.30.1 scans the working tree and the introduced commit range, including merge diffs. |
| Full gate | `bun run verify` | Toolchain, boundaries, file-size, unused exports, lint, format, docs audit, production build, Lean, tests, evals, deterministic Tear models, Rust host tests when cargo is present, and TLA+. |

## Documentation index

| Document | Contents |
| --- | --- |
| [docs/install.md](docs/install.md) | Installer, prerequisites, setup paths, and optional cloud or Telegram layers. |
| [docs/cli.md](docs/cli.md) | CLI command reference, options, and core environment summary. |
| [docs/environment.md](docs/environment.md) | Environment variables, defaults, and configuration layers; canonical source is `engine/config-service.ts`. |
| [docs/agent-harness.md](docs/agent-harness.md) | Harness integration surfaces, proposal queue safety order, and operator workflows. |
| [docs/versioning.md](docs/versioning.md) | Changesets policy, version PR flow, tags, releases, and canary builds. |
| [AGENTS.md](AGENTS.md) | Repository conventions, decision loop, architecture, testing, and config truth for contributors and agent harnesses. |

Additional references: [llms.txt](llms.txt) for the machine-readable index, [skills/prism/SKILL.md](skills/prism/SKILL.md) for the agent operating contract, [native/rust/README.md](native/rust/README.md) for the Rust shadow host, and [docs/migration-2gb-host.md](docs/migration-2gb-host.md) for the 2 GB host runbook.

## Security and risk disclaimer

Prism is source-available software provided under the Business Source License 1.1 (`BUSL-1.1`), without warranty. An individual or single legal entity may run Prism in production for free on its own self-hosted infrastructure to manage its own capital and wallets; offering Prism (or a modified version) as a hosted/managed SaaS, paid Copy-LP or signal-brokerage platform, or third-party B2B liquidity-management / POL service for external clients requires a separate commercial license from irfndi at [join.mantap@gmail.com](mailto:join.mantap@gmail.com). Non-production use is also permitted under the BSL baseline — including testing, research, development, and simulated paper trading. Versions previously released under the MIT License remain MIT; each version first distributed under `BUSL-1.1` converts to Apache License 2.0 on the fourth anniversary of its first distribution under this License (and no later than December 22, 2030). Live trading on Solana is experimental and can lose funds through smart-contract bugs, oracle and pricing errors, slippage, MEV, RPC outages, token freeze or transfer-fee behavior, and network congestion. Paper trading is the default; live execution requires an explicit wallet key and `PAPER_TRADING=false`. Run `prism doctor`, start in paper mode, review the risk gates and position caps, and test with small size before committing real capital. This is not financial advice.

Never commit `.env`, wallet private keys, API keys, or credential-bearing RPC URLs. Secrets belong only in `.env` with mode `0600` or in the process environment for services; `config.toml` and the database sidecar are for non-secret settings. Release bundles verify SHA-256 checksums, and the Secret Scan workflow runs gitleaks on every pull request and push to `main`.

## License

Prism is **source-available** under the [Business Source License 1.1](LICENSE) (`BUSL-1.1`). See [LICENSE](LICENSE) for the full terms and parameters.

- **Free (self-hosted production use):** an individual or single legal entity may run Prism in production on its own self-hosted infrastructure to manage its own capital/wallets (no hidden platform fee skims).
- **Free (non-production use under BSL):** personal use, internal evaluation by a business, testing, research, development, and simulated paper trading — no additional restrictions.
- **Commercial license required (restricted uses until the Change Date):** offering Prism (or a modified version) as a hosted/managed SaaS, paid Copy-LP / signal-brokerage platform, or third-party B2B liquidity-management / POL service for external clients. Contact [join.mantap@gmail.com](mailto:join.mantap@gmail.com).
- **Change date:** each version first distributed under `BUSL-1.1` converts to Apache License 2.0 four years after its first distribution under this License (no later than December 22, 2030); versions previously released under MIT remain MIT.
