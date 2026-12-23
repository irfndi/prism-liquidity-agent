---
"prism-liquidity-agent": patch
---

fix(db): stop reading a locked database as an unreadable schema version

Opening a database raced the forward-safety schema guard. `createDatabase` opened the
handle, ran the guard read, and only then set the connection's busy timeout, so the read
ran at SQLite's default zero timeout. Any second connection holding a write lock at that
instant (another Prism process, a spawned CLI reading the same file, a restart during a
commit) made the read fail with `database is locked`, which the guard folded into an
unreadable version and reported as "Database schema version could not be compared with
this binary's supported schema version … upgrade Prism" on a database whose schema was
exactly current. Shipping evidence: two CI runs on one sha disagreed only on a spawned
`prism report` against a seeded database, and a held-lock repro reproduces the message on
demand.

The busy timeout is now set on the handle before the guard reads, so contention waits
instead of failing, and the version read retries a lock-class error before giving up.
Genuinely newer schemas and genuinely unreadable migration metadata still fail closed
with their own messages.
