# Contributing

## Prerequisites

- [Bun](https://bun.sh) >= 1.5.0

## Setup

```bash
git clone https://github.com/irfndi/prism-liquidity-agent
cd prism-liquidity-agent
bun install
bun run setup          # interactive .env wizard
```

## Dev Commands

| Command | Description |
|---------|-------------|
| `bun run dev` | Run agent with hot reload |
| `bun run backtest` | Run historical simulation |
| `bun run test` | Run vitest suite |
| `bun run test:lint-rules` | Run anti-slop Oxlint rule tests (Node >= 22 required) |
| `bun run lint` | bun check --no-script + oxlint (engine ops bench cli) |
| `bun run format` | oxfmt --write (engine ops bench cli) |
| `bun run build` | tsdown -> dist/index.mjs |
| `bun run check:toolchain` | verify coupled pins (effect/tsgo, oxlint band, dlmm SDK, anti-slop bundles) |
| `bun run check:pr` | local pre-push gate: runs the fast CI checks (toolchain, boundaries, file-size, unused exports, migrations, lint, format, docs audit, rule tests, evals, changeset) |
| `bun run check:changeset` | changeset gate for the current branch against origin/main |
| `bun run check:migrations` | DB migration-version guard (single global sequence) |
| `bun run test:evals` | offline agent contract evals |
| `bun run verify` | the full gate: toolchain + boundaries + lint + format + docs audit + Lean + tests + Rust host + TLA+ (pure Everystate, no Java) |

## Project Docs

[AGENTS.md](AGENTS.md) is the architecture, decision-loop, testing, and configuration-truth reference. The native-lane staging order, parity gate, and stop conditions live in [docs/blood-migration.md](docs/blood-migration.md). `bun run verify` is the full local gate that must pass before a pull request is done. CI also runs the changeset gate (`bun run check:changeset`, its own workflow) and the DB migration/schema guard (`bun run check:migrations`) separately; `bun run check:pr` bundles those fast checks locally.

## Project Constraints

- **No `any` types** — use `unknown` and narrow properly
- **Logging** — always use `createLogger(component)` from `engine/logger.ts`. This writes structured JSON to `logs/audit-trail.jsonl` (the audit-trail sink). Direct `console.*` calls are not allowed in new code; historical exceptions in `program.ts` / `index.ts` are tracked for incremental migration, not new precedent.
- **Paper trading first** — all new execution paths must work in paper mode before live

## Adding a New Service

Engine services follow the Effect-TS `Context.Service` pattern:

1. Define the service API in `engine/services.ts` with a `Context.Service` class
2. Implement `YourServiceLive` in a new `engine/your-service.ts` returning a `Layer`
3. Add it to the `Layer.provide(...)` chain in `engine/program.ts` `buildLayer()` and to the `AllServices` union
4. `yield* YourService` inside the `Effect.gen` block in `program.ts` to consume it

## Adding a New Risk Check

Add a new numbered block in `engine/risk-service.ts` `evaluateRisk()`.
Always return early on rejection — do not accumulate risk flags.

## Memory Categories

- `pattern` — recurring market behaviour observed across multiple cycles
- `warning` — red flag that should influence future decisions for this pool
- `outcome` — result of a past action (PnL recorded automatically)

## Tests

Engine tests live in `bench/*.test.ts`. Build layers with `Layer.merge(AuditLive, DbLive(":memory:"))` for isolated service tests.

## License

Prism is source-available under the [Business Source License 1.1](LICENSE) (`BUSL-1.1`). Commercial licensing: [join.mantap@gmail.com](mailto:join.mantap@gmail.com).

By submitting a contribution, you grant irfndi a perpetual, worldwide, non-exclusive, royalty-free, irrevocable license to use, reproduce, modify, distribute, and relicense your contribution under any license, including commercial terms, and you represent that you have the right to grant it.
