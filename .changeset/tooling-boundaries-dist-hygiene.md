---
"prism-liquidity-agent": patch
---

chore(tooling): harden build packaging, boundaries, and test hygiene

- Production bundles drop sourcemaps and unused type declarations: `dist/` falls from **39 MB to 13 MB** for the full engine + CLI release build (`bun run build` alone: 16 MB → 5.15 MB). Nothing in the repo, CI, or the installer consumes `.map`/`.d.mts` files.
- `bun run verify` now runs `bun run build`, so a broken production bundle fails the local gate.
- `scripts/check-import-boundaries.ts` detects static circular dependencies across `engine/`, `cli/`, and `ops/` (Tarjan SCCs, `.js`→`.ts` NodeNext resolution). The real cycles it exposed (support-range/types, logger/services/state-service) are removed; the remaining `services.ts` type-only hub is explicitly allowlisted by its FULL SCC membership (not a representative path, so a new module joining it fails the check), with the follow-up to move those shapes into `types.ts` (PR #515 owns the `db-service` edge).
- `scripts/check-toolchain.ts` proves `effect-tsgo patch --oxlint` is actually active by asking the installed CLI for its `effecttsgo` rules, so a swallowed `prepare` failure cannot silently disable Effect lint.
- Vitest retries are scoped to integration suites that spawn subprocesses or drive wall-clock budgets; unit tests get zero retries.
- `bench/raydium-cli.test.ts` closes its seeded SQLite writer deterministically, removing the WAL sidecar race that intermittently produced `SQLITE_CANTOPEN` in the `--stored` subprocess.
- `bash bench/install.test.sh` is hermetic (curl stub, no live GitHub) and aligned with the current installer (fail-fast Bun check, end-of-install `bun`/`prism` verification, current env defaults).
- New `bench/anti-slop-plugin.test.ts` exercises the built anti-slop Oxlint bundles through the CLI (registry + all five representative rules), and the import-boundary negative controls now cover cycle detection.
- Removed dead `RevenueState`/`FeeCalculation` exports from `engine/revenue.ts`; `engine/venue-paper.ts` stays (imported by `bench/venue-paper.test.ts` and the Lean parity vectors). AGENTS.md points at `node_modules/effect/AGENTS.md` for Effect idioms.
