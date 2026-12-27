---
"prism-liquidity-agent": minor
---

Add machine-readable discovery and full diagnostics to the read-only loopback companion API: `GET /v1/openapi.json` (self-contained OpenAPI 3.1.0), `GET /v1/capabilities`, `GET /v1/decisions` (`?limit<=200&pool=&action=` with bracket gate tags), `GET /v1/proposals` (`?status=pending|approved|all` with `sourceAgent` attribution), `GET /v1/settlements`, `GET /v1/config` (non-secret redacted snapshot), and `GET /v1/bug-bundle` (one-call deterministic redacted diagnostic packet covering config, gate-rejection histogram, recent decisions, settlement status counts and ledger summary). Every new route keeps the loopback-only GET/HEAD read surface, retains the 405 write rejection, and scrubs URLs/credentials so keys, wallet private keys and RPC URLs never leave the process.
