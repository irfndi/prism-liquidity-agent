# Architecture

Short map only — `AGENTS.md` ("Runtime architecture") is the detailed,
maintained description and wins on any conflict. This file previously
described a much smaller codebase and was retired in favor of pointers.

## Layout

- `cli/` — commander CLI (`prism`): setup, dev, status, portfolio, doctor, wallet, update, backtest, close, feedback, cloud-account commands.
- `engine/` — trading engine. Entry: `engine/index.ts` → `engine/run-engine.ts` → `engine/program.ts` (scan loop, decision logic). Services are Effect `Context.Tag`s in `engine/services.ts`, implemented in `engine/*-service.ts`, wired in `program.ts` `buildLayer()`.
  - `engine/cycle/` — extracted per-cycle helpers (replay kernel in `evaluate-pool.ts`, launch helpers).
  - `engine/config-service.ts` — canonical env-var defaults (human reference: `docs/environment.md`).
  - `engine/risk-service.ts` — numbered risk gates in `evaluateRisk()`; EXIT is always approved first.
  - `native/bend/` + `native/tla/` — formal kernels/laws/models gating policy changes (`bun run verify`).
- `ops/` — backtest/replay driver (`ops/backtest.ts`) making replay share the live decision/risk kernels.
- `bench/` — vitest suites (engine tests live here; Bun required).
- Harness control ships in-tree: `prism mcp` stdio server (`cli/mcp.ts`) plus the DB-backed proposal queue CLI (`cli/proposals.ts`); see `docs/agent-harness.md`.
- `cloudflare/` — frozen workers (undeployed pending data-export decision; see AGENTS.md).
- `native/rust/` — shadow `prismd` host (additive, isolated).

## Non-negotiables

- No `any` (one historical exception in `engine/adapter-service.ts`); strict TS.
- New services: Tag in `services.ts` + layer + `buildLayer()` merge; never import implementations into program logic.
- New risk checks: numbered blocks in `evaluateRisk()`, return early.
- Policy changes need a Bend/TLA law *before or with* the change (`bun run verify` is the merge gate).
- Paper mode first for any new execution path.
