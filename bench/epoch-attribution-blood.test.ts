/**
 * Epoch attribution Blood ledger parity: the `epoch-attribution-ledger`
 * read-only SQLite reader matches the TypeScript fallback, and the
 * `epoch-attribution` frame renderer matches the TypeScript renderer.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { readEpochAttributionReport } from "../cli/forensics.js";
import { renderEpochAttributionReport } from "../engine/config-epoch-attribution.js";
import { bloodFrameText } from "../engine/blood-binary.js";
import {
  epochAttributionLedgerParityDiffs,
  writeEpochAttributionParityFixture,
} from "../scripts/blood/parity-ledger.js";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const LOCAL_BIN = join(ROOT, "native/blood/.out/prism-blood-kernels");
const bloodBinary = existsSync(LOCAL_BIN) ? LOCAL_BIN : null;
const NOW = 1_700_000_600_000;

function withFixture<T>(fn: (dbPath: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "epoch-attribution-blood-"));
  try {
    const dbPath = writeEpochAttributionParityFixture(join(dir, "epoch.sqlite"));
    return fn(dbPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("epoch attribution Blood ledger", () => {
  it("reads the ledger through Blood and matches the TypeScript fallback", () => {
    withFixture((dbPath) => {
      const fallback = readEpochAttributionReport(dbPath, { binary: null }, NOW);
      expect(fallback.deployEpochs).toHaveLength(2);
      expect(fallback.configEpochs).toHaveLength(3);
      expect(fallback.deployEpochs[0]?.closedCount).toBe(3);
      expect(fallback.deployEpochs[0]?.pricedCount).toBe(2);
      expect(fallback.deployEpochs[0]?.netPnlUsd).toBeCloseTo(1.25, 10);
      expect(fallback.configEpochs[0]?.epochId).toBe("c1");
      expect(fallback.configEpochs[2]?.epochId).toBe("c4");
      expect(fallback.configEpochs[2]?.changes).toEqual([
        { key: "CUSTOM_NOTE", from: "[redacted]", to: null },
        { key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" },
      ]);
      expect(JSON.stringify(fallback)).not.toContain("secret-value");
      expect(JSON.stringify(fallback)).not.toContain("sk-aaaaaaaa");

      if (bloodBinary === null) return;
      const kernelled = readEpochAttributionReport(dbPath, { binary: bloodBinary }, NOW);
      expect(JSON.stringify(kernelled)).toBe(JSON.stringify(fallback));
      expect(epochAttributionLedgerParityDiffs(bloodBinary, dbPath)).toEqual([]);
    });
  });

  it("renders the text report through the Blood frame renderer", () => {
    withFixture((dbPath) => {
      const report = readEpochAttributionReport(dbPath, { binary: null }, NOW);
      const expected = renderEpochAttributionReport(report);
      if (bloodBinary === null) return;
      const frame = bloodFrameText(bloodBinary, "epoch-attribution", JSON.stringify(report));
      expect(frame).not.toBeNull();
      expect((frame ?? "").replace(/\n$/, "")).toBe(expected);
    });
  });

  it("falls back to the TypeScript read when the Blood binary fails", () => {
    const dir = mkdtempSync(join(tmpdir(), "epoch-attribution-broken-"));
    try {
      const dbPath = writeEpochAttributionParityFixture(join(dir, "epoch.sqlite"));
      const broken = join(dir, "broken-kernel");
      writeFileSync(broken, "#!/bin/sh\nexit 1\n");
      chmodSync(broken, 0o755);
      const fallback = readEpochAttributionReport(dbPath, { binary: null }, NOW);
      const primary = readEpochAttributionReport(dbPath, { binary: broken }, NOW);
      expect(JSON.stringify(primary)).toBe(JSON.stringify(fallback));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
