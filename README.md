<p align="center"><img src="assets/prism-hero.jpg" alt="Prism autonomous Solana DLMM liquidity engine" width="100%" /></p>

<h1 align="center">Prism</h1>

<p align="center">
  <a href="https://github.com/irfndi/prism-liquidity-agent/actions/workflows/ci.yml"><img src="https://github.com/irfndi/prism-liquidity-agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" /></a>
  <img src="https://img.shields.io/badge/license-BUSL_1.1-orange" alt="Business Source License 1.1" />
  <img src="https://img.shields.io/badge/Bun-1.5-black" alt="Bun 1.5" />
  <img src="https://img.shields.io/badge/Solana-Meteora_DLMM-9945FF" alt="Solana / Meteora DLMM" />
  <img src="https://img.shields.io/badge/Lean_4_%2B_TLA%2B-Verified-16a34a" alt="Lean 4 + TLA+ Verified" />
</p>

<p align="center">Prism is a local-first, autonomous liquidity agent for Solana Meteora DLMM pools. It paper-trades by default, proves its decision invariants with Lean 4 and TLA+, and executes live only when you opt in.</p>

Concentrated liquidity earns fees only while the active bin stays inside the position range. Prism observes Meteora DLMM pools, scores volume authenticity and fee/IL quality, and runs a deterministic decision loop that rebalances or exits before range drift bleeds the position. Every on-chain action passes through ordered risk gates before a transaction is built. Live execution supports Meteora DLMM; an opt-in Meteora DLMM Pro paper book and a default-off Meteora DLMM Pro SDK live seam exist, though the live seam is not wired into the scan loop. Raydium and Orca lanes are read-only or paper-only.

No registration, Cloudflare deployment, or wallet key is required to configure Prism and run it in paper mode. The engine defaults to a keyless public Solana RPC; a Helius key or a custom `SOLANA_RPC_URL` raises limits for live use.

## Quick start

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent
bun install
bun link                                                   # expose the prism wrapper on PATH
SOLANA_RPC_URL=... prism setup --non-interactive           # or keyless: prism setup --non-interactive
prism dev                                                  # paper trading (default)
```

Inspect the local ledger from another terminal:

```bash
prism status --json
prism doctor
prism report --charts
prism portfolio history --charts
prism audit-pnl --json          # exits 1 on ledger drift
```

Secrets must be supplied via environment variables (`SOLANA_RPC_URL`, `HELIUS_API_KEY`, `JUPITER_API_KEY`, `WALLET_PRIVATE_KEY`); secret argv flags are not accepted so keys never appear in shell history or process arguments. Prebuilt release bundles are available through the installer in [docs/install.md](docs/install.md).

## Self-setup for AI agents

Prism ships its own operating contract. Any MCP-capable harness — Claude Code, OpenCode, Codex, Gemini CLI, OpenClaw, Hermes, or a custom MCP client — can start from these two files without ingesting the whole repository:

- [skills/prism/SKILL.md](skills/prism/SKILL.md) — canonical operating instructions, commands, safety order, and MCP tool catalog.
- [llms.txt](llms.txt) — machine-readable index of install, run, agent, and documentation surfaces.

```bash
SOLANA_RPC_URL=... prism setup --non-interactive
prism doctor --json
prism mcp                                 # stdio: read tools + propose, no approve tool
```

`prism mcp` works with the daemon stopped and needs no wallet key; configure the harness MCP environment without `WALLET_PRIVATE_KEY`. Writes go through the SQLite proposal queue: `prism propose --file proposal.json` (or stdin), then a human runs `prism approve <proposalId>` or `prism reject <proposalId>`. A stored approval grants nothing by itself — the daemon re-validates every proposal and runs the unchanged risk gates. Deterministic EXITs never need approval.

## Connect your own bot (Telegram, Discord, custom dashboards)

Prism never connects back to a chat service, and you do not need a Worker, cloud account, or wallet key to observe it. A companion bot is a separate process you own; it reads Prism locally and sends messages. See [docs/companion-bots.md](docs/companion-bots.md) for copy-paste recipes, a build prompt for AI agents, and security rules.

- **Read-only today:** `prism status --json`, `prism scan-diag --json`, `prism audit-pnl --json`, `prism report --json`, `prism portfolio --json`, and `prism mcp` read tools.
- **Opt-in loopback HTTP API:** set `AGENT_HTTP_PORT=18790` (default `0` = disabled) and restart the daemon; `GET http://127.0.0.1:18790/health` is then a heartbeat/DB-readability probe, with `/status`, `/positions`, `/decisions`, `/proposals`, `/diagnostics`, `/settlements`, `/config`, and `/agent-policy` alongside it. It binds `127.0.0.1` only and rejects writes with `405`.
- **Human-gated writes only:** `prism propose`, then a person runs `prism approve`. Never give a bot `WALLET_PRIVATE_KEY`, `.env`, or approval authority.

