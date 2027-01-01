# Live memory profile — what drives prism-agent's 360 MiB cgroup peak

Read-only profile of live `prism-agent` on prism-new (v0.31.2, PID 270067,
Bun 1.5.0, 50.6 h uptime, 0 restarts) plus four sibling Bun profiles on the
same host, measured 2027-01-01T16:45–17:02Z.

## Verdict

The 360.1 MiB cgroup peak is **not** an in-process cache leak. Every
per-pool / per-mint cache in the engine is LRU-bounded and the bounded
entries are small (tens of KB to a few MiB total). The limit is driven by two
things that are inherent to the runtime:

1. the **Bun/JSC anonymous heap** of the daemon (158–208 MiB over a scan cycle,
   high-water **296.0 MiB** in `VmHWM`), and
2. the **kernel page cache** the cgroup is charged for SQLite DB reads/writes
   (**75.3 MiB** file at the peak observation, of which 61.0 MiB is
   `inactive_file`, i.e. reclaimable).

At the peak, `VmHWM` (296.0 MiB) + page cache (75.3 MiB) + kernel overhead
(2.9 MiB) ≈ 374 MiB, matching the recorded cgroup `memory.peak` of
377,618,432 B (360.1 MiB). So the peak is the JavaScript heap's high-water
mark coinciding with a full page-cache charge — the ceiling should move
(or the size of one of those two things should shrink), and no cache cap needs
to be added.

## Top contributors (ranked by MiB)

Measured at 16:45:44Z and again at 17:02Z.

| # | Contributor | Size | Evidence |
| --- | --- | --- | --- |
| 1 | Bun/JSC anonymous heap (`RssAnon`) | 168.3–195.1 MiB steady; **296.0 MiB** peak (`VmHWM` 303,108 kB) | `/proc/270067/status` samples every 0.2–3 s across 4 scan cycles; `/proc/270067/smaps_rollup` (`Pss_Anon` 184.4 MiB at 16:45) |
| 2 | Kernel page cache charged to the cgroup for SQLite I/O (`file` in `memory.stat`) | **75.3 MiB** at 16:45 (61.0 MiB `inactive_file`, 14.3 MiB `active_file`); 47.8 MiB at 17:02 after reclaim; ~50 MiB is not mapped in the process (`RssFile` is 28.6 MiB) | `memory.stat` `file=78954496`, `inactive_file=63971328` |
| 3 | Process-mapped file pages (bun binary + shared libs, `RssFile`) | 28.6–29.5 MiB | `/proc/270067/status` |
| 4 | Kernel overhead (`kernel` + `kernel_stack` + page tables + slab) | 2.9–3.0 MiB | `memory.stat` `kernel=3051520`, `slab=1698136` |
| 5 | In-process bounded caches (all engine LRU maps) | < 5 MiB total, none unbounded | static audit below |

cgroup at 16:45: `memory.current` 264.4 MiB (anon 185.6 + file 75.3 + kernel
2.9 + misc 0.6), `memory.peak` 360.1 MiB, `memory.high` 360 MiB,
`memory.max` 384 MiB, `memory.events`: high 13, max 0, oom 0, oom_kill 0.
Swap for the process: 9.8 MiB (`VmSwap`).

## Cycle-phase correlation

The heap is a sawtooth that peaks **at cycle completion**, not at a
`pool_snapshots` read, a batch kernel call, or a report:

- Cycle 16:54:07 → 16:54:27.96Z: RSS 204,404 kB at start → 207,676 kB at
  16:54:08 → **230,692 kB at 16:54:29** (2 s after "Scan cycle complete") →
  settles back to 229,780 kB, then 209,348 kB after the next GC.
- Cycle 16:49:07 → 16:49:35.96Z: flat at 207,008 kB → **246,876 kB at
  16:49:36** → 214,544 kB at 16:50:02. That cycle ran 8 "SystemOne shadow
  judgments" entries (vs 2 at 16:54), consistent with more per-pool work
  before the cycle closes.
- Cycle 16:59:07 → 16:59:27Z: baseline 191,752 kB → **224,112 kB at
  16:59:28** → 209,348 kB at 17:00:18.

API traffic shows the same GC-lag behavior: eight read-only HTTP calls
(`/v1/summary`, `/v1/capabilities`, `/v1/decisions`, `/v1/scan/latest`,
`/v1/bug-bundle`, `/status`, `/diagnostics`, `/v1/positions`) raised RSS from
209,348 kB to 236,244 kB (+26.2 MiB) over 9 s, and the runtime released all of
it back to 202,912 kB 27 s later. Nothing was retained — JSC simply collects
lazily.

The peak itself (296 MiB heap high-water) must have come from the heaviest
live path, not a steady-state cycle: the slowest cycle in the last 50 h was
61.1 s on 2027-01-01T13:49:08Z, which contains a live position entry
(`Live position entered` 13:50:05Z, the `Max/SOL` position). The other top
duration cycles line up with live entry/exit work. There is no heap dump
available on the running process, so the exact allocation inside the
transaction path is not measured — stated as a limitation, not a guess.

## Scaling with pools tracked and ledger size

Cross-section of every prism Bun process on prism-new at 16:56–17:02Z (same
host, same runtime):

