# tla-blood canary (non-blocking)

`tla-blood` is a second TLA+ model checker written in Blood
(<https://github.com/irfndi/tla-blood>). Prism's blocking formal gate stays
`bun run verify:tla` on everystate (`scripts/tla-verify.sh`, zero Java). The
tla-blood canary runs beside it on the money-path specs and reports whether the
two checkers agree on verdict, first-violated invariant and distinct state
count. It is **informative only**: the workflow is not a required check and
every job is `continue-on-error`, so a mismatch fails the job visually without
blocking a merge.

## Run locally

Download the pinned release binary (the same asset and digest the workflow
verifies) and point the script at it:

```bash
mkdir -p ~/.tla-blood/bin
curl -fsSL -o ~/.tla-blood/bin/tla-blood \
  https://github.com/irfndi/tla-blood/releases/download/v0.3.0/tla-blood-v0.3.0-linux-x86_64
echo "d6cde55e885f1868eac067f718a301ee57b1dd42f3b62b774d5de3aed3ddf743  $HOME/.tla-blood/bin/tla-blood" | sha256sum -c -
chmod +x ~/.tla-blood/bin/tla-blood

bash scripts/tla-blood-canary.sh
```

The script resolves `tla-blood` from `TLA_BLOOD_BIN`, then `PATH`, then
`~/.tla-blood/bin/tla-blood`. It prints a verdict/state-count table, appends it
to `$GITHUB_STEP_SUMMARY` in CI, and exits 1 when any config differs from the
expected table (expected table lives in the script).

Single-config equivalent, from the repo root:

```bash
tla-blood native/tla/<Spec>.tla --cfg native/tla/<Cfg>.cfg -json
```

Exit code `0` with `"status":"ok"` is a pass; exit code `12` with
`"status":"invariant"` and the expected `name` is a negative control.

## Covered configs (14)

| Spec | Config | Expected |
|---|---|---|
| SettlementPrefixProbe | `SettlementPrefixProbeFixed.cfg` | ok, 19 distinct states |
| SettlementPrefixProbe | `SettlementPrefixProbeStrandBuggy.cfg` | `NeverStrands`, 14 |
| SettlementPrefixProbe | `SettlementPrefixProbeBudgetBuggy.cfg` | `ProbeBudget`, 20 |
| SettlementLedger | `SettlementLedgerFixed.cfg` | ok, 9 |
| SettlementLedger | `SettlementLedgerBuggy.cfg` | `NoJobOnUnreadableLedger`, 9 |
| Cooldown | `CooldownOorEscalationBuggy.cfg` | `OorEscalationEscalates`, 11 |
| Cooldown | `CooldownLowYieldResetBuggy.cfg` | `LowYieldPreservesOorCount`, 12 |
| Cooldown | `CooldownDensityBandBuggy.cfg` | `FeeDensityBandMonotone`, 3 |
| Cooldown | `CooldownHorizonBuggy.cfg` | `HorizonMergeIsMax`, 395 |
| Cooldown | `CooldownExitHorizonBuggy.cfg` | `HorizonMergeIsMax`, 12 |
| Cooldown | `CooldownEnterBuggy.cfg` | `CooldownBlocksEnter`, 18 |
| Cooldown | `CooldownExitBuggy.cfg` | `CooldownNeverBlocksExit`, 256 |
| Cooldown | `CooldownLedgerBuggy.cfg` | `UnreadableLedgerBlocksEnter`, 9 |
| Cooldown | `CooldownReadFailBuggy.cfg` | `ArmNeverShrinksOnReadError`, 61 |

Measured on tla-blood `v0.3.0` (Blood toolchain 0.0.22) against Prism
`51df9a05`: all 14 match everystate.

**Excluded** until irfndi/tla-blood#131 lands: `CooldownFixed.cfg`,
`CooldownLedgerFixed.cfg` (111 s) and `CooldownReadFailFixed.cfg` (times out).
everystate reports `ok` for all three; tla-blood is slow, not wrong. Add them
back to the table once the performance fix ships.

## Updating

1. Bump the pinned release tag and its SHA-256 digest in
   `.github/workflows/tla-blood-canary.yml` (the asset is
   `tla-blood-<tag>-linux-x86_64`).
2. Re-run `bash scripts/tla-blood-canary.sh`.
3. Update the expected table in the script and this doc together.

Related: [blood-migration.md](blood-migration.md).
