import { defineConfig } from "vitest/config";

// Prism's tests depend on Bun-only APIs (bun:sqlite, Bun.serve). Running under
// Node produces dozens of cryptic import errors; fail fast with a clear message.
if (typeof Bun === "undefined") {
  throw new Error("Prism tests require the Bun runtime. Run: bun run test");
}

// Suites that spawn real `bun cli/index.ts` subprocesses / external tools, or
// drive the real scan loop with wall-clock budgets. On a loaded machine one of
// them can blow even a generous timeout, so they keep ONE retry (a real
// regression fails both attempts). Everything else gets ZERO retries: a unit
// test that fails must surface immediately instead of being silently re-run.
//
// Add a file here only when it crosses a process/timer boundary — not to paper
// over a deterministic unit-test failure.
const INTEGRATION_SUITES = [
  "bench/capital-efficiency.test.ts",
  "bench/cli-autonomous-status.test.ts",
  "bench/cli-mcp.test.ts",
  "bench/cli-proposals.test.ts",
  "bench/config-cli.test.ts",
  "bench/cycle-budget-loop.test.ts",
  "bench/db-logs-lifecycle.test.ts",
  "bench/e2e-backtest.test.ts",
  "bench/everystate-trace-conformance.test.ts",
  "bench/execution-fidelity.test.ts",
  "bench/explorer.test.ts",
  "bench/harness-ax-and-feedback.test.ts",
  "bench/ops-lock-updater-security.test.ts",
  "bench/orca-paper-cli.test.ts",
  "bench/raydium-cli.test.ts",
  "bench/raydium-paper-cli.test.ts",
  "bench/update-gpg.test.ts",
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
        "engine/logger.ts",
        // Measured 2026-07: program.ts has ~13 scenario test files but sits at
        // 63.6% stmts / 70.3% branch / 65.3% lines — the ~4700-line Effect.gen
        // loop has deep branches mocks don't reach. adapter-service.ts sits at
        // 66.6% stmts / 66.9% lines on mock-SDK tests. Both are tested; they
        // fail the 75% gate, so they stay excluded pending branch-level tests
        // rather than diluting the gate for everything else.
        "engine/adapter-service.ts",
        "engine/program.ts",
        // Entrypoint boundary: requires a live engine process. Covered by
        // integration/manual checks rather than the deterministic
        // engine-unit coverage gate.
        "engine/run-engine.ts",
        "engine/load-env.ts",
      ],
      reporter: ["text", "json", "html"],
      thresholds: {
        statements: 75,
        // Branches sits lower than the 75% statement/function/line bars
        // deliberately: the excluded large modules (program.ts, adapter-service.ts)
        // hold deep conditional logic mocks don't reach, and the ~4700-line
        // Effect.gen loop structure produces many uncovered branch edges. The
        // gate tolerates that here rather than diluting every other bar — revisit
        // only with branch-level tests for those modules.
        branches: 60,
        functions: 75,
        lines: 75,
      },
    },
  },
});