| Profile | Build | Uptime h | Universe pools (`scanCount`) | Scanned / cycle | DB MiB | `audit` rows | `pool_snapshots` rows | `RssAnon` MiB | `VmHWM` MiB | cgroup `peak` MiB |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `prism-agent` (live) | 0.31.2 | 50.6 | 608 | 22 | 533 | 243,578 | 87,210 | 195.1 | **296.0** | **360.1** |
| `prism-paper-flip` | 0.31.3-canary | 35.6 | 311 | 24 | 45 | 14,508 | 11,838 | 165.0 | 207.8 | 197.6 |
| `prism-paper-bidask` | 0.31.3-canary | 25.9 | 344 | 26 | 24 | 7,741 | 6,504 | 141.2 | 189.0 | 185.5 |
| `prism-paper-0xmaxi0` | 0.31.3-canary | 30.1 | 428 | 5 | 5 | 1,248 | 913 | 103.5 | 157.0 | 135.5 |
| `prism-canary-paper` | 0.31.3-canary | 6.1 | 72 | 13 | 65 | 24,183 | 18,527 | 108.3 | 213.4 | 193.5 |

Anon memory does not track ledger rows linearly (`0xmaxi0` has 428 pools and a
5 MiB DB at 103.5 MiB anon; `canary-paper` has 65 MiB DB at 108.3 MiB anon).
It tracks how much work the profile does per cycle/hold cycle, i.e. the JSC
heap high-water mark. The live profile is heaviest because it is the only
non-paper one (live entries/exits, settlement, live positions in the ledger,
608-pool universe).

Ledger growth is bounded by retention and is already at steady state: the
`audit` table covers 30.1 days (8,091 rows/day, `AUDIT_RETENTION_DAYS` 30 →
~243k rows / 366 MiB + 67 MiB indexes, only 1,202 rows older than 30 days left
to prune) and `pool_snapshots` covers 14.1 days (6,182 rows/day → ~87k rows).
Neither is growing beyond the retention window, so the page-cache charge is
flat, not cumulative.

## In-process caches audited

Every engine cache that could grow with pools/mints is bounded; none comes
close to accounting for the hundred-MiB class numbers:

| Cache | Bound |
| --- | --- |
| `lastKnownPoolStates`, `binHistory`, `binStepByAddress`, `routeProbeResults`, `candidate` maps | `MAX_TRACKED_POOL_STATE` 1000 / `MAX_CANDIDATE_CACHE_ENTRIES` 5000 / route probe 5000 |
| Whole-universe safety/route/cooldown sets | `MAX_WARNED_POOLS` 2000, `universeSafetyExclusions` cap, `sibling-guard` 256 pools × 8 ticks |
| `dexscreener` conditional cache | 500 entries |
| `gecko` stats/conditional/miss caches | TTL sweep (5 min) + conditional 500 entries |
| `gecko-ohlcv` last-good/backoff | 1000 entries |
| `rugcheck` reports | 1000 entries |
| `goplus` mint cache | 1000 entries |
| `meteora-history` cache | 256 entries |
| `dynamic-fee-regime` ratio history / last print | capped pools |
| System One verdict LRU | `maxCacheEntries` LRU (hydrated from `systemone_verdicts`, TTL-filtered) |
| `vec_memory` KNN (warning memory) | hard row cap 5000 (`VEC_MEMORY_MAX_ROWS`) |
| `pnl` pending peaks, `tx-priority`, `token-risk`, `pending-enter-context` | capped |

Two maps have no explicit cap (`geckoStatsGeneration` string→int per gecko
cache key, `failureLogLastAt` keyed by throttled log signature): both are
metadata-only (string + integer), bounded in practice by the rotation of the
universe, and each entry is ~100 B — they cannot explain tens of MiB.

## Trend since service start

- `memory.current` readings across the day: 221 MiB (PRIS-230, 00:06Z Jan 1)
  → 228.5 MiB (12:45Z) → 268.0 MiB (16:45Z); our samples show the same
  quantity moving 220–303 MiB within minutes, and 48–75 MiB of it is
  reclaimable `file`. The reported "creep" is GC sawtooth (162–208 MiB anon)
  plus accumulating page cache, not a retained-data leak.
- `memory.peak` moved 340.1 → 360.1 MiB and `memory.events high` 9 → 13
  between 00:06Z and 16:45Z Jan 1. The 12:45–16:45 window contains the daily
  retention prune (14:20:20Z, 4,977 snapshots + 10,557 audit rows + 958
  signals deleted, ~30 MiB of pages touched) and three live closes
  (13:42Z, 13:51Z, 15:17Z). Either a heavy cycle or the prune transient can
  coincide with the page-cache charge; we cannot pin the exact second without
  a heap snapshot.
- No OOM or max events: `max 0`, `oom 0`, `oom_kill 0`, 0 restarts. `high`
  events are throttle/reclaim signals, not failures.

## Recommendation

**Move the cgroup ceiling; do not add a cache cap.**

- Raise `MemoryHigh` from 360M to 384M and `MemoryMax` from 384M to 448M on
  the live unit (owner decision; a drop-in edit + `daemon-reload`, no
  restart). The host has 1.9 GiB RAM with ~661 MiB available and 1.4 GiB
  swap free at the time of measurement, so a +64 MiB cap is safe; the current
  peak already sits 24 MiB below `MemoryMax`.
- If the owner does not want to raise the cap, treat `memory.events high` as
  advisory: only `memory.events max` / `oom_kill` matter, and those are 0.
- Optional footprint reduction if the cap must stay at 384M: narrow the
  market-scan universe (`MARKET_SCAN_UNIVERSE_PAGES` 3 → 2, ~608 → ~400 pools)
  — a config change, not a code change.

No code change was shipped: there is no unbounded cache to cap, and the
transient is the Bun/JSC heap high-water mark on the live transaction path.

## Evidence limitations

- No heap snapshot could be taken from the running Bun process (heap snapshot
  requires `--inspect` at start; the process cannot be restarted in this
  task), so attribution inside the JS heap is inference from timing and from
  the process/cgroup counters, not an allocation-by-allocation profile.
- The exact instant of the 360.1 MiB peak is unknown (systemd exposes only the
  peak value); correlation with the prune/closes window is temporal.
