---
"prism-liquidity-agent": patch
---

Blood kernel binary gains an opt-in read-only MCP stdio subcommand (`mcp DB.sqlite`) built on `pkg/mcp` with direct read-only `bsqlite` ledger queries (`prism_status`, `prism_audit_pnl`, `prism_forensics`, `prism_report`, `prism_paper_drift`), `tls.Disabled`, zero wallet/secret access, conformance tests and an RSS/latency benchmark against the TypeScript `prism mcp`; no production path switches.
