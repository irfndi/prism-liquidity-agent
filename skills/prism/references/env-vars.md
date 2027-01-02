# Prism Environment Variables

Canonical defaults and validation live in `engine/config-service.ts`; the
full human reference is `docs/environment.md` (and `.env.example` is a partial
reference). Common variables are summarized below — verify exact defaults
against config-service.

## Core (RPC, wallet, config dirs)

| Variable | Default | Description |
|----------|---------|-------------|
| `HELIUS_API_KEY` | — | Helius RPC/API key (optional — any Solana RPC works; keyless public default exists). |
| `SOLANA_RPC_URL` | Helius URL if key present, else keyless public | Solana RPC endpoint (comma-separated for multiple providers). |
| `SOLANA_RPC_FALLBACK_URL` | keyless public pool | Fallback RPC endpoint(s), comma-separated; deduped + health-routed per leg. |
| `WALLET_PRIVATE_KEY` | keystore (`prism wallet generate`) | Live signing key. Blank/absent falls back to the local keystore; paper needs none. |
| `PRISM_CONFIG_DIR` / `PRISM_DATA_DIR` | `~/.config/prism` / `~/.local/share/prism` | Profile isolation for multi-wallet runs (one process per profile). |

## Strategy

| Variable | Default | Description |
|----------|---------|-------------|
| `PAPER_TRADING` | `true` | Simulated positions (`true`) or live on-chain (`false`). |
| `SCAN_INTERVAL_MS` | `600000` | Scan frequency in milliseconds (10 min). |
| `MIN_POOL_TVL_USD` | `50000` | Skip pools below this TVL. |
| `MIN_FEE_IL_RATIO` | `1.2` | Minimum fee/IL ratio to hold. |
| `TVL_DROP_EXIT_PCT` | `0.30` | TVL drop fraction that triggers EXIT. |
| `VOLUME_AUTH_THRESHOLD` | `0.70` | Minimum volume authenticity score. |
| `CONFIDENCE_THRESHOLD` | `0.65` | Minimum confidence to act. |
| `PAPER_PORTFOLIO_USD` | `10000` | Paper trading starting balance. |
| `MIN_BIN_UTILIZATION` | `0.30` | Minimum bin utilization. |
| `MAX_REBALANCE_RANGE_BINS` | `200` | Max rebalance range width. |
| `WATCHLIST_POOLS` | — | Comma-separated pool addresses. |
| `MAX_LOSS_PCT` | `0.15` | Loss envelope (`risk.max_loss_pct`); derives the four stop thresholds unless explicitly overridden. |
| `STOP_LOSS_PCT` | `0.15` | Stop-loss drawdown (derived from `MAX_LOSS_PCT` when unset). |
| `TRAILING_STOP_PCT` | `0.10` | Trailing stop drawdown. |
| `OOR_GRACE_PERIOD_MS` | `1800000` | Wall-clock grace before acting on an OOR position. |
| `FEE_CLAIM_INTERVAL_MS` | `86400000` | Min interval between fee claims. |

## External harness proposals (CLI/MCP DB queue)

The harness drives Prism one-way via `prism propose` / `prism mcp`; Prism
never connects back. See [agent-harness.md](agent-harness.md).

| Variable | Default | Description |
|----------|---------|-------------|
| `AGENT_HTTP_PORT` | `0` | Read-only HTTP status API port; JSON routes GET/HEAD-only, and `/v1/summary`, `/v1/positions`, `/v1/scan/latest` plus the GET-only `/v1/events/stream` SSE stream (`0` disables). |
| `AGENT_PROPOSAL_MODE` | `autonomous` | `autonomous` (stored, never applied) or `supervised` (ENTER/REBALANCE need `prism approve`; EXIT free). |
| `AGENT_PROPOSAL_MAX_QUEUE_SIZE` | `50` | Max queued proposals retained in the DB. |
| `AGENT_PROPOSAL_STALE_MS` | `1800000` | Proposal validity window (30 min). |
| `AGENT_PROPOSAL_MAX_POSITION_SIZE_PCT` | `0.4` | Max proposal size as portfolio fraction. |
| `AGENT_PROPOSAL_MIN_CONFIDENCE` | `0.65` | Minimum proposal confidence. |
| `AGENT_INSTANCE_ID` | `primary` | Autonomous-mode instance id (not blank). |
| `SYSTEMONE_ENABLED` | `false` | System One (Clef-2) shadow consult; never drives ENTER/EXIT. |
| `SYSTEMONE_TIMEOUT_MS` | `10000` | Per-attempt System One timeout (ms). |
| `SYSTEMONE_CACHE_TTL_MS` | `2700000` | Verdict cache TTL / model cadence (45 min). |
| `SYSTEMONE_STRESS_HALVE_ENABLED` | `false` | Paper-only stress halve soft gate (in-slot normal-lane ENTER only; never runner/launch/hot-window). |
| `SYSTEMONE_STRESS_HALVE_THRESHOLD` | `0.35` | Stress threshold for the halve. |
| `CLOUDFLARE_ACCOUNT_ID` | — | Cloudflare account id for Workers AI REST. |
| `CLOUDFLARE_API_TOKEN` | — | Cloudflare API token. Empty = System One skipped. |

## Optional features

| Variable | Default | Description |
|----------|---------|-------------|
| `ENABLE_POOL_DISCOVERY` | `false` | Auto-discover pools when watchlist empty. |
| `ENABLE_SNAPSHOT_CAPTURE` | `false` | Dump pool snapshots to DB (paper only). |
| `AUTO_COMPOUND_FEES` | `false` | Reinvest accrued fees. |
| `AUTO_UPDATE` | `true` | Check for updates automatically. |
| `GITHUB_TOKEN` / `GH_TOKEN` | — | GitHub issue filing for `prism issue`/`prism feedback` when `gh` is unavailable. |

See `docs/environment.md` for the full reference and `engine/config-service.ts` for canonical defaults/validation; profiles under `profiles/` show complete lane selections.
