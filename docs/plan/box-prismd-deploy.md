# Box prismd deploy (217.216.35.77) — artifacts only, no box mutation from here

Status: the Rust shadow unit (`prismd`, §7) is deployed additively. The
Bun-compiled TS engine binary drop (`prism-engine`; earlier revisions of this
doc called the TS engine binary `prismd`) remains blocked by
`oven-sh/bun#42664` in released Bun 1.5.0. A fix exists in the unmerged PR
`oven-sh/bun#51228`; do not pin CI or releases to a PR artifact. SSH from this
workstation to `217.216.35.77` as `root` was verified on 2026-09-23. Nothing
here restarts units, touches live DBs, or mutates the box unless a step
explicitly says "ON the box".

**BLOCKER (still open on released Bun 1.5.0, 2026-12-20):
`scripts/compile-binary.ts` binaries fail their startup smoke test.**
`bun build --compile` on this repo's CLI/engine bundle hits an open upstream
Bun bug (circular module-initializer ordering, `oven-sh/bun#42664`) via
`@coral-xyz/anchor`'s bundled ESM output: the compiled binary throws
`ReferenceError: exports_esm is not defined` before doing anything, on both
linux-x64 (verified by running the artifact on this box, in `/tmp`, not
`/opt/prism`) and darwin-arm64 (reproduced locally). The equivalent
`dist/cli/index.mjs` / `dist/index.mjs` bundle run un-compiled (`bun ...`) does
**not** crash — this is specific to the `--compile` step, not the tsdown
bundle. `scripts/compile-binary.ts` builds to a temporary path, smoke-tests
every build on a matching linux-x64 host (cross-host builds skip the smoke
with a warning), and publishes `dist/bin/prism` / `dist/bin/prism-engine`
only after the smoke passes on a matching host (fails loud instead of leaving
a broken artifact; verify a cross-build on the target before use).
The upstream fix lives in the unmerged PR `oven-sh/bun#51228`; as of this date
no released Bun contains it, and CI/release must not pin a PR artifact. **Do
not run the binary-drop sequence below (§3) until a Bun release ships the
fix**; the existing box units keep running the plain Bun `dist/index.mjs` path
(`prism-agent`, `prism-paper-bin20`, `prism-paper-growth` — all healthy,
un-compiled Bun, unaffected by this bug) and that is correctly what they
should keep doing for now.

Process model (from `docs/plan/2026-09-18-rust-bend-hybrid.md`): **one binary,
many profiles**. Same `prism-engine` binary serves both paper profiles; only
the env dir + systemd unit differ. Never merge the two profiles into one
process (A/B control for Jev/evolution is valuable).

Naming note: `prismd` is ONLY the Rust shadow host (§7, release asset
`prismd-<version>-linux-x64`). The Bun-compiled TS engine candidate is
`prism-engine` (`dist/bin/prism-engine`); the two are not interchangeable.

## 1. Shared-binary layout

```text
/opt/prism/
  prism-engine                # current TS engine binary (single artifact, both profiles)
/opt/prism/releases/
  prism-engine-<version>      # versioned drops, e.g. prism-engine-0.2.39
  prism-engine-previous       # symlink or copy of last-good binary (rollback)
~/.config/prism-paper-bin20/
  .env                        # profile env (runner lane; see profiles/paper-runner.env)
~/.config/prism-paper-growth/
  .env                        # profile env (baseline; see profiles/paper-aggressive.env)
~/.local/share/prism/         # live SQLite profiles — NEVER delete
```

Profile sources of truth (local repo):

- `profiles/paper-runner.yaml` — runner lane only (`MARKET_SCAN_RUNNER_ENABLED=true`,
  rotation OFF, `REALIZED_PNL_HALT` + pool-PnL kill switch + fee-density on).
- `profiles/paper-aggressive.yaml` — low-risk baseline, all scan lanes OFF.
- `profiles/paper-bear.yaml` — bear-market TA lane (all speculative lanes OFF).