Planned for first-class bot support (Issue [#1027](https://github.com/irfndi/prism-liquidity-agent/issues/1027), **not shipped yet**): `/v1/positions`, `/v1/scan/latest`, a local SSE feed at `/v1/events/stream`, HMAC-signed outbound webhooks, built-in BYO Telegram/Discord adapters, and **prism bot init** scaffolding. Until that lands, build on the shipped read-only surfaces above.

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
- **Formal backing:** Lean 4 proofs with zero `sorry` or `axiom`, plus pure Everystate TLA+ models where every specification carries must-pass fixed models and must-fail negative controls. Both gates run in CI on every change.
- **Paper-first parity:** the same decision and risk kernel runs in paper, live, and replay paths; the bundled profiles are the conservative paper baseline `profiles/default.toml` and three starting-point presets (`conservative`, `balanced`, `research`), installable with `prism setup --preset <name>` or `prism config profile <name>`; tuned lanes stay enabled only by user-owned profiles kept outside the repo.

### 3. Execution, signing, and observability

- **Fail-closed signing boundary:** `PolicyGuardedSigner` checks a transaction against an explicit program allowlist, rejects authority changes against the signer wallet or its token accounts, and caps signer-funded native-SOL outflow. Unknown programs fail closed. The opt-in Meteora DLMM Pro live seam wraps every built transaction in it; `DLMM_PRO_LIVE_ENABLED` stays `false` by default and nothing in the scan loop consumes that seam yet.
- **Local-first state:** SQLite ledger plus `sqlite-vec` memory, with bounded retention, mode `0600` files, and offline maintenance through `prism db compact`.
- **Settlement and accounting:** realized PnL comes from the actual withdrawal, with entry overhead measured on the same basis, both legs priced or NULL, direct-leg settlement composition, a quoted-vs-spot sale-impact guard, and sale-derived actualization. `prism audit-pnl` and `prism audit-ledger` exit 1 on ledger drift. `prism export --tax` writes an audit-grade CSV/JSON ledger with FIFO/LIFO/HIFO cost basis and an optional SHA-256 manifest.
- **Surfaces:** `prism dev`, `prism report`, `prism portfolio history --charts`, `prism status --json --offline`, the `prism mcp` stdio server, an optional loopback read-only HTTP API on `AGENT_HTTP_PORT`, and an opt-in E2EE relay pairing (`prism relay pair`, `prism relay status`, `prism relay unpair`).
- **Native lanes:** Blood (`native/blood/`) is the long-term native lane for integer kernels and renderer frames, with TS↔Blood parity fixtures. `native/rust/prismd` is a frozen paper-first shadow host maintained only for bugfixes and parity while the TypeScript engine remains authoritative.

## Core capabilities

| Capability | What it does | Key surfaces |
| --- | --- | --- |
| **Market scan and entry lanes** | `MARKET_SCAN_ENABLED=true` scans the Meteora universe, ranks pools by stable fee APR across fee/TVL windows, and turns `WATCHLIST_POOLS` into an optional overlay. Runner admission and rotation require persistence and use measured fees only. Opt-in lanes (runner, launch, hot-window, fallen-angel, bid-ask, support-range) are enabled only by user-owned local profiles kept outside the repo. | `prism config profile <path.toml>`, `prism dev` |
| **Safety and Token-2022 screening** | Blacklist gates are never exempted. Freeze-authority legs pass only through `STABLECOIN_MINTS`, a verified overlay, or `FREEZE_SMART_SCREENING`; Jupiter and GoPlus hard-risk signals are checked before exemptions. A raw-TLV Token-2022 gate rejects PermanentDelegate, NonTransferable, DefaultAccountState(Frozen), TransferHook, unknown extensions, and active Pausable or TransferFee configs (benign MetadataPointer and TokenMetadata extensions are allowed; transfer fees only with `ALLOW_TRANSFER_FEE_TOKENS=true`), failing closed on mint RPC or decode errors. | `prism doctor`, `prism dev` |
| **Settlement actualization and accounting truth** | Realized PnL is computed from the actual withdrawal plus prior claimed fees and rewards minus cost basis, with entry overhead measured on the same basis and close costs debited. Settlement sales use a quoted-vs-spot shortfall guard (`SETTLEMENT_MAX_IMPACT_PCT`, default 5%) with dyadic chunking, and finalization revises a booked figure by more than $0.05 to the sale-derived actual. Unpriced closes record NULL, never zero; USD and SOL PnL are tracked separately. | `prism audit-pnl`, `prism audit-ledger`, `prism report` |
| **Formal verification and native kernels** | Lean 4 proves the decision, accounting, risk, sizing, settlement, and venue laws; pure Everystate TLA+ models every spec with fixed and buggy controls; Blood provides optional native parity for selected integer kernels and TUI/renderer frames. | `bun run verify:lean`, `bun run verify:tla`, `bun run verify:blood`, `prism tui` |
| **Fail-closed guards** | EXIT is approved first by the ordered risk gates; live entries add wallet-SOL reserve, minimum-ticket, and safety-pause checks, while hot-window/runner entries also quote worst-case exit impact before entering. `PolicyGuardedSigner` enforces a program allowlist, rejects authority changes, and caps native-SOL outflow on wrapped signers, including the opt-in DLMM Pro seam. | `prism dev` |
| **Audit-grade tax export** | CSV or JSON ledger with FIFO/LIFO/HIFO cost basis, Koinly/CoinTracker presets, UTC year or date windows, atomic mode-0600 output, and an optional SHA-256 manifest. | `prism export --tax --out <path> --manifest` |
| **GitHub-default issue reporting** | Sanitized issue and feedback reports go to GitHub via authenticated `gh`, then `GITHUB_TOKEN`/`GH_TOKEN`, or a pre-filled issue URL. Secrets, wallet addresses, exact balances, RPC tokens, and local paths are redacted; `--dry-run` previews without submitting. | `prism issue`, `prism feedback` |
| **Opt-in E2EE relay** | Pair an operator over an encrypted relay for signed `approve`, `reject`, `close`, `pause-enter`, and `resume` actions; relayed requests carry a short expiry and a nonce replay guard, and local trading works identically when unpaired. | `prism relay pair`, `prism relay status`, `prism relay unpair` |
| **Paper-first canary dogfooding** | Run the latest main-branch CI build in paper mode before a stable release ships, then compare ledger and behavior. | `prism update --canary` |
| **Companion and agent surfaces** | Read-only JSON, MCP, and an opt-in loopback HTTP API let external agents, bots, and dashboards observe Prism without wallet keys; mutations land as inert proposal-queue rows, human-approved in supervised mode. | `prism status --json`, `prism mcp`, `AGENT_HTTP_PORT` |

## Formal verification and quality gates

| Gate | Command or workflow | Coverage |
| --- | --- | --- |
| Lean 4 proofs | `bun run verify:lean` | Zero `sorry` or `axiom`; the compiled `prism-kernels` binary drives TypeScript differential parity vectors. |
| TLA+ models | `bun run verify:tla` | Pure Everystate with zero Java, no JDK, and no mutable jar download; every specification has must-pass fixed models and must-fail negative controls that fail exactly their named invariant. |
| Blood native lane | `bun run verify:blood` | Optional TS↔Blood parity for integer kernels and renderer frames; skips with a warning when no Blood toolchain is present (pre-alpha, non-blocking CI lane). |
| Mutation smoke | `bun run test:mutation` | Curated mutants across accounting, risk, cooldown, sizing, settlement, TA, and proposal safety; every mutant must be killed (weekly and on-demand CI). |
| Import boundaries | `bun run check:boundaries` | Layering rules and Tarjan SCC cycle detection across `engine/`, `cli/`, and `ops/`: 0 cycles and 0 allowlisted SCCs. |
| File-size ratchet | `bun run check:file-size` | Production modules capped at 2,000 lines with a shrink-only allowlist; currently 0 allowlisted files above the cap. |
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
| [docs/companion-bots.md](docs/companion-bots.md) | Read-only Telegram/Discord/dashboard patterns, security rules, AI-agent build prompt, and the Issue #1027 roadmap. |
| [docs/versioning.md](docs/versioning.md) | Changesets policy, version PR flow, tags, releases, and canary builds. |
| [docs/blood-migration.md](docs/blood-migration.md) | Blood native-lane staging order, parity gate, and stop conditions. |
| [AGENTS.md](AGENTS.md) | Repository conventions, decision loop, architecture, testing, and config truth for contributors and agent harnesses. |

Additional references: [llms.txt](llms.txt) for the machine-readable index, [skills/prism/SKILL.md](skills/prism/SKILL.md) for the agent operating contract, [docs/companion-bots.md](docs/companion-bots.md) for companion integrations, [docs/dlmm-pro-paper-lane.md](docs/dlmm-pro-paper-lane.md) for the opt-in Meteora DLMM Pro paper book, [docs/dlmm-pro-live.md](docs/dlmm-pro-live.md) for the default-off SDK seam, [native/rust/README.md](native/rust/README.md) for the frozen shadow host, and [docs/migration-2gb-host.md](docs/migration-2gb-host.md) for the 2 GB host runbook.

## Security and risk disclaimer

Prism is source-available software provided under the Business Source License 1.1 (`BUSL-1.1`), without warranty. An individual or single legal entity may run Prism in production for free on its own self-hosted infrastructure to manage its own capital and wallets; offering Prism (or a modified version) as a hosted/managed SaaS, paid Copy-LP or signal-brokerage platform, or third-party B2B liquidity-management / POL service for external clients requires a separate commercial license from irfndi at [join.mantap@gmail.com](mailto:join.mantap@gmail.com). Non-production use is also permitted under the BSL baseline — including testing, research, development, and simulated paper trading. Versions previously released under the MIT License remain MIT; each version first distributed under `BUSL-1.1` converts to Apache License 2.0 on the fourth anniversary of its first distribution under this License (and no later than December 22, 2030). Live trading on Solana is experimental and can lose funds through smart-contract bugs, oracle and pricing errors, slippage, MEV, RPC outages, token freeze or transfer-fee behavior, and network congestion. Paper trading is the default; live execution requires an explicit wallet key and `PAPER_TRADING=false`. Run `prism doctor`, start in paper mode, review the risk gates and position caps, and test with small size before committing real capital. Never give a companion bot `WALLET_PRIVATE_KEY` or `.env` access: keep bots read-only and loopback-only as described in [docs/companion-bots.md](docs/companion-bots.md). This is not financial advice.

Never commit `.env`, wallet private keys, API keys, or credential-bearing RPC URLs. Secrets belong only in `.env` with mode `0600` or in the process environment for services; `config.toml` and the database sidecar are for non-secret settings. Release bundles verify SHA-256 checksums, and the Secret Scan workflow runs gitleaks on every pull request and push to `main`.

## License

Prism is **source-available** under the [Business Source License 1.1](LICENSE) (`BUSL-1.1`). See [LICENSE](LICENSE) for the full terms and parameters.

- **Free (self-hosted production use):** an individual or single legal entity may run Prism in production on its own self-hosted infrastructure to manage its own capital/wallets (no hidden platform fee skims).
- **Free (non-production use under BSL):** personal use, internal evaluation by a business, testing, research, development, and simulated paper trading — no additional restrictions.
- **Commercial license required (restricted uses until the Change Date):** offering Prism (or a modified version) as a hosted/managed SaaS, paid Copy-LP / signal-brokerage platform, or third-party B2B liquidity-management / POL service for external clients. Contact [join.mantap@gmail.com](mailto:join.mantap@gmail.com).
- **Change date:** each version first distributed under `BUSL-1.1` converts to Apache License 2.0 four years after its first distribution under this License (no later than December 22, 2030); versions previously released under MIT remain MIT.
