<p align="center"><img src="assets/prism-hero.jpg" alt="Prism autonomous Solana DLMM liquidity agent" width="100%" /></p>

<h1 align="center">Prism</h1>

<p align="center">
  <a href="https://github.com/irfndi/prism-liquidity-agent/actions/workflows/ci.yml"><img src="https://github.com/irfndi/prism-liquidity-agent/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI status" /></a>
  <img src="https://img.shields.io/badge/license-BUSL_1.1-orange" alt="Business Source License 1.1" />
  <img src="https://img.shields.io/badge/Bun-1.5-black" alt="Bun 1.5" />
  <img src="https://img.shields.io/badge/Solana-Meteora_DLMM-9945FF" alt="Solana / Meteora DLMM" />
  <img src="https://img.shields.io/badge/formally-verified-16a34a" alt="Formally verified risk and exit invariants" />
</p>

<p align="center">Prism is a local-first, autonomous liquidity agent for Solana Meteora DLMM pools. It paper-trades by default, guards every action with fail-closed risk checks, and executes live only when you opt in.</p>

Concentrated liquidity earns fees only while the active bin stays inside the position range. Prism scans Meteora DLMM pools, scores volume authenticity and fee/IL quality, and runs a deterministic `EXIT -> REBALANCE -> HOLD -> ENTER` loop that rebalances or exits before range drift bleeds the position. It runs on your machine with a local SQLite ledger and needs no registration, cloud deployment, or wallet key to start in paper mode.

Live execution supports Meteora DLMM. An opt-in Meteora DLMM Pro paper book simulates the newer venue with an isolated ledger, while a default-off DLMM Pro SDK live seam exists but is not wired into the scan loop. Raydium and Orca lanes are read-only market data or paper-only.

## Quick start

Paper trading is the default. Prism runs on a keyless public Solana RPC out of the box; a Helius key or a custom `SOLANA_RPC_URL` raises rate limits for heavier or live use. Supply it through `.env`, an already-exported variable, or the interactive `prism setup` prompt — never type a keyed URL inline in a command, where your shell history keeps it:

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent
bun install
bun link                                            # expose the prism wrapper on PATH

prism setup --non-interactive                       # keyless public RPC (default)
# For a Helius key or keyed RPC: run `prism setup` interactively, or export it
# without echoing (`read -rsp 'SOLANA_RPC_URL: ' SOLANA_RPC_URL; export SOLANA_RPC_URL`)
# and rerun the non-interactive setup.