Profiles are YAML strategy config (secrets stay in each profile's `.env`).
Install one on the box via the CLI (no manual file editing):

```sh
PRISM_CONFIG_DIR=~/.config/prism-paper-bin20 prism config profile profiles/paper-runner.yaml
PRISM_CONFIG_DIR=~/.config/prism-paper-growth prism config profile profiles/paper-aggressive.yaml
prism config show   # verify effective layers (redacted) before restarting
```

Release source note (`engine/update-utils.ts`, `scripts/build-bundle.ts`): `prism update` reads GitHub Releases for stable, beta, dev, and the rolling canary prerelease. R2 is deprecated for distribution and retained only as a cold backup until the explicit data-delete follow-up. `scripts/build-bundle.ts` names the tarball `prism-v<version>-<platform>-<arch>.tar.gz` + `.sha256`. For box drops below (§3), use the GitHub asset hash.

## 2. systemd unit template (2 profiles, one binary)

One unit per profile, same `ExecStart`, different `EnvironmentFile`.
`Restart=always` so the scan loop survives crashes; profile isolation comes
from the env file, not the binary.

```ini
# ~/.config/systemd/user/prism-paper-bin20.service
[Unit]
Description=prism-engine paper-bin20 (runner lane)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/opt/prism/prism-engine
EnvironmentFile=%h/.config/prism-paper-bin20/.env
Restart=always
RestartSec=10
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

```ini
# ~/.config/systemd/user/prism-paper-growth.service
[Unit]
Description=prism-engine paper-growth (baseline)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=/opt/prism/prism-engine
EnvironmentFile=%h/.config/prism-paper-growth/.env
Restart=always
RestartSec=10
NoNewPrivileges=true

[Install]
WantedBy=default.target
```

Enable once (ON the box):

```sh
systemctl --user daemon-reload
systemctl --user enable --now prism-paper-bin20.service
systemctl --user enable --now prism-paper-growth.service
systemctl --user status prism-paper-bin20.service prism-paper-growth.service
```

Adjust `systemctl --user` to system units (`/etc/systemd/system/`,
`sudo systemctl ...`) only if the box already runs them as system units —
match what exists, do not migrate unit scope as part of a binary drop.

## 3. Binary-drop sequence (one profile at a time, keep A/B) — BLOCKED

Source: blocked on `oven-sh/bun#42664`. `release.yml` publishes only the
un-compiled platform tarballs (run with Bun, the supported distribution) and
the separate Rust `prismd` shadow host. The `prismd-<version>-linux-x64`
GitHub Release asset / `prismd-linux-x64` CI artifact / on-box `cargo build`
are all the read-only Rust shadow (§7), NOT the TS engine — they cannot serve
these profile units or trade. Once a released Bun contains the
`oven-sh/bun#51228` fix, build the candidate locally with
`bun run compile:engine` (which smoke-tests on a matching linux-x64 host
before publishing `dist/bin/prism-engine`; otherwise verify on the target)
and use that artifact in the sequence below.

When unblocked, copy to the box (run where your key works; SSH from this
workstation works as of 2026-09-23 — `scp`/`ssh root@217.216.35.77` both verified):

```sh
scp dist/bin/prism-engine <user>@217.216.35.77:/tmp/prism-engine-<version>
```

```sh
cd /tmp
mkdir -p /opt/prism/releases
cp /opt/prism/prism-engine /opt/prism/releases/prism-engine-previous
cp prism-engine-<version> /opt/prism/releases/prism-engine-<version>
cp /opt/prism/releases/prism-engine-<version> /opt/prism/prism-engine
chmod +x /opt/prism/prism-engine
# The raw engine binary has no side-effect-free --help/--version flag; use the
# isolated-env startup smoke pattern in scripts/compile-binary.ts before
# switching units. The standard release tarball (prism-v<version>-linux-x64.tar.gz,
# run with Bun) is unaffected by bun#42664 and remains the supported path.
```

Restart **bin20 only**, confirm healthy, then growth:

```sh
systemctl --user restart prism-paper-bin20.service
sleep 90
systemctl --user is-active prism-paper-bin20.service
journalctl --user -u prism-paper-bin20.service --since "5 min ago" --no-pager | tail -30
# only when bin20 shows a full cold cycle clean:
systemctl --user restart prism-paper-growth.service
sleep 90
systemctl --user is-active prism-paper-growth.service
journalctl --user -u prism-paper-growth.service --since "5 min ago" --no-pager | tail -30
```

## 4. CPU / RSS measure

Baseline today: ~3 Bun processes, ~32% CPU, ~310 MB combined. After each drop,
compare like-for-like (same two profiles, settled scan loop, not mid-cycle):

```sh
systemd-cgtop --cpu=memory -n 1 -b | grep -i prism
ps -o pid,rss,pcpu,etime,args -C prism-engine
ps -o pid,rss,pcpu,etime,args -C bun | grep -i prism
```

Cold-cycle log check (one full `SCAN_INTERVAL_MS=60000` cycle per profile):

```sh
journalctl --user -u prism-paper-bin20.service --since "10 min ago" --no-pager | grep -Ei "cycle|scan|error|halt|panic" | tail -20
journalctl --user -u prism-paper-growth.service --since "10 min ago" --no-pager | grep -Ei "cycle|scan|error|halt|panic" | tail -20
```

Healthy = unit `active`, no panics/errors, one scan cycle completes per
profile, RSS/CPU at or below pre-drop values.

## 5. Rollback (previous binary path + restart)

Same one-at-a-time rule in reverse:

```sh
cp /opt/prism/releases/prism-engine-previous /opt/prism/prism-engine
chmod +x /opt/prism/prism-engine
systemctl --user restart prism-paper-bin20.service
sleep 90
systemctl --user is-active prism-paper-bin20.service
# only when bin20 is green:
systemctl --user restart prism-paper-growth.service
systemctl --user is-active prism-paper-growth.service
```

If the previous binary is missing, reinstall from the last GitHub Release
tarball + `.sha256` (`sha256sum -c` first), never from an unverified copy.

## 6. Soak guard (binding)

- NEVER restart both profiles at once — always bin20 → verify → growth.
- NEVER restart either profile during the 7d expectancy soak without an
  explicit go. A binary drop resets soak evidence; unapproved restarts during
  soak invalidate the expectancy comparison (verify vs growth control).
- NEVER delete live DBs/configs (`~/.local/share/prism/`, profile `.env`
  dirs) or Cloudflare data resources (D1/KV/R2/Vectorize) as part of a deploy.

## 7. Parallel shadow (LIVE since 2026-09-23) — additive, §6 untouched

The user go covered the SHADOW track only. Deployed and running beside the
verify loop — this is NOT the §3 binary-drop (that cutover still needs its
own explicit go):

```text
/root/.prismd/
  bin/prismd                    # CI artifact prismd-linux-x64 (prismd-binary job)
  shadow.env                    # mode 600 — the verify engine's EXACT env (recipe below)
  compare/                      # bench harness tree for on-box parity runs
/etc/systemd/system/prismd-shadow.service   # system unit, enabled
```

Unit guards: `MemoryMax=512M`, `CPUQuota=25%`, `Restart=on-failure`,
`WorkingDirectory=/root/.prismd`, `ExecStart=…/prismd /root/.prismd/shadow.env`
(profile path, NO `--ticks` → daemon; see `native/rust/README.md` Run).

Env-mirror recipe (the only correct way — config files LIE on this box):

1. Ground-truth each engine's book via `/proc/<pid>/fd`, never via
   `SQLITE_DB_PATH` in a profile `.env` (growth's file names
   `prism-paper-bin20/prism.db` — cold since Sep 5 — while the process
   actually holds `prism-paper-growth/prism-growth.db`). The shadow targets
   **verify**, whose open fd is `prism-review-20260905.db` (live WAL).
2. `shadow.env` = verify's spawn env from `tr '\0' '\n' < /proc/<verify-pid>/environ`
   MINUS session/system keys and MINUS `AGENT_HTTP_PORT` (verify owns
   :18791; prismd would otherwise try to bind it), THEN verify's
   `PRISM_CONFIG_DIR/.env` lines appended. prismd's positional loader is
   first-wins, so spawn values beat file values — exactly the TS engine's
   effective config. Winning `SQLITE_DB_PATH` = the fd-truth review book
   (asserted at deploy: `winning_sqlite=…prism-review-20260905.db`).
3. Secrets stay out of the unit file (spawn env includes WALLET/JUPITER);
   the env file is `chmod 600` under `/root/.prismd/`.

Results (2026-09-23, first soak hours): unit `active/running`, daemon
cadence = config interval (120000 ms) — decision lines at 16:28:16 and
16:30:21; first cycle prints the full surface (`decision open=8 …,
paper_days=Some(19.0), known=true ratio=Some(8.07…)` live-datapi);
**RSS ≈ 10 MB, CPU ≈ +1 s per 65 s between cycles (≈1.5%), first-tick burst
~4%** — vs ~107–125 MB RSS per Bun engine. On-box N-cycle compare
(`/root/.prismd/compare`, `PRISMD_PARITY_INTERVAL_MS=10000`, verify's
`VOLUME_AUTH=0.55`/`MIN_POOL_TVL=10000` knobs sourced): **PARITY PASS**,
`open 8 == 8`, gate rows fee-il/il-dominance/volatility all `both-zero`,
honest disclosure "exit-path agreement UNTESTED — TS side has 0 EXIT rows".

Binding notes: zero existing units/processes were restarted, stopped or
masked (§6 soak guard intact; paper-watch's mask rules verified
name-specific to `prism-paper-bin20`; verify/growth/main + polymarket + pm2
untouched). Daemon mode was unreachable until `966126a` (profile-without-
`--ticks` fell into the usage arm) — first start exited in 27 ms, fixed in
Rust with a pinned test. The shadow emits ~60 journal lines per cycle
(~43k/day); revisit the journald cap if the soak runs long. §3's binary-drop
sequence, /opt/prism layout and bun#42664 TS-binary blocker are all
UNCHANGED by this section.
