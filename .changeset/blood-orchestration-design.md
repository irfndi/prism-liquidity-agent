---
"prism-liquidity-agent": patch
---

Add `docs/blood-orchestration-design.md`: a read-only feasibility spike for hosting
the orchestration loop (`engine/cycle/`, ~49.8k LOC plus ~16.3k host glue) in a
Blood process over the 0.0.28 DI entrypoint, `tls.Disabled` and the existing DI
sidecar supervisor. It maps the per-tick boundary (scheduler/state machine, 39
kernel dispatch sites across 15+ families, 42 DB read and 74 DB write callsites,
95 adapter/RPC callsites, 6 HTTPS feed services, 21 Effect services), splits what
can live in Blood (scheduler, tick state machine, decision pipelines) from what
stays in the TS supervisor (secrets, signing, RPC/TLS, SQLite writer, process
hosting), defines the additive `orchestrator-v1` NDJSON tick protocol, and sets
the first safe slice (S1: default-off shadow scheduler dispatching one kernel
batch per refresh tick, supervisor-driven clock/wake-ups, atomic seq-keyed tick
commit, drain-first shutdown), the policy reconciliation (S0–S4 stay inside the
dual-lane rule; S5–S6 need an explicit owner policy change), and LOC estimates
and a step order. No behaviour change, no
production switch, no config keys added.
