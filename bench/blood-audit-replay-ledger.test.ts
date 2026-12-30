/**
 * `prism audit-replay` ledger read: the Blood `audit-replay-ledger` subcommand
 * (read-only `bsqlite`) is the primary path behind the calibration report; the
 * TypeScript ledger read is the fallback on kernel outage and the parity
 * oracle.
 *
 * Both paths must produce byte-identical calibration JSON over the committed
 * synthetic ledger fixture.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildAuditReplayOutput } from "../cli/audit-replay.js";
import type { AuditReplayLedgerKernelDeps } from "../engine/blood-audit-replay-ledger-kernel.js";
import {
  LEDGER_FIXTURE_REL,
  auditReplayLedgerParityDiffs,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const FIXTURE = join(ROOT, LEDGER_FIXTURE_REL);
// Resolve the local parity build directly: the shared kernel resolver honors
// PRISM_BLOOD_BIN, which the test setup points at the TA-enter TS shim.
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;

const NOW = 1_700_001_000_000;
const ALL = { dbPath: FIXTURE, days: 30, nowMs: NOW } as const;
const WINDOWED = { dbPath: FIXTURE, days: 0.5, nowMs: NOW } as const;

async function payload(
  options: { readonly dbPath: string; readonly days: number; readonly nowMs: number },
  deps: AuditReplayLedgerKernelDeps,
): Promise<string> {
  const output = await buildAuditReplayOutput({ ...options, kernelDeps: deps });
  // The calibration report is the whole JSON payload the CLI emits.
  return JSON.stringify(output);
}

describe("audit-replay ledger read (TS fallback)", () => {
  it("reads the ledger when the Blood binary is unavailable", async () => {
    // SAFETY: the payload is the test's own JSON.stringify of the CLI output.
    const parsed = JSON.parse(await payload(ALL, { binary: null })) as {
      report: { live: { count: number }; paper: { count: number } };
    };
    expect(parsed.report.live.count).toBeGreaterThan(0);
    expect(parsed.report.paper.count).toBeGreaterThan(0);
  });

  it("falls back when the Blood binary fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-audit-replay-ledger-broken-"));
    try {
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const primary = await payload(ALL, { binary: broken });
      const fallback = await payload(ALL, { binary: null });
      expect(primary).toBe(fallback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falls back when the Blood document is malformed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "blood-audit-replay-ledger-garbage-"));
    try {
      const garbage = join(dir, "garbage-kernel");
      writeFileSync(garbage, '#!/bin/sh\nprintf "not-json" > "$3"\n');
      chmodSync(garbage, 0o755);
      const primary = await payload(ALL, { binary: garbage });
      const fallback = await payload(ALL, { binary: null });
      expect(primary).toBe(fallback);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(bloodBinary === null)("audit-replay ledger read (Blood primary)", () => {
  it("reads byte-identical calibration JSON to the TypeScript read", async () => {
    if (bloodBinary === null) return;
    const before = readFileSync(FIXTURE);
    for (const options of [ALL, WINDOWED]) {
      const blood = await payload(options, { binary: bloodBinary });
      const fallback = await payload(options, { binary: null });
      expect(blood).toBe(fallback);
    }
    expect(readFileSync(FIXTURE).equals(before)).toBe(true);
  });

  it("emits the same audit-replay-ledger document as the TS oracle", () => {
    if (bloodBinary === null) return;
    expect(auditReplayLedgerParityDiffs(bloodBinary, FIXTURE)).toEqual([]);
  });
});
