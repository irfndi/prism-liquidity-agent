# Jupiter Swap V2 shadow evidence & promotion gate (Issue #498 Part 1)

Status: **shadow evidence only**. Prism still executes swaps through the v1
Jupiter path (`swap/v1/quote` + `swap/v1/swap`). `JUPITER_SWAP_V2_MODE` stays
`off` by default and only accepts `off` or `shadow`; **live Swap V2 execution
is not wired and remains explicitly blocked** until real shadow evidence clears
the promotion gate and a follow-up change wires live execution behind its own
formal/audit gates.

## Shadow A/B protocol

When `JUPITER_SWAP_V2_MODE=shadow`, each v1 quote optionally triggers one
detached, single-flight, advisory-lane shadow probe:

1. Fetch a shadow `/order` through the shared `jupiterFetch` gate (never blocks
   or trips the execution lane; overlapping probes are dropped).
2. Locally verify the returned transaction with `verifyJupiterV2Transaction`
   (signer set, program allowlist, compute-budget/priority-fee caps, blockhash
   expiry, recipient/authority checks, JupiterZ RFQ immutability, optional
   simulation deltas). Zero signing, zero submission.
3. Compare net expected output against the incumbent v1 quote
   (`compareV2AgainstV1Route`): platform fee, priority fee converted to output
   units, and landing probability are already folded into `v2NetOutAtomic` /
   `v1NetOutAtomic`; `deltaBps` is `(v2Net - v1Net) / v1Net * 100`.
4. Log structured metrics and append one compact evidence entry through a
   fail-open recorder. Every transport/parse/verification failure becomes a
   `fallback-v1` outcome; the v1 quote/swap path is never altered and never
   waits on the probe.

### Bounded evidence ledger

Evidence is stored in the existing SQLite `metadata` table under the single key
`jupiter_swap_v2_shadow_evidence` (no migration, no new environment keys). The
stored JSON is bounded to the newest 300 entries plus fixed lifetime counters
(`totalRecorded`, `v2`, `v1`, `fallbackV1`, `verified`, `invariantFailures`)
and bounded `fallbackReasons` / `routerCounts` maps (32 keys each). Each entry
records only:

- timestamp (`at`), router, decision (`v2` / `v1` / `fallback-v1`),
- `v2NetOutAtomic`, `v1NetOutAtomic`, `deltaBps`,
- `priorityFeeLamports`, `latencyMs`,
- `invariantOk`, `verified` (a V2 quote was obtained and local verification ran),
- deduplicated violation codes (bounded) and `fallbackReason`.

No secrets, API keys, URLs, wallet addresses, mints, or transaction bytes are
stored. Metadata read/write failures are swallowed fail-open so evidence
persistence can never disturb quoting or swaps. A malformed stored row parses
fail-closed to an empty store (the next append self-heals it).

## Promotion gate (`READY` / `NOT_READY`)

`evaluateJupiterV2PromotionGate` is pure and deterministic over the retained
evidence ring. Thresholds are pre-registered code constants (no env knobs):

| Criterion | Requirement |
| --- | --- |
| `sampleSize` | ≥ 100 verified V2 quotes |
| `windowSpan` | oldest → newest evidence spans ≥ 14 days |
| `invariantPassRate` | 100% local verification pass rate (zero tolerance for invariant failures; unverified transport fallbacks are counted under `fallbackRate`, not as invariant failures) |
| `fallbackRate` | ≤ 25% of samples end in `fallback-v1` |
| `netImprovement` | ≥ 100 comparable verified quotes with finite `deltaBps`, mean net delta **strictly greater than 0 bps**, and win rate ≥ 50% |

The report exposes per-criterion `pass` / `known` flags, sample and quote
counts, window days, delta stats (mean / median / min / max / win rate /
improved / worse / tie counts), fallback-reason and router breakdowns, priority
fee totals, latency, and explicit failure reasons. Missing, empty, malformed,
or partial evidence (including unknown deltas) fails closed to **`NOT_READY`**
with `known: false` where the input is unknown. **`READY` is a preflight
evidence verdict only**: it never flips `JUPITER_SWAP_V2_MODE` or enables live
V2 execution.

## Read-only report

```bash
prism jupiter-v2 report
prism jupiter-v2 report --json
prism jupiter-v2 report --db /path/to/prism.db --json
```

The command reads the local SQLite metadata row read-only (never creates,
migrates, or writes the DB). Human output prints the evidence summary, the
promotion verdict, thresholds, per-criterion PASS/FAIL reasons, and the
"live V2 execution: blocked" note. `--json` emits `{ ok: true, ...report,
report }` where `report` contains `evidence` (present/status/ring/counters/
fallback reasons/router counts) and `promotion` (verdict/thresholds/criteria/
stats/reasons). Missing DB or missing metadata row reports `NOT_READY`
honestly; real SQLite read errors exit 1 with `{ ok: false, code:
"report_read_failed" }`.

## Remaining follow-up (out of scope for Part 1)

- Real shadow evidence must accumulate on a live/paper profile until the gate
  reports `READY` on genuine multi-week traffic.
- Live V2 execution wiring (signing + `/execute` landing, v1 fallback switch,
  settlement/entry-prep accounting parity) stays blocked and is a separate
  approval-gated change with its own formal/TLA+ and audit gates.
- Cost accounting remains identical to v1; `prism audit-pnl` is unchanged.

## Tests

- `bench/jupiter-v2-promotion.test.ts` — ring bounds, counters, fail-closed
  parsing, delta/win-rate math, invariant/fallback fail-closed cases, sample
  size / window thresholds, `READY` case, missing/malformed evidence, recorder
  fail-open persistence, report JSON/human and CLI output.
- `bench/jupiter-v2.test.ts` — shadow recorder injection + fail-open behavior.
- `bench/adapter-swap.test.ts` — detached shadow probe persists evidence
  fail-open while v1 quotes stay untouched.