prism dev                                           # paper trading (default)
```

Inspect the local ledger from another terminal:

```bash
prism doctor
prism status --json
prism report --charts
prism portfolio history --charts
prism audit-pnl --json          # exits 1 on ledger drift
```

Secrets are accepted only through environment variables (`SOLANA_RPC_URL`, `HELIUS_API_KEY`, `JUPITER_API_KEY`, `WALLET_PRIVATE_KEY`); Prism has no secret argv flags (`prism setup` rejects credential-bearing RPC URLs passed via `--rpc-url`), so secrets never appear in process arguments. An inline `KEY=value` command still lands in interactive shell history, so use `.env`, an already-exported variable, or a masked prompt (`read -rsp`). Maintenance commands `prism backup`, `prism restore`, and `prism db compact` cover host moves and offline database upkeep; local state, logs, and backups are mode `0600` with bounded retention. Prebuilt release bundles are in [docs/install.md](docs/install.md).

## What you get

- **Paper-first with canary dogfooding.** `prism dev` runs the full decision loop against live market data with a simulated ledger; live trading requires `PAPER_TRADING=false` plus an explicit wallet key. `prism update --canary` installs the canary release binary (the latest main-branch CI build) — it never switches a live profile into paper mode. To test a canary build without touching live funds, dogfood it in an isolated paper profile with its own `PRISM_CONFIG_DIR` / `PRISM_DATA_DIR`: `PRISM_CONFIG_DIR=~/.config/prism-canary PRISM_DATA_DIR=~/.local/share/prism-canary PAPER_TRADING=true prism dev`.
- **Meteora DLMM live lane.** Market scan ranks the Meteora universe by measured fee APR, and `WATCHLIST_POOLS` stays an optional manual overlay. Entry, rebalance, fee and reward claims, and exit run through the same deterministic decision logic in paper, live, and replay.
- **Opt-in Meteora DLMM Pro paper book.** A separate virtual ledger paper-trades DLMM Pro pools when `DLMM_PRO_PAPER_ENABLED=true` in paper mode; the DLMM Pro SDK live seam stays default-off and unwired from the scan loop. Raydium CLMM and Orca Whirlpool remain read-only or paper-only.
- **Audit-grade accounting and tax export.** Realized PnL comes from the actual withdrawal, measured on both legs and tracked in USD and SOL; unpriced values stay NULL, never zero. `prism audit-pnl` and `prism audit-ledger` exit 1 on drift. `prism export --tax` writes a CSV or JSON ledger with FIFO/LIFO/HIFO cost basis, Koinly/CoinTracker presets, an optional date window, and an optional SHA-256 manifest.
- **Opt-in E2EE relay.** `prism relay pair` gives an operator a signed remote channel for `approve`, `reject`, `close`, `pause-enter`, and `resume`, with a short expiry and replay protection. Local trading works identically when unpaired.
- **GitHub-default issue reporting.** `prism issue` and `prism feedback` file a sanitized GitHub issue through `gh`/`GITHUB_TOKEN` or a pre-filled issue URL. Keys, wallet addresses, exact balances, RPC tokens, and local paths are redacted, and `--dry-run` previews without submitting.
- **Agent and companion surfaces.** `prism mcp`, the SQLite proposal queue, `prism status --json`, and an opt-in loopback HTTP API let AI agents, bots, and dashboards observe Prism without wallet keys. Trading writes stay human-approved. The MCP server's only external write is `prism_epoch_regression_file` (a GitHub issue or evidence comment via your `gh` auth or `GITHUB_TOKEN`); `prism_feedback` only returns a sanitized draft.

## Safety by design

- **Fail-closed guardrails.** Every action passes ordered risk gates where EXIT is approved first. Live entries add wallet-SOL reserve and minimum-ticket checks that skip an entry instead of forcing a trade, hot-window and runner entries quote worst-case exit impact first, and repeated failures trip a safety pause. Unsafe tokens are rejected: blacklist gates are never exempted, freeze authority needs the stablecoin allowlist, a verified overlay, or explicit smart screening, and dangerous Token-2022 extensions fail closed. Opt-in live-venue signers are wrapped in `PolicyGuardedSigner`, which enforces an explicit program allowlist, rejects authority changes against the signer wallet or its token accounts, and caps signer-funded native-SOL outflow; unknown programs fail closed.
- **Mathematically verified invariants.** The decision precedence, exit rules, sizing, settlement, and accounting identities are machine-checked on every change, with deliberate breakage controls that must fail. This is engineering assurance for the rules themselves, not a promise of profit.

## AI agent self-setup

Prism ships an operating contract for MCP-capable harnesses — Claude Code, OpenCode, Codex, Gemini CLI, OpenClaw, Hermes, or a custom MCP client:

- [skills/prism/SKILL.md](skills/prism/SKILL.md) — commands, safety order, and the MCP tool catalog.
- [llms.txt](llms.txt) — machine-readable index of install, run, agent, and documentation surfaces.

```bash
prism setup --non-interactive
prism doctor --json
prism mcp                                 # stdio: read + propose + diagnostic reports, no approve tool
```

`prism mcp` works with the daemon stopped and needs no wallet key. Trading writes land as inert rows in the SQLite proposal queue: `prism propose --file proposal.json` (or stdin), then a human runs `prism approve <proposalId>` or `prism reject <proposalId>`. Applying an approved proposal requires `AGENT_PROPOSAL_MODE=supervised`; the default `autonomous` mode records proposals but never executes them. The daemon re-validates every proposal and runs the unchanged risk gates, so a stored approval grants nothing by itself. Deterministic EXITs never need approval. Two MCP tools sit outside the queue: `prism_feedback` only returns a sanitized draft/pre-filled URL, while `prism_epoch_regression_file` files a GitHub issue or evidence comment through your `gh` login or `GITHUB_TOKEN` — an external GitHub write with its own auth boundary, never a trading action and never gated by `prism approve`.

Removing `WALLET_PRIVATE_KEY` from a consumer's environment is **not wallet-key isolation**: the `prism` CLI and `prism mcp` load the active `.env` from the Prism config dir and can fall back to the local keystore, so a consumer running as the same OS user can still reach wallet material. For strict isolation, run the consumer under a separate OS account that cannot read Prism's `.env`, keystore, credentials, or database, and give it only the loopback read-only HTTP API (`AGENT_HTTP_PORT`).

## Connect your own bot (Telegram, Discord, custom dashboards)

Prism never connects back to a chat service for commands or control. When you configure a local alert sink it does post one-way alerts directly to Telegram, Discord, Slack, or a generic webhook — a connection you opt into. You do not need a Worker, cloud account, or wallet key to observe Prism. A companion bot is a separate process you own; it reads Prism locally and sends messages. Copy-paste recipes, security rules, and an AI build prompt are in [docs/companion-bots.md](docs/companion-bots.md).

- **Read-only today:** `prism status --json`, `prism scan-diag --json`, `prism audit-pnl --json`, `prism report --json`, `prism portfolio --json`, and the `prism mcp` read tools.
- **Opt-in loopback HTTP API:** set `AGENT_HTTP_PORT=18790` (default `0` = disabled) and restart the daemon; `GET http://127.0.0.1:18790/health` is then a heartbeat and DB-readability probe, with `/status`, `/positions`, `/decisions`, `/proposals`, `/diagnostics`, `/settlements`, `/config`, and `/agent-policy` alongside it. It binds `127.0.0.1` only and rejects writes with `405`.
- **Push alerts:** `prism alert test --severity warning` (or the level matching `ALERT_MIN_SEVERITY`) sends one test alert to a configured Telegram, Discord, Slack, or generic webhook sink; the default `info` test is filtered out when `ALERT_MIN_SEVERITY` is higher, and `--dry-run` validates configuration only. Alerts are one-way and fail open with a bounded five-second per-sink timeout — a slow sink can delay the alerting caller by at most that bound, never fail the scan loop.
- **Human-gated writes only:** `prism propose`, then a person runs `prism approve`. Never give a bot `WALLET_PRIVATE_KEY`, `.env`, or approval authority; for strict key isolation use the loopback read API from a separate OS account (see above).

