---
"prism-liquidity-agent": minor
---

Add local-first direct alert sinks (Telegram Bot API, Discord/Slack incoming webhooks, generic HTTPS JSON webhook / `ntfy.sh`) beside the opt-in Prism Cloud relay.

- `engine/alert-sinks.ts` fans out alerts with `Promise.allSettled`, a 5s per-request timeout, fail-open error isolation, HTTPS-only webhook validation (loopback HTTP allowed), `ALERT_MIN_SEVERITY` filtering, and secret-redacted error logs; no configured sinks means zero network calls.
- New env-only config keys: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`, `ALERT_DISCORD_WEBHOOK_URL`, `ALERT_SLACK_WEBHOOK_URL`, `ALERT_WEBHOOK_URL`, `ALERT_WEBHOOK_TOKEN`, and `ALERT_MIN_SEVERITY`. Webhook URLs/tokens are marked secret (redacted in logs, `prism config show`, and replay fixtures).
- `prism doctor` gains an `alert-sinks` readiness check and `prism alert test` (with `--dry-run`, `--json`, `--severity`) validates or sends one test ping through the configured local sinks.
- Docs and `.env.example` document payload formats, `ntfy.sh` header mode, and readiness checks; tests live in `bench/alert-sinks.test.ts`.
