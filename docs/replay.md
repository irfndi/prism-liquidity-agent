# Record and replay one scan cycle

A live cycle that misbehaved is hard to debug because it cannot be re-run. This
tool captures one **paper** scan cycle — everything the cycle read, the
configuration it read under, and the decisions it produced — into a single JSON
fixture, and replays that fixture offline through the same decision code path.
A replay either reproduces the captured trace exactly or names the first
decision that moved.

```bash
prism capture-cycle --fixture prism-cycle.json     # record (paper profile only)
prism replay-cycle --fixture prism-cycle.json      # replay + diff, exit 1 on drift
```

## What a fixture contains

| Section | Contents |
| --- | --- |
| `config` | The resolved `AppConfig` the cycle ran under, with credentials replaced by `[redacted]` and the affected key names listed in `redactions`. |
| `seed` | Rows of the tables a cycle reads, dumped by `SELECT *` so a new column flows through. Keyed state (`metadata`, `pool_cooldowns`) is complete because any row can change a decision; open `positions` are captured whole and only closed history is row-capped, so no open exposure can go missing; `audit` and `pool_snapshots` keep their newest rows (the only rows a cycle reads). |
| `boundary` | Every call the cycle made to the eleven services that reach outside the process — adapter, Data API, GeckoTerminal, DexScreener, Raydium, Orca, DLMM Pro, revenue config, alerts, copy signals, and the operator blacklist files — as `(service, method, arguments)` → result, in call order, keeping success values, typed failures and defects apart. |
| `network` | HTTP the cycle issued *outside* those services (token-risk overlay, update check) as `(method, url, body)` → status + headers + body. Chain RPC endpoints are excluded: the adapter boundary already records what the cycle learned from them. |
| `expect` | The decision trace the captured cycle produced: the audit rows it wrote, in order, plus the loop's scanned/decided/executed/failed counters. |

Replay restores `seed` into a throwaway SQLite file, answers `boundary` and
`network` from the fixture, installs a frozen clock at the fixture's
`frozenAtMs`, and boots the real `program`. Nothing in the decision chain is
re-implemented: strategy, risk, screening, entry sizing, execution and auditing
are the production modules.

## What is redacted

Captured verbatim: pool addresses, mints, bin arrays, pool stats, wallet and
position accounts, the whole non-secret configuration.

Replaced with `[redacted]`: the wallet private key, the wallet keypair path,
the Helius API key, the Prism API key, the GitHub token, the Cloudflare API
token, the copy-signal feed token, the Telegram bot token, the System One API
key, and the primary, fallback, send-transaction and transaction-history RPC
URLs (they can carry `api-key=` query parameters or a key in the path). Any other config key whose name matches a
credential shape — private key, API key, secret, passphrase, mnemonic, or a
`…Token` suffix, which is how `githubToken`/`cloudflareApiToken`/
`copySignalsToken` are named — is redacted the same way.

Before writing, the capture re-scans the serialized fixture for
credential-shaped text (RPC `api-key=` parameters, 80+ character base58 runs,
`sk-` tokens, bearer tokens, URLs with embedded credentials) and refuses to
write the file if anything matches. A redacted fixture still replays: none of
the redacted values are read by a replayed cycle, because the services that
would consume them are answered from the recording.

Fixtures contain no private keys but they do contain public wallet/position
addresses, so treat one like a log rather than like a public artifact.

## Determinism

`bench/replay-determinism.test.ts` pins both directions:

- replaying one fixture twice yields an identical trace digest;
- re-serializing the fixture (pretty vs compact, reversed key order) does not
  move the digest;
- changing a real gate (the fee/IL floor) *does* move it, and the diff names the
  decision and the field that changed;
- the capture source is poisoned *before* the replay, so a regression that
  reaches back into it dies instead of quietly returning the same data again;
- credentials never appear in a written fixture, and a token request still
  matches its recording after the credentials change, because credential fields
  are normalized out of the request body before it is hashed;
- a request that failed at capture time (timeout, rejected connection) replays
  as the same failure rather than as an unrecorded call;
- generated ids keep their numbering when the same values are written in a
  different key order.

The trace is compared after one normalization: generated UUIDs (cycle ids,
paper position ids) become `uuid#1`, `uuid#2`, … in first-appearance order.
Everything else — decision order, action, reasoning, risk verdict, the whole
compacted metrics payload — must match exactly.

## Limits

- **Paper only.** `capture-cycle` refuses a live-trading profile, and refuses the
  `PAPER_MODE_EXIT_LIVE` hybrid (which routes qualifying EXITs through the live
  executor): a live fill cannot be replayed offline. As a second guard, an
  execution method reaching the live adapter during a capture dies loudly
  instead of recording.
- **Alerts are not delivered.** The capture records the inert alert surface, so
  debugging a cycle never messages a person.
- **The profile database is never written.** Capture snapshots the source with
  SQLite's own backup (so committed WAL rows are included) and gives every
  cache-writing service its own throwaway database — seeded with the source's
  `metadata` rows, so the copy-signal watermark the profile carries is the one
  the captured cycle sees. A scratch or fixture path that resolves to the source
  database (or one of its `-wal`/`-shm`/`-journal` sidecars) is refused before
  anything is deleted or written.
- **The seed is the state the cycle reads, uncapped where it is keyed.** The
  position ledger is dumped whole (every closed row that feeds realized PnL and
  every open row), alongside `position_events`, `metadata`, cooldowns,
  blacklists and the venue paper books; only observation history (snapshots,
  signals, audit) is trimmed to its newest window.
- **Failures replay as their own class.** A recorded failure keeps the fields its
  handlers branch on, so `instanceof BlacklistError` (which fails closed) and
  reads like `EntryPrepError.partialPreparation` see the same value in replay as
  they did in capture.
- **System One must be off.** Its consult is an HTTP call that is not behind a
  service boundary, so capture refuses a profile with System One enabled rather
  than produce a fixture that cannot reproduce it.
- **One cycle.** The fixture covers a single scan cycle, not a session. State a
  cycle writes is seeded, not re-derived, so a fixture is a snapshot of inputs,
  not a history.
- **Memory recall is replayed as seeded state**, so vector-memory rows are part
  of the seed and not of the recording.
- Requests issued inside a boundary service call are not recorded twice: the
  service's typed result is the recorded answer, and the raw RPC traffic behind
  it is deliberately left out to keep fixtures small.

## Regenerating a fixture

Fixtures are machine-specific and are not committed. Record one on the machine
that shows the divergence, then replay it anywhere the repository is checked
out:

```bash
prism capture-cycle --db ./prism.db --fixture /tmp/prism-cycle.json
prism replay-cycle  --fixture /tmp/prism-cycle.json --json
```

`replay-cycle` exits 1 when the trace diverges or when the cycle asked for an
input the fixture does not contain, so it can gate a branch: commit the capture
of a known-good cycle to a scratch location and replay it after a refactor.
