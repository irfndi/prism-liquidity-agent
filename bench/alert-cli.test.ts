import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { fileURLToPath } from "url";

const CLI = join(fileURLToPath(new URL("..", import.meta.url)), "cli", "index.ts");

let testDirectory: string | null = null;

afterEach(() => {
  if (testDirectory !== null) {
    rmSync(testDirectory, { recursive: true, force: true });
    testDirectory = null;
  }
});

function runCli(args: ReadonlyArray<string>, environment: Readonly<Record<string, string>>) {
  const inherited: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) inherited[key] = value;
  }
  return Bun.spawnSync([process.execPath, CLI, ...args], {
    env: { ...inherited, ...environment },
    stdout: "pipe",
    stderr: "pipe",
  });
}

interface AlertCliJson {
  readonly ok: boolean;
  readonly outcomes: ReadonlyArray<{
    readonly kind: string;
    readonly ok: boolean;
    readonly skipped?: boolean;
    readonly skipReason?: string;
  }>;
}

describe("prism alert test", () => {
  it("reports a severity-filtered test as skipped and not ok", () => {
    testDirectory = mkdtempSync(join(tmpdir(), "prism-alert-cli-test-"));
    const result = runCli(["alert", "test", "--severity", "warning", "--json"], {
      PRISM_CONFIG_DIR: testDirectory,
      PRISM_DATA_DIR: testDirectory,
      ALERT_WEBHOOK_URL: "https://hooks.example/alerts",
      ALERT_MIN_SEVERITY: "critical",
    });
    expect(result.exitCode).toBe(1);
    // SAFETY: the CLI --json output is the known alert test envelope.
    const parsed = JSON.parse(new TextDecoder().decode(result.stdout)) as AlertCliJson;
    expect(parsed.ok).toBe(false);
    expect(parsed.outcomes).toEqual([
      {
        kind: "webhook",
        ok: true,
        skipped: true,
        skipReason: "severity warning below ALERT_MIN_SEVERITY critical",
      },
    ]);
  });
});
