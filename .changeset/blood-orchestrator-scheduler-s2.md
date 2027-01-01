---
"prism-liquidity-agent": patch
---

Add Blood orchestration slice S2: the default-off shadow scheduler state
machine over orchestrator-v1. Blood's `orchestrate` subcommand now answers a
`scheduler` state snapshot with a `schedule` plan (start-to-start pacing wake
kind, risk sub-tick slicing and guard, heartbeat staleness/age, overrun and
integer cycles/day), and `risk_subtick` ticks carry the supervisor's interval
anchor. The TypeScript oracle in `engine/blood-orchestrator-scheduler.ts`
drives the parity fixture and the shadow comparison of every cycle snapshot,
wait-loop step and heartbeat check; the TS loop stays authoritative with the
flag unset and no live behaviour changes.
