---
"prism-liquidity-agent": patch
---

Harden the vitest quality gates against flakes and silent skips: eight
program-loop suites now wait on the deterministic cycle-complete latch
(`runProgramCycle`) instead of racing the scheduler with a bare wall-clock
sleep, and join the integration project (one retry) since they still cross
the real scheduler/timer seam end-to-end (the already-integration
`cycle-budget-loop` suite's last bare-sleep race is converted the same way;
only `v08-program-wiring`'s two documented fixed-window fee-harvest runs
remain). Remove stale coverage exclusions
for `logger.ts`, `adapter-service.ts`, `program.ts`, and `load-env.ts`
(the scan loop and adapter were modularized and all four now have dedicated
tests, including a new `buildLayer` composition-root wiring test). Missing
`prism-kernels` or sqlite-vec now warns once on stderr instead of silently
skipping the Lean-parity / vector-memory suites locally; CI required-mode
behavior is unchanged. Test infrastructure only — no trading behavior change.
