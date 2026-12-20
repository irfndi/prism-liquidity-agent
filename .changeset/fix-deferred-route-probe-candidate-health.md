---
"prism-liquidity-agent": patch
---

Preserve autonomous candidate health when a route probe is deferred past the per-cycle probe cap instead of treating it as `route_unavailable`, extend positive route-probe cache TTL across a full rotation, and only negatively cache HTTP 400 quote errors whose message/code is a known unroutable verdict.
