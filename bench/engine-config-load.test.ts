import { describe, it, expect, beforeEach, afterEach } from "vitest";
import fs from "fs";
import os from "os";
import path from "path";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { loadEngineConfig } from "../engine/config-service.js";

/**
 * Regression guard for the v0.31.0 boot crash: the config graph picked up an
 * async seam (Blood kernel dispatch for the cycle-unit derivations), and the
 * engine loaded it with `Effect.runSync`, so every live start died with
 * "An asynchronous Effect was executed with Effect.runSync". The wallet is set
 * because only a live-shaped config reaches the cycle-knob section that owns
 * the seam — a keyless config aborted earlier and hid the bug.
 */
describe("engine config load", () => {
  let dir: string;
  const saved: Record<string, string | undefined> = {};
  const KEYS = [
    "PRISM_CONFIG_DIR",
    "WALLET_PRIVATE_KEY",
    "PAPER_TRADING",
    "SOLANA_RPC_URL",
    "SQLITE_DB_PATH",
  ];

  beforeEach(() => {
    for (const key of KEYS) saved[key] = process.env[key];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-cfg-load-"));
    process.env.PRISM_CONFIG_DIR = dir;
    process.env.WALLET_PRIVATE_KEY = bs58.encode(Keypair.generate().secretKey);
    process.env.PAPER_TRADING = "false";
    process.env.SOLANA_RPC_URL = "https://api.mainnet-beta.solana.com";
    process.env.SQLITE_DB_PATH = path.join(dir, "prism.db");
  });

  afterEach(() => {
    for (const key of KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("resolves a live-shaped config without an async Effect under runSync", async () => {
    const config = await loadEngineConfig();
    expect(config.walletPrivateKey.length).toBeGreaterThan(0);
    expect(config.paperTrading).toBe(false);
  });

  it("still resolves when the cycle-knob derivations take the kernel path", async () => {
    const config = await loadEngineConfig();
    for (const cycles of [config.trailingStopConfirmCycles, config.oorGracePeriodCycles]) {
      expect(Number.isInteger(cycles)).toBe(true);
      expect(cycles).toBeGreaterThanOrEqual(2);
    }
  });
});