First-class bot support (SSE events, signed webhooks, built-in Telegram/Discord adapters, and **prism bot init**) is planned in Issue [#1027](https://github.com/irfndi/prism-liquidity-agent/issues/1027) and **not shipped yet**. Until that lands, build on the read-only surfaces above.

## Documentation

| Document | Contents |
| --- | --- |
| [docs/install.md](docs/install.md) | Installer, prerequisites, setup paths, and release bundles. |
| [docs/cli.md](docs/cli.md) | CLI command reference and options. |
| [docs/environment.md](docs/environment.md) | Every environment variable, default, and configuration layer. |
| [docs/agent-harness.md](docs/agent-harness.md) | Proposal queue, MCP tools, HTTP API, and operator workflows. |
| [docs/companion-bots.md](docs/companion-bots.md) | Telegram, Discord, and dashboard recipes, security rules, and the Issue #1027 roadmap. |

The machine-readable index is [llms.txt](llms.txt); the canonical agent operating contract is [skills/prism/SKILL.md](skills/prism/SKILL.md).

## Security and risk disclaimer

Prism is source-available software provided under the Business Source License 1.1 (`BUSL-1.1`), without warranty. An individual or single legal entity may run Prism in production for free on its own self-hosted infrastructure to manage its own capital and wallets; offering Prism (or a modified version) as a hosted/managed SaaS, paid Copy-LP or signal-brokerage platform, or third-party B2B liquidity-management / POL service for external clients requires a separate commercial license from irfndi at [join.mantap@gmail.com](mailto:join.mantap@gmail.com). Non-production use is also permitted under the BSL baseline — including testing, research, development, and simulated paper trading. Versions previously released under the MIT License remain MIT; each version first distributed under `BUSL-1.1` converts to Apache License 2.0 on the fourth anniversary of its first distribution under this License (and no later than December 22, 2030). Live trading on Solana is experimental and can lose funds through smart-contract bugs, oracle and pricing errors, slippage, MEV, RPC outages, token freeze or transfer-fee behavior, and network congestion. Paper trading is the default; live execution requires an explicit wallet key and `PAPER_TRADING=false`. Run `prism doctor`, start in paper mode, review the risk gates and position caps, and test with small size before committing real capital. Never give a companion bot `WALLET_PRIVATE_KEY` or `.env` access: keep bots read-only and loopback-only as described in [docs/companion-bots.md](docs/companion-bots.md). This is not financial advice.

Never commit `.env`, wallet private keys, API keys, or credential-bearing RPC URLs. Secrets belong only in `.env` with mode `0600` or in the process environment for services; `config.toml` and the database sidecar are for non-secret settings. Release bundles verify SHA-256 checksums, and the Secret Scan workflow runs gitleaks on every pull request and push to `main`.

## License

Prism is **source-available** under the [Business Source License 1.1](LICENSE) (`BUSL-1.1`). See [LICENSE](LICENSE) for the full terms and parameters.

- **Free (self-hosted production use):** an individual or single legal entity may run Prism in production on its own self-hosted infrastructure to manage its own capital/wallets (no hidden platform fee skims).
- **Free (non-production use under BSL):** personal use, internal evaluation by a business, testing, research, development, and simulated paper trading — no additional restrictions.
- **Commercial license required (restricted uses until the Change Date):** offering Prism (or a modified version) as a hosted/managed SaaS, paid Copy-LP / signal-brokerage platform, or third-party B2B liquidity-management / POL service for external clients. Contact [join.mantap@gmail.com](mailto:join.mantap@gmail.com).
- **Change date:** each version first distributed under `BUSL-1.1` converts to Apache License 2.0 four years after its first distribution under this License (no later than December 22, 2030); versions previously distributed under MIT remain MIT.

## Contributing & architecture

Prism's developer documentation lives in [CONTRIBUTING.md](CONTRIBUTING.md) (build, test, and contribution workflow) and [AGENTS.md](AGENTS.md) (architecture, decision loop, native lanes, and repository conventions). The full documentation index is under [docs/](docs/); `bun run verify` is the gate a pull request must pass.
