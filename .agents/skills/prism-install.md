# Prism Install Skill

Use this skill when an agent needs to install, configure, or run the Prism liquidity agent for automated Meteora DLMM rebalancing on Solana.

## When to Activate

- User asks to install a Solana liquidity agent, trading bot, or DLMM rebalancer
- User wants to automate Meteora DLMM pool positions
- User wants to earn fees from concentrated-liquidity pools without manual management
- User mentions `prism`, `prism-liquidity-agent`, or `@irfndi/prism-liquidity-agent`

## Three Layers (local CLI plus optional cloud features)

Prism is designed in three layers. The CLI is the operating boundary and runs locally.
A registered API account is optional. Telegram is optional.

| Layer | Purpose | Required? |
|---|---|---|
| CLI (local) | Runs the trading engine, reads `.env`, persists positions to SQLite | **Yes** |
| API (cloud) | Account, telemetry, errors, feedback, whoami, subscription | No |
| Telegram (chat) | Monitor and control the agent from `@prism_agent_bot` | No |

`prism setup` and `prism dev` work without registration. Run `prism register` only
when cloud account features are wanted.

## Install

The one-liner installer handles Bun (installs if missing), detects your OS/architecture, downloads a prebuilt release bundle from GitHub Releases, verifies its SHA-256 checksum, extracts it to `~/.prism`, and writes a `prism` wrapper to `~/.local/bin/`.

```bash
curl -fsSL https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/scripts/install.sh | bash
export PATH="$HOME/.local/bin:$PATH"
```

## Agent Operating Contract

Use the installed `prism` wrapper as the product boundary. It is the supported global install: the release installer writes a checksum-verified platform bundle under `~/.prism` and the wrapper under `~/.local/bin/prism`.

```bash
curl -fsSL https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/scripts/install.sh \
  | PRISM_SKIP_SETUP=1 bash
export PATH="$HOME/.local/bin:$PATH"
prism version
prism doctor
prism setup --non-interactive --rpc-url="$SOLANA_RPC_URL"
prism dev
```

Use `prism update --check-only` and `prism update` for upgrades. Do not edit the Prism checkout, run `bun run dev`, or run `bun install` while operating an installed agent. Those commands are for Prism development only: from a source checkout `bun run dev` routes through the same CLI (`cli/index.ts dev`) and is fine for development there, but the installed-agent path is always the `prism` wrapper — `prism dev`, never `engine/index.ts` directly (direct execution is guarded; `PRISM_ALLOW_DIRECT=true` overrides the guard deliberately, not as a shortcut).

`bun add --global prism` is not supported because Prism is not published as an npm package named `prism`. `bun add --global github:irfndi/prism-liquidity-agent#<release-tag>` is a source fallback, not the production install path.

## Configure

Non-interactive (for agents and CI):

```bash
prism setup --non-interactive --rpc-url="$SOLANA_RPC_URL" --rpc-fallback-url="${SOLANA_RPC_FALLBACK_URL:-}"
```

Configure exactly one pool source — `prism dev` refuses to start with none (first-run gate; `--allow-empty-scan` only starts an intentionally empty scan). If you don't know which pools to watch, use market-scan (recommended, paper-first): `prism setup --non-interactive --pool-source=market-scan`, which sets `MARKET_SCAN_ENABLED=true` so the engine scans the ranked Meteora universe through the full gate chain. For hand-picked pools use `--pool-source=watchlist` with `--watchlist=<POOL,...>` (approved pools; required shape for live mode). Do **not** set `ENABLE_POOL_DISCOVERY=true` as a general discovery switch: it is legacy plumbing, superseded by market-scan (blank-watchlist discovery remains only as the fallen-angel prerequisite and the config-migration conversion source), and AGENTS.md guidance is to keep it `false`.

Interactive (for humans):

```bash
prism setup
```

This writes `.env` with the RPC provider settings, an optional watchlist, and paper-trading defaults. The default mode is **paper trading** — no real funds are at risk.

