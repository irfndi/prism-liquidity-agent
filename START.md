---
name: prism-start
version: 1.0.0
description: One-line, pasteable onboarding for AI agents running Prism safely — paper first, self-custodial keys, explicit budgets, human-approved live execution.
---

# Prism — agent onboarding

Prism is a local-first, self-custodial autonomous liquidity agent for Solana.
Paste this into your agent:

```text
set up https://raw.githubusercontent.com/irfndi/prism-liquidity-agent/main/START.md
```

## What you can do with Prism

| Mode | What it does | How |
| --- | --- | --- |
| Paper LP simulation | Runs the full decision loop on live pool data with simulated capital. Free, zero capital at risk. | `PAPER_TRADING=true prism dev` |
| Autonomous live LP | Meteora DLMM execution from the user's local self-custodial wallet, after paper and an explicit budget. Opt-in DLMM Pro / Raydium / Orca lanes are paper-only simulations today; no live execution is wired for those venues. | `PAPER_TRADING=false prism dev` |
| Supervised bot / harness control | Reads state, proposes decisions, and requires human approval. Works with Claude Code, Codex, OpenCode, pi, OpenBot, Hermes, GrokBot, Muse, and the Telegram companion bot. | `prism mcp` over stdio · loopback `/v1/summary` + `/v1/events/stream` (SSE) · `prism propose` → `prism approve` |

## Before you start

Confirm what you can reach before planning anything:

| Your access | Do this |
| --- | --- |
| Shell on the user's machine | Local install and CLI are available. Continue to Step 1. |
| MCP or loopback HTTP to an existing Prism host | Use `prism mcp` or the read-only `/v1` API. Continue to Step 1, skip the install. |
| Web browsing only | Tell the user you can only read pages, then stop. Never pretend to run commands. |

## Step 1 — Ask the user first

Do not set up funding, create a wallet, or start live trading before these three answers:

1. **Paper first or live SOL?** Paper is recommended and free.
2. **If live: what is the hard maximum you can lose without a problem?** This is a budget, not a target.
3. **How much for the first small position?** Keep the first ticket small (for example 0.05–0.25 SOL) until results are measured.

Say this plainly: **LPing volatile Solana pools can lose money, up to all deposited capital. Nobody can promise a profit.**

Write the answers down and use them as hard caps. If the user will not name a loss budget, stay in paper mode.

## Step 2 — Local-first, self-custodial setup (once)

Install locally, or use an existing `prism` binary:

```bash
git clone https://github.com/irfndi/prism-liquidity-agent.git
cd prism-liquidity-agent
bun install
```

Configure without pasting secrets into chat:

```bash
# Secrets go in the process environment or the local .env file (0600),
# never into chat, an issue, or a commit.
SOLANA_RPC_URL="<keyed-or-public RPC URL>" prism setup --non-interactive
prism doctor
```

- `HELIUS_API_KEY` is optional: keyless public RPC works with lower rate limits.
- `prism setup` writes the local `.env` and `prism.toml`; `prism doctor` verifies installation, RPC, database, wallet, and config.
- Never ask the user to paste a private key or seed phrase. The user creates or imports a wallet locally (`prism setup --wallet-key-file <path>`) and keeps the key on their machine.

Start in paper mode and inspect real output:

```bash
PAPER_TRADING=true prism dev
prism status --json
prism scan-diag
prism report
```

Run paper long enough to observe entries, exits, rebalances, and at least one full close. Compare `prism report` against the user's expectations before discussing live mode.

## Step 3 — Reserve & funding math (live only)

Live entries need SOL for the position **and** for Solana transaction costs. Plan `position size + ~0.10 SOL per open position` for transaction fees, bin-array/position rent, and closing swaps. The first live entry is stricter: Prism's wallet-reserve gate wants **0.18 SOL** free per entry (gas, rent, ATA creation, and priority fee) plus a **0.05 SOL** wrap buffer on SOL-leg pools, so fund `position size + ~0.25 SOL` before trading (including the 0.02 SOL gas reserve).

| Example position | Plan for | Why |
| --- | --- | --- |
| 0.25 SOL | ~0.50 SOL available | 0.25 size + 0.18 entry reserve + 0.05 wrap + 0.02 gas reserve |
| 0.10 SOL | ~0.30 SOL available | 0.10 size + 0.18 entry reserve + 0.05 wrap |
| Paper | 0 SOL | Simulated capital only |

- Prism skips an entry that does not fit the reserve (`[wallet-reserve]`). It never silently downsizes or spends beyond the agreed budget.
- Never ask for more than the user's stated loss budget. If the budget cannot cover size plus reserve, reduce the size or stay in paper.
- Prefer one position at a time until the full close and settlement path has been observed.

## Step 4 — Safe execution & companion bots

Human-in-the-loop is the default safety boundary for an agent:

1. The agent writes an inert intent: `prism propose` (a JSON proposal that cannot sign or execute).
2. The human reads the queued proposal (`prism proposals`) and previews the pool, size, range, and worst-case loss.
3. The human approves: `prism approve <proposalId>`; the daemon re-validates and may apply it on a later cycle.
4. For autonomous bots, set `AGENT_PROPOSAL_MODE` to `supervised`. Deterministic EXITs still execute without approval; capital protection is never blocked.

Harness surfaces:

- IDE/CLI harnesses (Claude Code, Codex, OpenCode, pi): spawn `prism mcp` over stdio. Read tools are safe with the daemon stopped; writes land in the proposal queue.
- Remote bots (OpenBot, Hermes, GrokBot, Muse, Telegram): set `AGENT_HTTP_PORT` to a loopback port and read `GET /v1/summary` and `GET /v1/events/stream` (SSE) through an SSH or Tailscale tunnel.
- Generate a companion-bot starter with `prism bot init`.
- Never bind `AGENT_HTTP_PORT` on `0.0.0.0`, port-forward it publicly, or expose it without authentication. Keep it on `127.0.0.1`.

## Fees & custody

- **Self-custodial.** The wallet key stays on the user's local machine (`WALLET_PRIVATE_KEY` in the local environment, or a local keypair file). Prism never takes custody of private keys.
- **No protocol fee today.** The local self-hosted core charges no Prism protocol fee; Solana network fees, rent, and DEX/swap fees still apply.
- **Future fees, if any, are opt-in and disclosed.** Any partner, swap, or hosted-service fee must appear in the preview before the user confirms; nothing is deducted silently.
- **Report net, not gross.** Use `prism status --json`, `prism report`, and `prism audit-pnl --json`; state modeled versus measured numbers honestly.

## Hard agent rules (inviolable)

1. **Never ask for secrets in chat.** No private key, seed phrase, `.env` content, or RPC key pasted into a conversation, issue, or commit.
2. **Never spend live funds without a preview and a clear yes** — or stay strictly inside budget caps the user explicitly agreed to.
3. **Never promise or imply a profit.** Report losses plainly and immediately; never soften them.
4. **Never invent a balance, price, PnL, pool address, or transaction signature.** Only report what Prism commands or endpoints return.
5. **Never blindly retry money movement.** If a transaction or close is unconfirmed, inspect state first (`prism status --json`, `prism audit-pnl --json`); retry only after the state is known.
6. **Stop on ambiguity.** If the user's budget, access, or intent is unclear, stay in paper mode and ask.
