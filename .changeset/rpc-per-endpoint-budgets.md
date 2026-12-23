---
"prism-liquidity-agent": minor
---

feat(rpc): give every RPC endpoint its own budget, pace and health duty cycle

One profile-level spacing was charged to EVERY configured endpoint, so a
three-endpoint pool ran at three times the profile's rate and each provider was
overshot by the number of legs. Dispatch also preferred the first configured leg
while it was healthy, so under a per-provider limit one host absorbed the profile
and the others sat idle. Measured on this box (three keyless providers, each with
its own 20 request/min limit, 240 s windows) in docs/rpc-endpoint-budgets.md.

- Each endpoint now carries its own budget: its share of the profile allowance
  (equal split, or a provider's own published limit via RPC_ENDPOINT_BUDGETS),
  its own spacing, its own 24h window and a health duty cycle. The transport
  pacer reads the endpoint's spacing per reservation, so a 429 halves that
  endpoint's duty and widens only its spacing: the profile sheds a throttled leg
  instead of re-hammering it, and a clean dispatch walks the duty back up.
- Selection picks the healthiest endpoint that has budget (earliest feasible
  slot, then higher duty, then the rotation cursor) instead of the first leg.
- A spent allowance fails the dispatch closed: no unpaced traffic, no silent
  overshoot. With every leg spent the pool returns the existing
  CircuitBreakerOpenError, so callers keep their fail-open handling.
- The sum of per-endpoint allowances can never exceed RPC_REQUESTS_PER_DAY —
  scaling is applied and warned when a per-endpoint list outspends the profile.
- A degraded-RPC window is now visible to the audit and the operator: the cycle
  heartbeat carries rpc429s, rpcFailovers and rpcBudgetExhausted, a degraded
  cycle logs an RPC degraded window warning with its cycleId, and `prism status`
  (plus the JSON/MCP/HTTP read model) reports the same counters and an
  `rpcDegraded` flag, so a decision recorded under that cycleId is
  distinguishable from one taken with every leg available.
- The per-endpoint policy is re-derived from the live config on every
  reservation, so a SIGHUP reload applies the new allowance and spacing from the
  next dispatch while preserving each leg's spent total, window and health.
