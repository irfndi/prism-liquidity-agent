import { defineConfig } from "vitest/config";

// Prism's tests depend on Bun-only APIs (bun:sqlite, Bun.serve). Running under
// Node produces dozens of cryptic import errors; fail fast with a clear message.
if (typeof Bun === "undefined") {
  throw new Error("Prism tests require the Bun runtime. Run: bun run test");
}

// Suites that spawn real `bun cli/index.ts` subprocesses / external tools, or
// drive the real scan loop through its timer boundary. On a loaded machine one
// of them can blow even a generous timeout, so they keep ONE retry (a real
// regression fails both attempts). Everything else gets ZERO retries: a unit
// test that fails must surface immediately instead of being silently re-run.
//
// Add a file here only when it crosses a process/timer boundary — not to paper
// over a deterministic unit-test failure.
//
// The eight `program`-loop suites marked below previously raced the
// never-ending scheduler with a bare wall-clock `Effect.sleep`. They now
// prefer the deterministic cycle-complete latch (`runProgramCycle` in
// bench/helpers.ts; systemone-stress-halve-e2e additionally keeps a
// persisted-verdict latch for its batch test), but they still cross the real
// scheduler/timer seam end-to-end (DB + audit + settlement + mocked fetch
// inside one live program run), so they belong to the integration project:
// the single retry absorbs a loaded-machine scheduling stall at that seam,
// never a logic failure — a deterministic regression fails both attempts.
// v08-program-wiring's two fee-harvest tests deliberately keep their fixed
// window (a leaked scheduler can emit a foreign "Scan cycle complete" line;
// see the in-test comment), making the wall-clock boundary explicit there.
// `cycle-budget-loop` (already integration before this hardening) received
// the same latch conversion for its last bare-sleep race.
const INTEGRATION_SUITES = [
  // Real program loop: daily-baseline correction + safety-pause wiring.
  "bench/baseline-stale-review.test.ts",
  "bench/capital-efficiency.test.ts",
  "bench/chaos-drills.test.ts",
  "bench/cli-autonomous-status.test.ts",
  "bench/cli-mcp.test.ts",
  "bench/cli-proposals.test.ts",
  "bench/config-cli.test.ts",
  "bench/config-migrate-prod-v2.test.ts",
  "bench/cycle-budget-loop.test.ts",
  "bench/db-logs-lifecycle.test.ts",
  "bench/e2e-backtest.test.ts",
  "bench/everystate-trace-conformance.test.ts",
  "bench/execution-fidelity.test.ts",
  "bench/explorer.test.ts",
  "bench/harness-ax-and-feedback.test.ts",
  // Real program loop, twice per test: record-and-replay determinism gate.
  "bench/replay-determinism.test.ts",
  // Real program loop: normal-lane rotation EXIT/ENTER across two pools.
  "bench/normal-lane-rotation.test.ts",
  "bench/ops-lock-updater-security.test.ts",
  "bench/orca-paper-cli.test.ts",
  "bench/raydium-cli.test.ts",
  "bench/raydium-paper-cli.test.ts",
  // Real program loop: cross-pool rotation context + settlement attribution.
  "bench/rotation-cross-pool.test.ts",
  // Real program loop: live wallet refresh after a scale-in REBALANCE.
  "bench/scale-in-wallet-refresh.test.ts",
  // Real program loop: SOL-denominated daily-drawdown baseline/pause wiring.
  "bench/sol-daily-drawdown.test.ts",
  // Real program loop: stale-mark launch exit + sibling scale-in guards.
  "bench/stale-launch-scalein.test.ts",
  // Real program loop + live System One fetch/gate pacing (mocked transport).
  "bench/systemone-stress-halve-e2e.test.ts",
  "bench/update-gpg.test.ts",
  // Real program loop: mixed latch-driven cycles plus two fixed-window
  // fee-harvest runs (see header comment + in-test note).
  "bench/v08-program-wiring.test.ts",
  "bench/wallet.test.ts",
] as const;

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    setupFiles: ["bench/test-setup.ts"],
    testTimeout: 120000,
    projects: [
      {
        test: {
          name: "unit",
          include: ["bench/**/*.test.ts"],
          exclude: [...INTEGRATION_SUITES],
        },
      },
      {
        test: {
          name: "integration",
          include: [...INTEGRATION_SUITES],
          retry: 1,
        },
      },
    ],
    coverage: {
      provider: "istanbul",
      include: ["engine/**/*.ts"],
      exclude: [
        // GUARD: this list is hand-maintained and silently weakens the coverage
        // gate. Do NOT add new engine files here without an explicit review —
        // ideally a tracked issue — and never as a way to make a failing gate
        // pass. Prefer writing branch-level tests for the module instead.
        "engine/index.ts",
        "engine/types.ts",
        "engine/services.ts",
        // Entrypoint boundary: requires a live engine process. Covered by
        // integration/manual checks rather than the deterministic
        // engine-unit coverage gate.
        "engine/run-engine.ts",
      ],
      reporter: ["text", "json", "html"],
      thresholds: {
        statements: 75,
        // Branches sits lower than the 75% statement/function/line bars
        // deliberately: the large scan-loop modules hold deep conditional
        // logic mocks don't reach, which produces many uncovered branch
        // edges. The gate tolerates that here rather than diluting every
        // other bar — revisit only with branch-level tests.
        branches: 60,
        functions: 75,
        lines: 75,
      },
    },
  },
});
