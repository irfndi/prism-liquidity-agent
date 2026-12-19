# Backlog execution plan

Date: 2026-11-29

## Goal

Finish the active Prism backlog in a safe order. Each code change must pass its own check before the next change starts. Live changes and data repairs require a reachable production host and explicit operator approval.

## Definition of done

- Every reachable code task has a focused test or repeatable check.
- `bun run verify` passes after the code work.
- `cargo test --manifest-path native/rust/Cargo.toml` passes after Rust work.
- Every production task has either applied evidence or a precise blocker and next action.
- No live position, production database, or Cloudflare data resource is changed without the required approval.

## Scope and rigor

This run covers ten code or documentation units and six operator or policy units. Accounting, close-state, and decision-path changes use high rigor because they affect money or execution. CI, onboarding, and documentation use normal rigor.

SSH to `root@<box>` failed with `Network is unreachable`. Live-risk, deployment, backfill, and box-load tasks remain blocked until the host is reachable. No production host, database, position, or Cloudflare data resource was changed.

## Sequence

1. Capture the baseline and production blockers.
2. Add `forensics --reconcile` and a repeatable chain-versus-database artifact.
3. Move every TLA+ model to everystate and put all fixed/negative-control checks in CI.
4. Log market-gate rejection reasons as a histogram.
5. Add first-class audit attribution fields.
6. Harden failed-close and reconcile state handling.
7. Defer the extracted protect-rule parity: the decision-kernel refactor was closed upstream (#236) and is not part of this port.
8. Continue the Rust paper ENTER chain with parity checks.
9. Replace the Rust Jev stub with fail-open HTTP.
10. Fix local-first onboarding claims and sync stale status docs.
11. Run the full verification gates and report remaining operator decisions.

## Status

All reachable code and documentation units in this run are complete. Production changes and policy choices remain open under "Operator and policy units".

## Completed units

- Every TLA+ model (ledger, policy, TA-exhaustion, resilience) runs under everystate with its fixed configs passing and its buggy negative control failing, in `bun run verify` and in CI.
- `forensics --reconcile` emits a read-only, SHA-256-sealed chain comparison artifact.
- Live close metadata persists every confirmed transaction signature.
- Market universe refresh logs a categorized rejection histogram.
- Audit migration v27 stores structured rule ids, policy version, and position id. Executed ladder ENTERs emit one audit row per created position.
- Migration v28 adds durable pending-close verification. Unknown closes remain tracked as exposure, suppress repeated mutations, refresh wallet state after broadcast attempts, block new entries until chain resolution, and resolve only from an authoritative chain read. Chain-absent closes retain their ledger row with unknown realized PnL.
- Reconciliation includes persisted CLAIM/COMPOUND signatures, fails incomplete when prior activity lacks evidence, and reports per-position drift even when aggregate errors offset.
- Redeploy ENTER audits carry created position IDs, and the Rust Jev key resolver matches the TypeScript blank-key fallback.
- Failed ENTER/EXIT broadcasts invalidate wallet caches. Unknown closes block new entries until chain resolution while `prism status` and `prism portfolio` show the pending exposure explicitly.
- Close and pending-marker writes require one affected row. Chain-absence resolution metadata is persisted before the ledger close, so a failed write cannot leave an undocumented closed row.
- Reconciliation counts signed CLAIM/COMPOUND events individually, so mixed signed and unsigned history is incomplete rather than falsely matched.
- The decision-kernel protect tier was closed upstream, so its shadow-parity fixture is not ported; the pending-close, chain-reconciliation, and audit-attribution units are.
- The Rust host now turns ranked discovery candidates into a scoped `would`/`blocked` paper-ENTER verdict and persists it in the host-owned shadow log. It does not write TS positions.
- The Rust Jev stub is replaced by fail-open HTTP. It returns a soft regime-stress score only and cannot veto ENTER or EXIT.
- Installer, README, CLI docs, and agent skills now describe local-first setup. Registration is optional.
- Stale PnL, kernel, Rust-host, and release-status notes now match current behavior.

## Operator and policy units

These units do not block reversible code work. They need a reachable host or a product decision.

- Pause new live entries and use `AGENT_PROPOSAL_MODE=supervised` (human-approved proposals; legacy veto/suggest fail fast) until reconciliation is green.
- Deploy the repaired ledger and audit a snapshot before any historical repair.
- Choose capitalization and the first paper lane.
- Move RPC traffic to Helius and reduce box CPU load.
- Choose the first Pyth consumer and the attribution schema policy.
- Keep W14, R2 deletion, the Bun compile blocker, and claim-time compound wiring blocked until their prerequisites exist.

## Verification artifacts

- Decision log: `.audit/backlog-execution.tsv`
- Rust loopback artifact: `.audit/prismd-paper-enter.json` (regenerated by `bun run test:prismd-paper-enter`)
- Reconciliation artifact: path chosen by the reconciliation command.
- CI evidence: everystate fixed models pass and every buggy negative control fails (`scripts/tla-verify.sh`).
- Final gates: `bun run verify` (2,506 tests, Bend, all four everystate models), 79 Rust tests, clippy, `bun run build`, and `bun run test:prismd-paper-enter`.
