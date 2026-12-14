# System One + harness redesign (2026-12-14)

Decision record for the agent-harness refactor (`feat/agent-harness-cli-mcp`).
Research inputs: Clef-2 primary docs, TypeSafe docs, MCP/ACP/skills specs,
and a code audit of the previous overlay. Full behavior contract lives in
`docs/agent-harness.md` and AGENTS.md ("Agent runtime overlay", "System One
shadow judgments"); this file records *why*.

## Verdicts

### Decision model: System One (Clef-2), soft-only, decoupled cadence

- The judgment layer is renamed **System One** everywhere (code, config,
  docs, Rust prismd). The provider is Cloudflare **Clef-2** via the Workers
  AI **REST** endpoint called directly from the local process — no Worker
  deployment, no AI Gateway (direct REST preserves zero-data-retention).
- Cost/latency objection to per-cycle calls does not apply under the shipped
  design: the model's cadence is the verdict-cache TTL
  (`SYSTEMONE_CACHE_TTL_MS`, default 45 min), independent of
  `SCAN_INTERVAL_MS`. One batched call carries 4 questions, amortizing the
  state. Operators can lower the TTL for higher cadence; cost scales
  linearly with tokens × refreshes (60 pools, compact state: ~$0.70/day at
  10-min refresh, ~$7/day at 60 s). The Workers AI `env.AI` binding path was
  rejected (requires a deployed Worker; the workers are frozen), as was
  self-hosting (57B BF16 CUDA weights vs one-binary box profiles).
- Clef-2's superiority is **vendor-measured only** (released 2026-12-11, no
  independent replication). Promotion beyond shadow + the paper stress
  halve requires measured expectancy lift on Prism's own cohorts — the
  contract Jev had, now under the System One name.
- Future lever if cadence goes hot: batch multiple pools per call (up to 64
  questions/call ≈ 16 pools × 4 questions) behind the same gate/cache. Not
  built yet — per-pool calls keep question independence clean.

### No built-in LLM API; LLM lives in the external harness

Prism's decision points are arithmetic on measured values (fee/IL, drift,
persistence rings, net-APR rotation) — both decision-model vendors' docs
say exact deterministic conditions belong in code. An embedded LLM client
would force every install to provision a second paid key, break offline
operation, and reintroduce fabricated-number voting the known-flag
discipline exists to prevent. The harness (opencode/pi/Claude Code/T3/
OpenClaw/Hermes) owns the model loop, context compaction, prompt caching,
and scheduling; it pays its own provider bill. Prism exposes state and a
proposal queue; it never calls back.

### Control surface: CLI canonical + one skill + MCP stdio subprocess

- `prism propose/proposals/approve/reject` (JSON envelopes, exit codes) —
  the canonical write path. Approval is CLI-only by design: an LLM loop
  must not be able to self-approve.
- `prism mcp` (`cli/mcp.ts`, official SDK, stdio, DB-backed): 4 read tools +
  `prism_propose` + `prism_pending_proposals`. No approve tool.
- One canonical skill (`skills/prism/SKILL.md`, spec-valid frontmatter).
- Read-only loopback HTTP GET API kept (health/status/positions/decisions/
  config/agent-policy); POST routes deleted.
- Modes collapsed `veto|suggest|supervised|full` → `autonomous|supervised`.
  Deterministic EXIT is never held in either mode (Lean laws +
  `native/tla/Policy.tla` invariants 6–10).
- Deleted: ACP/Gateway/Hermes-API/webhook transports + detection, sync
  veto/full/suggest advisor paths, in-memory proposal queue, hand-rolled
  in-engine MCP, standalone `mcp-server/` subproject, Python packages,
  marketplace/skill variants, vendor skill duplicates, ~24 `AGENT_*` env
  vars + `JEV_*`/`TYPESAFE_*` (replaced by `SYSTEMONE_*`/`CLOUDFLARE_*`).

### Journeys (see docs/agent-harness.md)

Observer (read-only) · scanner→propose→approve→gated execute · portfolio
manager (EXIT/REBALANCE proposals) · incident responder (`prism close`) ·
scheduled headless harness runs.

## Verification

- `bun run lint` (tsc + oxlint), `bun run format`, `bun run docs:audit`.
- New E2E artifacts: `bench/tmp-e2e/cli-proposals-journey.json`,
  `bench/tmp-e2e/cli-mcp-transcript.json` (tests:
  `bench/cli-proposals.test.ts`, `bench/cli-mcp.test.ts`). The CLI journey
  also covers `prism config set` for the non-secret System One/proposal
  knobs (DB-sidecar allowlist incl. the `AGENT_PROPOSAL_MODE` enum;
  Cloudflare credentials stay `.env`-only and are refused there).
- Lean: `supervisedHold` kernel + laws (`lake build` green).
- TLA+: PolicyFixed passes (127,776 states), PolicyBuggy still fails;
  `scripts/tla-verify.sh` green.
- Rust: `cargo test` 90 passed (System One client, EXIT-never-gated).
- Full gate: `bun run verify`.
