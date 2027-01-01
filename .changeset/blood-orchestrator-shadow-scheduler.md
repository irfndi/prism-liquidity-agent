---
"prism-liquidity-agent": patch
---

Add the default-off Blood orchestration slice S1: a new Blood `orchestrate`
subcommand speaking the additive orchestrator-v1 NDJSON protocol (ready/config/
tick inputs/decisions/applied/aborted/shutdown), a TypeScript orchestrator
supervisor with allowlisted env, restart backoff/circuit breaker, timeouts and
stderr redaction, and shadow glue in the scheduler loop that feeds the exact
market-gate kernel batch on refresh ticks and compares Blood decisions with the
TS path. Behind `PRISM_BLOOD_ORCHESTRATOR=shadow` only; with the flag unset no
child spawns and live behaviour is unchanged. Includes the read-only
`bloodOrchestrator` capabilities telemetry, a generated parity fixture with
`verify:blood` coverage, and tests.
