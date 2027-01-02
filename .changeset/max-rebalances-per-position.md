---
"prism-liquidity-agent": minor
---

feat(rebalance): lifetime per-position rebalance cap (`MAX_REBALANCES_PER_POSITION`).

A position that keeps chasing the active bin pays swap/spread cost and a tx fee
per reshape and can crystallize IL faster than it earns fees. The new
`MAX_REBALANCES_PER_POSITION` (integer 0-1000, default `0` = off) caps how many
times one position may be reshaped over its whole life.

- **No schema change.** Lifetime rebalances ARE the append-only
  `position_events` rows with `event = 'REBALANCE'` (one per executed reshape,
  live and paper), so the count is a read of the existing ledger — no migration,
  no parallel counter that could drift.
- **Risk gate 1a, one shared tail.** The live/paper decision risk tail counts
  the position's recorded rebalances and dispatches the integer
  `rebalance-count-cap` kernel; the risk gate blocks ONLY a REBALANCE whose
  count reached the armed cap, with an audited `[max-rebalances]` rejection
  naming the count and cap (plus warning memory). A disabled cap, a
  non-REBALANCE decision or an unreadable ledger read fails open — position
  management is never stranded by a read failure.
- **EXIT sovereignty.** EXIT (and ENTER/HOLD) can never be blocked, for any
  count/cap pair: EXIT is approved at gate 1 before the cap gate, and the gate
  itself only matches `action === REBALANCE`.
- **Formal parity.** Lean `rebalance_count_cap_blocked` with exit-sovereignty,
  default-off, enforcement and monotonicity laws (`Laws.lean`, zero `sorry`),
  and a Blood `rebalance-count-cap` family with 85 fixture rows,
  `bench/lean-parity.test.ts` vectors and `blood test` law replays.
  `bun run verify:lean` / `bun run verify:blood` stay green.
- **Default-off.** `0` is completely inert: no ledger read, no kernel dispatch,
  and every existing profile behaves byte-identically.