## Start Trading

```bash
prism dev
```

This spawns the engine. Decisions are logged to `logs/audit-trail.jsonl`. To stop, send SIGINT (Ctrl+C).

## Common Commands

| Command | Purpose |
|---|---|
| `prism whoami` | Show cloud account info (requires `prism register`) |
| `prism register` | Create an optional cloud account and store an API key |
| `prism doctor [--fix]` | Validate registration, providers, and local state |
| `prism setup` | Interactive `.env` wizard |
| `prism dev` | Start the trading engine |
| `prism backtest` | Run a historical simulation (synthetic or replay from snapshots) |
| `prism update` | Check for and apply updates from GitHub Releases |
| `prism wallet {generate,import,show}` | Manage the local Solana keypair (required for live trading) |
| `prism link-telegram` | Link the cloud account to `@prism_agent_bot` |

## Common Mistakes

1. **Running `bun run dev` (or `engine/index.ts` directly) instead of `prism dev` on an installed agent.** `prism dev` goes through the CLI wrapper that resolves the install root, respects config, and enforces the first-run gate (no pool source configured → refuses to start unless `--allow-empty-scan`). From a source checkout `bun run dev` routes through the same CLI and is the development entrypoint; running `engine/index.ts` directly is guarded either way (`PRISM_ALLOW_DIRECT=true` overrides deliberately).
2. **Manually editing `.env`.** Use `prism setup` to update config. Hand-edits work but skip validation.
3. **Registering before local setup.** Registration is optional; run `prism setup` directly.
4. **Setting `PAPER_TRADING=false` without a wallet.** Live mode requires `WALLET_PRIVATE_KEY` in `.env`. Generate a keypair with `prism wallet generate` (saves to `~/.config/prism/wallet.json`) and copy the private key into `WALLET_PRIVATE_KEY=` in `.env`.
5. **Forgetting to export `PATH`.** After the one-liner install, `~/.local/bin` must be on `PATH` for the `prism` wrapper to be found.

## Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| `prism: command not found` | `~/.local/bin` not on PATH | `export PATH="$HOME/.local/bin:$PATH"` |
| `Bun not found` during install | Bun not installed | Installer auto-installs Bun; check `$HOME/.bun/bin` |
| `sqlite-vec` fails on Linux | Bundled SQLite lacks extensions | Engine falls back to system `libsqlite3.so` automatically (see `engine/db.ts`) |
| Memory recall misses similar wording | Hash embeddings are stable but not semantic | Use exact or repeated wording; no semantic embedding backend is shipped |
| Helius 401/403 | Invalid API key | Re-run `prism setup` with a valid key or custom RPC URL |
| `prism dev` exits with "No pool source configured", or the engine makes no decisions | No watchlist, market-scan, and discovery all off (first-run gate refuses an empty scan) | Set a pool source: `MARKET_SCAN_ENABLED=true` (recommended, paper-first) or an explicit approved `WATCHLIST_POOLS`; do not enable legacy `ENABLE_POOL_DISCOVERY` as a general discovery switch |

## Verify Installation

```bash
prism --version       # prints the installed release version
prism dev &           # start engine in background
sleep 30
tail -n 20 logs/audit-trail.jsonl   # should show scan cycle decisions
```

## When Done

Stop the engine with Ctrl+C (or `pkill -f "bun.*prism"`). The agent's install root is `~/.prism` by default. To uninstall:

```bash
rm -rf ~/.prism ~/.local/bin/prism ~/.config/prism/agent-id ~/.config/prism/install-id ~/.config/prism/credentials.json ~/.config/prism/wallet.json
```

## See Also

- `skills/prism/SKILL.md` — canonical harness skill (deterministic engine decides HOLD/REBALANCE/EXIT/ENTER; no strategy skill overrides it)
- `docs/agent-harness.md` — full agent integration guide
- `AGENTS.md` — repo notes for AI agents
