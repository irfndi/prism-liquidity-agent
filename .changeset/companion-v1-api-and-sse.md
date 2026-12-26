---
"prism-liquidity-agent": minor
---

Add the first-class read-only companion surface on the opt-in loopback `AGENT_HTTP_PORT`: versioned `GET /v1/summary`, `GET /v1/positions`, and `GET /v1/scan/latest` JSON envelopes (`schemaVersion: 1`) plus a local SSE event stream at `GET /v1/events/stream` for typed `position.opened`/`closed`/`rebalanced`/`oor`, `safety_pause.*`, `scan.completed`, and `proposal.created` events. The stream replays buffered events through `Last-Event-ID`, heartbeats every 30 s, caps concurrent clients (503 past the cap), and drops frames for slow readers so it can never block the scan loop. The existing status routes keep their behavior; the new surface is loopback-only and read-only.
