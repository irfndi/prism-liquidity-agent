import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import {
  ComputeBudgetInstruction,
  ComputeBudgetProgram,
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { BN } from "@coral-xyz/anchor";
import bs58 from "bs58";
import {
  appendJitoDontFrontAccount,
  JITO_DONTFRONT_PUBKEY,
  selectedPriorityFeeInstruction,
  type PriorityFeeSelection,
} from "../engine/tx-priority.js";
import {
  isNyseEarlyClose,
  isNyseMarketHoliday,
  isUsEquityMarketOpen,
  nyseEarlyCloseKeysForYear,
  nyseHolidayKeysForYear,
} from "../engine/market-hours.js";
import { replayEvaluateRwaMarketHoursGate as evaluateRwaMarketHoursGate } from "../scripts/blood/oracle-replay-ops-market-guards.js";
import {
  applyConfigTomlLayer,
  configTomlPath,
  isSecretConfigKey,
  redactConfigValue,
} from "../engine/config-toml.js";
import { ConfigLive, ConfigService, type AppConfig } from "../engine/config-service.js";
import { AdapterService } from "../engine/services.js";
import { TxUnresolvedError } from "../engine/errors.js";
import { AdapterLive, makeAdapterLive, type MeteoraDlmmClient } from "../engine/adapter-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { runProfileInstall } from "../cli/config.js";
import { asOwner, defaultAppConfig, mockFetch } from "./helpers.js";
import { unsupportedDlmmMethods } from "./dlmm-test-double.js";

// ─── Pure hard-capped priority fees ──────────────────────────────────────────

const MAX_PRIORITY_FEE_LAMPORTS = 100_000;

function feeSelection(overrides: Partial<PriorityFeeSelection> = {}): PriorityFeeSelection {
  return {
    dynamicMicroLamports: null,
    microLamports: 0,
    exitMicroLamports: 0,
    maxFeeLamports: MAX_PRIORITY_FEE_LAMPORTS,
    ...overrides,
  };
}

/** Decoded price of the one instruction the shared selector returns. */
async function selectedPrice(
  computeUnitLimit: number,
  overrides: Partial<PriorityFeeSelection> = {},
): Promise<number | null> {
  const instruction = await selectedPriorityFeeInstruction(
    computeUnitLimit,
    feeSelection(overrides),
  );
  if (instruction === undefined) return null;
  return Number(ComputeBudgetInstruction.decodeSetComputeUnitPrice(instruction).microLamports);
}

describe("tx-priority hard-capped priority fees", () => {
  it("adds no instruction when priority fees are disabled (default inert)", async () => {
    expect(await selectedPriorityFeeInstruction(200_000, feeSelection())).toBeUndefined();
    expect(
      await selectedPriorityFeeInstruction(
        200_000,
        feeSelection({ isExit: true, exitMicroLamports: 0 }),
      ),
    ).toBeUndefined();
  });

  it("clamps an absurdly huge microLamports request to the hard lamport cap", async () => {
    const computeUnitLimit = 200_000;
    const price = await selectedPrice(computeUnitLimit, {
      microLamports: Number.MAX_SAFE_INTEGER,
    });
    expect(price).not.toBeNull();
    expect(price!).toBeGreaterThan(0);
    expect((computeUnitLimit * price!) / 1_000_000).toBeLessThanOrEqual(MAX_PRIORITY_FEE_LAMPORTS);
    // 100000 lamports * 1e6 / 200000 CU = 500000 micro-lamports/CU.
    expect(price).toBe(500_000);
  });

  it("uses exitMicroLamports for exits and falls back to the general price otherwise", async () => {
    expect(await selectedPrice(100_000, { isExit: true, exitMicroLamports: 50_000 })).toBe(50_000);
    expect(await selectedPrice(100_000, { isExit: false, exitMicroLamports: 50_000 })).toBeNull();
    expect(
      await selectedPrice(100_000, { isExit: true, exitMicroLamports: 0, microLamports: 25_000 }),
    ).toBe(25_000);
  });

  it("never exceeds maxFeeLamports for arbitrary inputs (fast-check)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 1_400_000 }),
        fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }),
        fc.integer({ min: 1, max: 1_000_000_000 }),
        async (computeUnitLimit, microLamports, maxFeeLamports) => {
          const price = await selectedPrice(computeUnitLimit, { microLamports, maxFeeLamports });
          if (microLamports === 0) {
            expect(price).toBeNull();
            return;
          }
          const maxAllowed = Math.floor((maxFeeLamports * 1_000_000) / computeUnitLimit);
          if (maxAllowed === 0) {
            expect(price).toBe(0);
            return;
          }
          expect(price).not.toBeNull();
          expect(price!).toBeGreaterThan(0);
          expect(price!).toBeLessThanOrEqual(microLamports);
          expect((computeUnitLimit * price!) / 1_000_000).toBeLessThanOrEqual(maxFeeLamports);
        },
      ),
      { numRuns: 500 },
    );
  });
});

// ─── Jito dontfront marker ────────────────────────────────────────────────────

describe("appendJitoDontFrontAccount", () => {
  it("appends the read-only non-signer marker once without mutating the input", () => {
    const base = new TransactionInstruction({
      keys: [{ pubkey: Keypair.generate().publicKey, isSigner: true, isWritable: true }],
      programId: PublicKey.default,
      data: Buffer.from([7]),
    });
    const originalKeys = [...base.keys];
    const guarded = appendJitoDontFrontAccount(base, true);
    expect(guarded).not.toBe(base);
    expect(base.keys).toEqual(originalKeys);
    expect(guarded.keys).toHaveLength(2);
    const marker = guarded.keys[1]!;
    expect(marker.pubkey.equals(JITO_DONTFRONT_PUBKEY)).toBe(true);
    expect(marker.isSigner).toBe(false);
    expect(marker.isWritable).toBe(false);
    // Idempotent: calling again never duplicates the marker.
    const again = appendJitoDontFrontAccount(guarded, true);
    expect(again.keys).toHaveLength(2);
    // Disabled returns the original instruction untouched.
    expect(appendJitoDontFrontAccount(base, false)).toBe(base);
  });
});

// ─── SOLANA_SEND_TX_RPC_URL secret hygiene ───────────────────────────────────

describe("SOLANA_SEND_TX_RPC_URL secret hygiene", () => {
  const originalLogsDir = process.env.PRISM_LOGS_DIR;
  const originalSendUrl = process.env.SOLANA_SEND_TX_RPC_URL;

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (originalLogsDir === undefined) delete process.env.PRISM_LOGS_DIR;
    else process.env.PRISM_LOGS_DIR = originalLogsDir;
    if (originalSendUrl === undefined) delete process.env.SOLANA_SEND_TX_RPC_URL;
    else process.env.SOLANA_SEND_TX_RPC_URL = originalSendUrl;
  });

  it("is treated as a secret URL and refused from config.toml", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-send-rpc-toml-"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const url = "https://private-send.example/rpc?token=super-secret-token";
      fs.writeFileSync(
        configTomlPath(dir),
        `SOLANA_SEND_TX_RPC_URL = "${url}"\nSCAN_INTERVAL_MS = 12345\n`,
        "utf8",
      );
      expect(isSecretConfigKey("SOLANA_SEND_TX_RPC_URL")).toBe(true);
      expect(redactConfigValue("SOLANA_SEND_TX_RPC_URL", url)).toBe("***");
      const env: Record<string, string | undefined> = {};
      const applied = applyConfigTomlLayer(dir, env);
      expect(applied).toEqual(["SCAN_INTERVAL_MS"]);
      expect(env.SOLANA_SEND_TX_RPC_URL).toBeUndefined();
      expect(warn.mock.calls.map(([line]) => String(line)).join("\n")).toContain(
        "SOLANA_SEND_TX_RPC_URL",
      );
    } finally {
      warn.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is refused by prism config profile (cli/config.ts)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-send-rpc-profile-"));
    try {
      const configDir = path.join(dir, "cfg");
      fs.mkdirSync(configDir, { recursive: true });
      const src = path.join(dir, "send-rpc.toml");
      fs.writeFileSync(
        src,
        'SOLANA_SEND_TX_RPC_URL = "https://private-send.example/rpc"\n',
        "utf8",
      );
      const result = runProfileInstall(src, { configDir, envPath: path.join(configDir, ".env") });
      expect(result.ok).toBe(false);
      expect(result.messages.join("\n")).toContain("SOLANA_SEND_TX_RPC_URL");
      expect(result.messages.join("\n")).toContain("Refusing profile");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("redacts the configured URL from logger echo and audit trail", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "prism-send-rpc-logger-"));
    const secretUrl = "https://private-send.example/api/v1/transactions/secret-token-12345";
    process.env.SOLANA_SEND_TX_RPC_URL = secretUrl;
    process.env.PRISM_LOGS_DIR = dir;
    const consoleSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    try {
      vi.resetModules();
      const { createLogger } = await import("../engine/logger.js");
      const logger = createLogger("test");
      logger.info(`submit via ${secretUrl}`, { endpoint: secretUrl });
      const echoed = consoleSpy.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(echoed).not.toContain("secret-token-12345");
      expect(echoed).not.toContain(secretUrl);
      expect(echoed).toContain("[REDACTED]");

      const trailPath = path.join(dir, "audit-trail.jsonl");
      let content = "";
      for (let attempt = 0; attempt < 50 && content.length === 0; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 10));
        if (fs.existsSync(trailPath)) content = fs.readFileSync(trailPath, "utf8");
      }
      expect(content).not.toContain("secret-token-12345");
      expect(content).toContain("[REDACTED]");
    } finally {
      vi.resetModules();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loads the new execution-protection config with inert defaults and overrides", async () => {
    const loadConfig = () =>
      Effect.runPromise(
        Effect.provide(
          Effect.gen(function* () {
            return yield* ConfigService;
          }),
          ConfigLive,
          { local: true },
        ),
      );

    vi.stubEnv("SOLANA_SEND_TX_RPC_URL", "");
    vi.stubEnv("PRIORITY_FEE_MICRO_LAMPORTS", "");
    vi.stubEnv("EXIT_PRIORITY_FEE_MICRO_LAMPORTS", "");
    vi.stubEnv("MAX_PRIORITY_FEE_LAMPORTS", "");
    vi.stubEnv("JITO_DONTFRONT_ENABLED", "");
    vi.stubEnv("RWA_MARKET_HOURS_GUARD_ENABLED", "");
    vi.stubEnv("RWA_MINTS", "");
    vi.stubEnv("RWA_PRE_CLOSE_BUFFER_MINUTES", "");
    const defaults = await loadConfig();
    expect(defaults.solanaSendTxRpcUrl).toBe("");
    expect(defaults.priorityFeeMicroLamports).toBe(0);
    expect(defaults.exitPriorityFeeMicroLamports).toBe(0);
    expect(defaults.maxPriorityFeeLamports).toBe(100_000);
    expect(defaults.jitoDontFrontEnabled).toBe(false);
    expect(defaults.rwaMarketHoursGuardEnabled).toBe(false);
    expect(defaults.rwaMints?.size).toBe(0);
    expect(defaults.rwaPreCloseBufferMinutes).toBe(15);

    const rwaMint = Keypair.generate().publicKey.toBase58();
    vi.stubEnv("SOLANA_SEND_TX_RPC_URL", "https://private-send.example/rpc");
    vi.stubEnv("PRIORITY_FEE_MICRO_LAMPORTS", "25000");
    vi.stubEnv("EXIT_PRIORITY_FEE_MICRO_LAMPORTS", "50000");
    vi.stubEnv("MAX_PRIORITY_FEE_LAMPORTS", "250000");
    vi.stubEnv("JITO_DONTFRONT_ENABLED", "true");
    vi.stubEnv("RWA_MARKET_HOURS_GUARD_ENABLED", "true");
    vi.stubEnv("RWA_MINTS", rwaMint);
    vi.stubEnv("RWA_PRE_CLOSE_BUFFER_MINUTES", "20");
    const configured = await loadConfig();
    expect(configured.solanaSendTxRpcUrl).toBe("https://private-send.example/rpc");
    expect(configured.priorityFeeMicroLamports).toBe(25_000);
    expect(configured.exitPriorityFeeMicroLamports).toBe(50_000);
    expect(configured.maxPriorityFeeLamports).toBe(250_000);
    expect(configured.jitoDontFrontEnabled).toBe(true);
    expect(configured.rwaMarketHoursGuardEnabled).toBe(true);
    expect(configured.rwaMints?.has(rwaMint)).toBe(true);
    expect(configured.rwaPreCloseBufferMinutes).toBe(20);
  });
});

// ─── RWA / US-equity market-hours guard ──────────────────────────────────────

describe("market-hours guard", () => {
  it("handles weekdays, weekends, EDT/EST DST transitions, and the pre-close buffer", () => {
    // Winter EST (UTC-5): Thu 2026-01-15.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 14, 29))).toBe(false); // 09:29 EST pre-market
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 14, 30))).toBe(true); // 09:30 EST open
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 20, 44))).toBe(true); // 15:44 EST
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 20, 45))).toBe(false); // 15:45 EST inside 15m buffer
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 20, 45), 0)).toBe(true); // buffer disabled
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 21, 0), 0)).toBe(false); // 16:00 EST close

    // Summer EDT (UTC-4): Wed 2026-07-15.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 6, 15, 13, 29))).toBe(false); // 09:29 EDT pre-market
    expect(isUsEquityMarketOpen(Date.UTC(2026, 6, 15, 13, 30))).toBe(true); // 09:30 EDT open
    expect(isUsEquityMarketOpen(Date.UTC(2026, 6, 15, 19, 44))).toBe(true); // 15:44 EDT
    expect(isUsEquityMarketOpen(Date.UTC(2026, 6, 15, 19, 45))).toBe(false); // 15:45 EDT buffer
    expect(isUsEquityMarketOpen(Date.UTC(2026, 6, 15, 20, 0), 0)).toBe(false); // 16:00 EDT close

    // DST transitions: Monday after spring-forward (EDT) and fall-back (EST).
    expect(isUsEquityMarketOpen(Date.UTC(2026, 2, 9, 13, 30))).toBe(true); // 09:30 EDT after 2026-03-08
    expect(isUsEquityMarketOpen(Date.UTC(2026, 2, 9, 13, 29))).toBe(false);
    expect(isUsEquityMarketOpen(Date.UTC(2026, 10, 2, 14, 30))).toBe(true); // 09:30 EST after 2026-11-01
    expect(isUsEquityMarketOpen(Date.UTC(2026, 10, 2, 14, 29))).toBe(false);

    // Weekends are always closed.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 17, 15, 0))).toBe(false); // Saturday 10:00 EST
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 18, 15, 0))).toBe(false); // Sunday 10:00 EST

    // Custom pre-close buffer.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 20, 29), 30)).toBe(true); // 15:29 EST
    expect(isUsEquityMarketOpen(Date.UTC(2026, 0, 15, 20, 30), 30)).toBe(false); // 15:30 EST (30m buffer)
  });

  it("computes the NYSE full-day calendar algorithmically for arbitrary years", () => {
    expect(nyseHolidayKeysForYear(2026)).toEqual([
      "2026-01-01",
      "2026-01-19",
      "2026-02-16",
      "2026-04-03",
      "2026-05-25",
      "2026-06-19",
      "2026-07-03",
      "2026-09-07",
      "2026-11-26",
      "2026-12-25",
    ]);
    expect(nyseHolidayKeysForYear(2027)).toEqual([
      "2027-01-01",
      "2027-01-18",
      "2027-02-15",
      "2027-03-26",
      "2027-05-31",
      "2027-06-18",
      "2027-07-05",
      "2027-09-06",
      "2027-11-25",
      "2027-12-24",
    ]);
    expect(nyseHolidayKeysForYear(2028)).toEqual([
      "2028-01-17",
      "2028-02-21",
      "2028-04-14",
      "2028-05-29",
      "2028-06-19",
      "2028-07-04",
      "2028-09-04",
      "2028-11-23",
      "2028-12-25",
    ]);
    // Beyond the retired 2026-2028 table: observed weekend rules, Good Friday,
    // and the Saturday New Year's Day exception all keep computing.
    expect(nyseHolidayKeysForYear(2029)).toEqual([
      "2029-01-01",
      "2029-01-15",
      "2029-02-19",
      "2029-03-30",
      "2029-05-28",
      "2029-06-19",
      "2029-07-04",
      "2029-09-03",
      "2029-11-22",
      "2029-12-25",
    ]);
    // Jan 1 2033 is a Saturday: NYSE does NOT observe Friday 2032-12-31.
    expect(nyseHolidayKeysForYear(2033)).not.toContain("2032-12-31");
    expect(nyseHolidayKeysForYear(2033)).not.toContain("2033-01-01");
    // Jan 1 2034 is a Sunday: observed Monday Jan 2.
    expect(nyseHolidayKeysForYear(2034)).toContain("2034-01-02");
    // Juneteenth became an NYSE holiday in 2022.
    expect(nyseHolidayKeysForYear(2021)).not.toContain("2021-06-18");
  });

  it("keeps the algorithmic holiday predicate consistent at midday ET", () => {
    for (const date of nyseHolidayKeysForYear(2026)) {
      const [yearText, monthText, dayText] = date.split("-");
      const middayUtc = Date.UTC(Number(yearText), Number(monthText) - 1, Number(dayText), 15, 0); // 10:00/11:00 ET
      expect(isNyseMarketHoliday(middayUtc), date).toBe(true);
      expect(isUsEquityMarketOpen(middayUtc), date).toBe(false);
    }
    // Unit-test the holiday predicate independently of the weekday guard.
    expect(isNyseMarketHoliday(Date.UTC(2027, 11, 31, 15, 0))).toBe(false);
    expect(isUsEquityMarketOpen(Date.UTC(2027, 11, 31, 15, 0))).toBe(true);
    expect(isNyseMarketHoliday(Date.UTC(2026, 3, 3, 15, 0))).toBe(true); // Good Friday
    expect(isNyseMarketHoliday(Date.UTC(2026, 3, 6, 15, 0))).toBe(false); // Easter Monday trades
    // 2029-01-01 is the example from the review: a Monday NYSE closure.
    expect(isNyseMarketHoliday(Date.UTC(2029, 0, 1, 15, 0))).toBe(true);
    expect(isUsEquityMarketOpen(Date.UTC(2029, 0, 1, 15, 0))).toBe(false);
    // A regular session around the holidays stays open.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 3, 2, 15, 0))).toBe(true); // Thu before Good Friday
    expect(isUsEquityMarketOpen(Date.UTC(2027, 6, 6, 15, 0))).toBe(true); // Tue after observed July 4
    expect(isUsEquityMarketOpen(Date.UTC(2028, 6, 5, 15, 0))).toBe(true); // Wed before July 4
  });

  it("computes NYSE 13:00 ET early closes algorithmically for arbitrary years", () => {
    expect(nyseEarlyCloseKeysForYear(2026)).toEqual(["2026-11-27", "2026-12-24"]);
    expect(nyseEarlyCloseKeysForYear(2027)).toEqual(["2027-11-26"]);
    expect(nyseEarlyCloseKeysForYear(2028)).toEqual(["2028-07-03", "2028-11-24"]);
    // 2029: July 3 (Jul 4 Tue), Black Friday, and Christmas Eve (Christmas Tue).
    expect(nyseEarlyCloseKeysForYear(2029)).toEqual(["2029-07-03", "2029-11-23", "2029-12-24"]);
    // 2032: Jul 4 is a Sunday (observed Monday) and Christmas is a Saturday, so
    // Dec 24 is a FULL closure, never a half-day.
    expect(nyseEarlyCloseKeysForYear(2032)).not.toContain("2032-07-03");
    expect(nyseEarlyCloseKeysForYear(2032)).not.toContain("2032-12-24");
    expect(nyseHolidayKeysForYear(2032)).toContain("2032-12-24");
    expect(nyseEarlyCloseKeysForYear(2031)).toContain("2031-12-24");

    for (const date of nyseEarlyCloseKeysForYear(2026)) {
      const [yearText, monthText, dayText] = date.split("-");
      const month = Number(monthText);
      // 13:00 ET is UTC-5 in Nov/Dec and UTC-4 in July.
      const utcHour = month === 7 ? 17 : 18;
      const atClose = Date.UTC(Number(yearText), month - 1, Number(dayText), utcHour, 0);
      expect(isNyseEarlyClose(atClose), date).toBe(true);
      expect(isNyseMarketHoliday(atClose), date).toBe(false);
      expect(isUsEquityMarketOpen(atClose, 0), date).toBe(false);
      expect(isUsEquityMarketOpen(atClose - 60_000, 0), date).toBe(true); // 12:59 ET
    }

    // Default 15-minute buffer stops new exposure at 12:45 ET on a half-day.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 10, 27, 17, 44))).toBe(true); // 12:44 EST
    expect(isUsEquityMarketOpen(Date.UTC(2026, 10, 27, 17, 45))).toBe(false); // 12:45 EST
    // The same wall-clock time is still open on a regular Friday.
    expect(isUsEquityMarketOpen(Date.UTC(2026, 10, 20, 19, 0))).toBe(true); // 14:00 EST
    expect(isNyseEarlyClose(Date.UTC(2026, 10, 20, 19, 0))).toBe(false);
  });

  it("evaluates the pool gate inertly unless enabled and the pool holds an RWA mint", () => {
    const openNow = Date.UTC(2026, 0, 15, 15, 0); // 10:00 EST
    const closedNow = Date.UTC(2026, 0, 17, 15, 0); // Saturday
    const rwaMint = Keypair.generate().publicKey.toBase58();
    const otherMint = Keypair.generate().publicKey.toBase58();
    const base = {
      nowMs: closedNow,
      tokenXMint: rwaMint,
      tokenYMint: otherMint,
      rwaMints: new Set([rwaMint]),
      preCloseBufferMinutes: 15,
    };
    expect(evaluateRwaMarketHoursGate({ ...base, enabled: false, hasOpenPosition: true })).toEqual({
      blockEnter: false,
      recommendExit: false,
      reason: "guard_disabled",
    });
    expect(
      evaluateRwaMarketHoursGate({
        ...base,
        enabled: true,
        tokenXMint: otherMint,
        tokenYMint: Keypair.generate().publicKey.toBase58(),
        hasOpenPosition: true,
      }),
    ).toEqual({ blockEnter: false, recommendExit: false, reason: "not_rwa_pool" });
    expect(
      evaluateRwaMarketHoursGate({ ...base, enabled: true, nowMs: openNow, hasOpenPosition: true }),
    ).toEqual({ blockEnter: false, recommendExit: false, reason: "us_equity_market_open" });
    expect(
      evaluateRwaMarketHoursGate({ ...base, enabled: true, hasOpenPosition: false }),
    ).toMatchObject({ blockEnter: true, recommendExit: false });
    expect(
      evaluateRwaMarketHoursGate({ ...base, enabled: true, hasOpenPosition: true }),
    ).toMatchObject({ blockEnter: true, recommendExit: true });
  });
});

// ─── Adapter tx routing + priority/jito wiring ───────────────────────────────

const WALLET = Keypair.generate();
const WALLET_PRIVATE_KEY = bs58.encode(WALLET.secretKey);
const POOL_ADDRESS = Keypair.generate().publicKey.toBase58();
const POSITION_ADDRESS = Keypair.generate().publicKey.toBase58();
const BLOCKHASH = bs58.encode(new Uint8Array(32).fill(7));

function adapterConfig(overrides: Partial<AppConfig> = {}): Partial<AppConfig> {
  return {
    walletPrivateKey: WALLET_PRIVATE_KEY,
    solanaRpcUrl: "https://read.example.com",
    solanaRpcFallbackUrl: "",
    rpcMinIntervalMs: 0,
    sqliteDbPath: ":memory:",
    autoUpdate: false,
    paperTrading: false,
    ...overrides,
  };
}

function makeSwapLayer(
  overrides: Partial<AppConfig> = {},
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(ConfigService, defaultAppConfig(adapterConfig(overrides)));
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture provides every service required by AdapterLive.
  return Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function makeExitLayer(
  dlmm: MeteoraDlmmClient,
  overrides: Partial<AppConfig> = {},
): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(ConfigService, defaultAppConfig(adapterConfig(overrides)));
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  // SAFETY: This test fixture provides every service required by makeAdapterLive.
  return Layer.provide(
    makeAdapterLive(async () => dlmm),
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  ) as Layer.Layer<AdapterService, never, never>;
}

function makeDummyIx(): TransactionInstruction {
  // An opaque aggregator-shaped instruction: the swap verifier allows the
  // Jupiter program at the top level (SystemProgram's id would decode as a
  // malformed system instruction and correctly fail closed).
  return new TransactionInstruction({
    keys: [],
    programId: new PublicKey("JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4"),
    data: Buffer.from([1]),
  });
}

function jupiterQuoteJson(inputMint: string, outputMint: string, amountAtomic: bigint) {
  return {
    inputMint,
    outputMint,
    inAmount: amountAtomic.toString(),
    outAmount: "990000",
    otherAmountThreshold: "980000",
    slippageBps: 50,
    priceImpactPct: "0.001",
    routePlan: [
      {
        swapInfo: {
          inputMint,
          outputMint,
          inAmount: amountAtomic.toString(),
          outAmount: "990000",
        },
        percent: 100,
      },
    ],
  };
}

function makeLegacySwapFixture(instructions: TransactionInstruction[]): string {
  return new Transaction({
    feePayer: WALLET.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
  })
    .add(...instructions)
    .serialize({ requireAllSignatures: false, verifySignatures: false })
    .toString("base64");
}

function makeVersionedSwapFixture(instructions: TransactionInstruction[]): string {
  const message = new TransactionMessage({
    payerKey: WALLET.publicKey,
    recentBlockhash: "11111111111111111111111111111111",
    instructions,
  }).compileToV0Message();
  return Buffer.from(new VersionedTransaction(message).serialize()).toString("base64");
}

function mockJupiterSwap(swapTransactionBase64: string): () => void {
  return mockFetch(async (url: string | URL | Request) => {
    // SAFETY: The value is intentionally opaque at this boundary and validated by the enclosing mock.
    const u = String(url as unknown);
    if (u.includes("/swap/v1/quote")) {
      return new Response(JSON.stringify(jupiterQuoteJson(USDC_MINT, SOL_MINT, 1_000_000n)), {
        status: 200,
      });
    }
    if (u.includes("/swap/v1/swap")) {
      return new Response(JSON.stringify({ swapTransaction: swapTransactionBase64 }), {
        status: 200,
      });
    }
    return new Response("unexpected", { status: 500 });
  });
}

function runSwap(layer: Layer.Layer<AdapterService, never, never>): Promise<string> {
  return Effect.runPromise(
    Effect.gen(function* () {
      const adapter = yield* AdapterService;
      return yield* adapter.swapUSDCForToken(SOL_MINT, 1_000_000n);
    }).pipe(Effect.provide(layer)),
  );
}

function mockSwapRpc(onSend?: (rawTransaction: Uint8Array) => void): void {
  vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
    asOwner<never>({
      context: { slot: 1 },
      value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
    }),
  );
  vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
    asOwner<never>({
      context: { slot: 1 },
      value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
    }),
  );
  vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
    this: Connection,
    rawTransaction: Parameters<Connection["sendRawTransaction"]>[0],
  ) {
    if (onSend) {
      const bytes =
        rawTransaction instanceof Uint8Array ? rawTransaction : Uint8Array.from(rawTransaction);
      onSend(bytes);
    }
    return Promise.resolve("mock-sig");
  });
}

/** True when a typed `TxUnresolvedError` sits anywhere in the cause chain. */
function isTxUnresolvedInCauseChain(err: Error): boolean {
  let current: Error | undefined = err;
  while (current !== undefined) {
    if (current instanceof TxUnresolvedError) return true;
    current = current.cause instanceof Error ? current.cause : undefined;
  }
  return false;
}

function priceInstructionFromLegacy(tx: Transaction): TransactionInstruction | undefined {
  return tx.instructions.find(
    (instruction) =>
      instruction.programId.equals(ComputeBudgetProgram.programId) &&
      instruction.data.length === 9 &&
      instruction.data[0] === 3,
  );
}

function decodedPrice(instruction: TransactionInstruction): number {
  return Number(ComputeBudgetInstruction.decodeSetComputeUnitPrice(instruction).microLamports);
}

describe("adapter tx-submission routing + capped priority/Jito wiring", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("routes sendRawTransaction to SOLANA_SEND_TX_RPC_URL while reads stay on the read RPC", async () => {
    const restoreFetch = mockJupiterSwap(makeLegacySwapFixture([makeDummyIx()]));
    const sendEndpoints: string[] = [];
    const readEndpoints: string[] = [];
    vi.spyOn(Connection.prototype, "simulateTransaction").mockImplementation(function (
      this: Connection,
    ) {
      readEndpoints.push(this.rpcEndpoint);
      return Promise.resolve(
        asOwner<never>({
          context: { slot: 1 },
          value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
        }),
      );
    });
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockImplementation(function (
      this: Connection,
    ) {
      readEndpoints.push(this.rpcEndpoint);
      return Promise.resolve(
        asOwner<never>({
          context: { slot: 1 },
          value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
        }),
      );
    });
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
      this: Connection,
    ) {
      sendEndpoints.push(this.rpcEndpoint);
      return Promise.resolve("mock-sig");
    });
    try {
      const sig = await runSwap(
        makeSwapLayer({ solanaSendTxRpcUrl: "https://private-send.example/rpc" }),
      );
      expect(sig).toBe("mock-sig");
      expect(sendEndpoints).toEqual(["https://private-send.example/rpc"]);
      expect(readEndpoints.length).toBeGreaterThan(0);
      expect(new Set(readEndpoints)).toEqual(new Set(["https://read.example.com"]));
    } finally {
      restoreFetch();
    }
  });

  it("keeps a send UNRESOLVED when a later provider refuses after an ambiguous attempt", async () => {
    // Regression (discussion r4990058665): the ambiguity checks classified only
    // the FINAL send error. Endpoint A could receive the bytes and lose the
    // response, then endpoint B answers with a definite preflight refusal — B's
    // error proves only that B never submitted, so the swap must stay
    // unresolved (never a retryable "not sent"), and the read pool must not be
    // handed the bytes a provider already refused.
    const restoreFetch = mockJupiterSwap(makeLegacySwapFixture([makeDummyIx()]));
    const sendEndpoints: string[] = [];
    const readSends: string[] = [];
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asOwner<never>({
        context: { slot: 1 },
        value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
      this: Connection,
    ) {
      const endpoint = this.rpcEndpoint;
      if (endpoint === "https://send-a.example/rpc") {
        sendEndpoints.push(endpoint);
        throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
      }
      if (endpoint === "https://send-b.example/rpc") {
        sendEndpoints.push(endpoint);
        throw new Error("Transaction simulation failed: custom program error 0x1");
      }
      readSends.push(endpoint);
      return Promise.resolve("read-pool-sig");
    });
    try {
      const failure = await runSwap(
        makeSwapLayer({
          solanaSendTxRpcUrl: "https://send-a.example/rpc,https://send-b.example/rpc",
        }),
      ).then(
        () => null,
        (err: Error) => err,
      );
      expect(sendEndpoints).toEqual(["https://send-a.example/rpc", "https://send-b.example/rpc"]);
      expect(readSends).toHaveLength(0);
      // The outer adapter wrapper carries the typed unresolved outcome in its
      // cause chain; the MESSAGE must be the ambiguity notice, never B's
      // refusal text (which would read as a definite non-send).
      expect(failure).toBeInstanceOf(Error);
      if (failure === null) throw new Error("expected the send to fail");
      expect(failure.message).toContain("send response lost");
      expect(isTxUnresolvedInCauseChain(failure)).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("falls back to the read RPC pool for sends when SOLANA_SEND_TX_RPC_URL is unset", async () => {
    const restoreFetch = mockJupiterSwap(makeLegacySwapFixture([makeDummyIx()]));
    const sendEndpoints: string[] = [];
    vi.spyOn(Connection.prototype, "simulateTransaction").mockResolvedValue(
      asOwner<never>({
        context: { slot: 1 },
        value: { err: null, logs: [], unitsConsumed: 1, innerInstructions: [] },
      }),
    );
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asOwner<never>({
        context: { slot: 1 },
        value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
      this: Connection,
    ) {
      sendEndpoints.push(this.rpcEndpoint);
      return Promise.resolve("mock-sig");
    });
    try {
      await runSwap(makeSwapLayer({ solanaSendTxRpcUrl: "" }));
      expect(sendEndpoints).toEqual(["https://read.example.com"]);
    } finally {
      restoreFetch();
    }
  });

  it("adds zero instructions to swaps by default (100% inert)", async () => {
    const fixtureInstructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      makeDummyIx(),
    ];
    const restoreFetch = mockJupiterSwap(makeLegacySwapFixture(fixtureInstructions));
    let sentRaw: Uint8Array | null = null;
    mockSwapRpc((raw) => {
      sentRaw = raw;
    });
    try {
      await runSwap(makeSwapLayer());
      expect(sentRaw).not.toBeNull();
      const sent = Transaction.from(sentRaw!);
      expect(sent.instructions).toHaveLength(fixtureInstructions.length);
      expect(priceInstructionFromLegacy(sent)).toBeUndefined();
      expect(
        sent.instructions.some((instruction) =>
          instruction.keys.some((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY)),
        ),
      ).toBe(false);
    } finally {
      restoreFetch();
    }
  });

  it("adds a capped priority fee and Jito marker to legacy swaps when configured", async () => {
    const fixtureInstructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      makeDummyIx(),
    ];
    const restoreFetch = mockJupiterSwap(makeLegacySwapFixture(fixtureInstructions));
    let sentRaw: Uint8Array | null = null;
    mockSwapRpc((raw) => {
      sentRaw = raw;
    });
    try {
      await runSwap(
        makeSwapLayer({
          priorityFeeMicroLamports: 1_000_000,
          maxPriorityFeeLamports: 100_000,
          jitoDontFrontEnabled: true,
        }),
      );
      expect(sentRaw).not.toBeNull();
      const sent = Transaction.from(sentRaw!);
      const priceIx = priceInstructionFromLegacy(sent);
      expect(priceIx).toBeDefined();
      const price = decodedPrice(priceIx!);
      expect(price).toBe(500_000); // capped at 100000 lamports over 200000 CU
      expect((200_000 * price) / 1_000_000).toBeLessThanOrEqual(100_000);
      const priceCount = sent.instructions.filter(
        (instruction) =>
          instruction.programId.equals(ComputeBudgetProgram.programId) &&
          instruction.data.length === 9 &&
          instruction.data[0] === 3,
      ).length;
      expect(priceCount).toBe(1);
      const nonCompute = sent.instructions.filter(
        (instruction) => !instruction.programId.equals(ComputeBudgetProgram.programId),
      );
      const markerKey = nonCompute
        .flatMap((instruction) => instruction.keys)
        .find((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY));
      expect(markerKey).toBeDefined();
      expect(markerKey?.isSigner).toBe(false);
      expect(markerKey?.isWritable).toBe(false);
    } finally {
      restoreFetch();
    }
  });

  it("adds a capped priority fee and Jito marker to versioned swaps when configured", async () => {
    const fixtureInstructions = [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      makeDummyIx(),
    ];
    const restoreFetch = mockJupiterSwap(makeVersionedSwapFixture(fixtureInstructions));
    let sentRaw: Uint8Array | null = null;
    mockSwapRpc((raw) => {
      sentRaw = raw;
    });
    try {
      await runSwap(
        makeSwapLayer({
          priorityFeeMicroLamports: 1_000_000,
          maxPriorityFeeLamports: 100_000,
          jitoDontFrontEnabled: true,
        }),
      );
      expect(sentRaw).not.toBeNull();
      const sent = VersionedTransaction.deserialize(sentRaw!);
      const message = sent.message;
      if (!("compiledInstructions" in message) || !("staticAccountKeys" in message)) {
        expect.fail("expected a compiled versioned message");
      }
      const computeBudgetIndex = message.staticAccountKeys.findIndex((key) =>
        key.equals(ComputeBudgetProgram.programId),
      );
      expect(computeBudgetIndex).toBeGreaterThanOrEqual(0);
      const jitoIndex = message.staticAccountKeys.findIndex((key) =>
        key.equals(JITO_DONTFRONT_PUBKEY),
      );
      expect(jitoIndex).toBeGreaterThanOrEqual(0);
      expect(message.isAccountSigner(jitoIndex)).toBe(false);
      expect(message.isAccountWritable(jitoIndex)).toBe(false);
      const priceCompiled = message.compiledInstructions.find(
        (instruction) =>
          instruction.programIdIndex === computeBudgetIndex &&
          instruction.data.length === 9 &&
          instruction.data[0] === 3,
      );
      expect(priceCompiled).toBeDefined();
      const priceIx = new TransactionInstruction({
        programId: ComputeBudgetProgram.programId,
        keys: [],
        data: Buffer.from(priceCompiled!.data),
      });
      const price = decodedPrice(priceIx);
      expect(price).toBe(500_000);
      expect(
        message.compiledInstructions.some((instruction) =>
          instruction.accountKeyIndexes.includes(jitoIndex),
        ),
      ).toBe(true);
    } finally {
      restoreFetch();
    }
  });

  it("applies the exit priority fee override + Jito marker to exit close transactions", async () => {
    const closeTx = new Transaction().add(
      ComputeBudgetProgram.setComputeUnitLimit({ units: 100_000 }),
      makeDummyIx(),
    );
    const positionData = {
      totalXAmount: "0",
      totalYAmount: "0",
      totalXAmountExcludeTransferFee: new BN(0),
      totalYAmountExcludeTransferFee: new BN(0),
      lowerBinId: 1,
      upperBinId: 2,
      feeX: new BN(0),
      feeY: new BN(0),
      feeXExcludeTransferFee: new BN(0),
      feeYExcludeTransferFee: new BN(0),
      rewardOne: new BN(0),
      rewardTwo: new BN(0),
      rewardOneExcludeTransferFee: new BN(0),
      rewardTwoExcludeTransferFee: new BN(0),
      lastUpdatedAt: 0,
    };
    const dlmm = {
      ...unsupportedDlmmMethods,
      lbPair: {
        activeId: 5000,
        binStep: 10,
        tokenXMint: new PublicKey(SOL_MINT),
        tokenYMint: new PublicKey(USDC_MINT),
        reserveX: Keypair.generate().publicKey,
        reserveY: Keypair.generate().publicKey,
        rewardInfos: [],
      },
      tokenX: { publicKey: new PublicKey(SOL_MINT), mint: { decimals: 9 } },
      tokenY: { publicKey: new PublicKey(USDC_MINT), mint: { decimals: 6 } },
      getPosition: vi.fn(async (pubkey: PublicKey) => ({
        publicKey: pubkey,
        positionData,
      })),
      closePositionIfEmpty: vi.fn(async () => closeTx),
    } satisfies MeteoraDlmmClient;
    vi.spyOn(Connection.prototype, "getLatestBlockhash").mockResolvedValue({
      blockhash: BLOCKHASH,
      lastValidBlockHeight: 1_000_000,
    });
    vi.spyOn(Connection.prototype, "getSignatureStatuses").mockResolvedValue(
      asOwner<never>({
        context: { slot: 1 },
        value: [{ slot: 1, confirmations: 1, err: null, confirmationStatus: "confirmed" }],
      }),
    );
    let sentRaw: Uint8Array | null = null;
    vi.spyOn(Connection.prototype, "sendRawTransaction").mockImplementation(function (
      this: Connection,
      rawTransaction: Parameters<Connection["sendRawTransaction"]>[0],
    ) {
      sentRaw =
        rawTransaction instanceof Uint8Array ? rawTransaction : Uint8Array.from(rawTransaction);
      return Promise.resolve("mock-exit-sig");
    });
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const adapter = yield* AdapterService;
        return yield* adapter.exitPosition(POOL_ADDRESS, POSITION_ADDRESS);
      }).pipe(
        Effect.provide(
          makeExitLayer(dlmm, {
            priorityFeeMicroLamports: 10_000,
            exitPriorityFeeMicroLamports: 5_000_000,
            maxPriorityFeeLamports: 100_000,
            jitoDontFrontEnabled: true,
          }),
        ),
      ),
    );
    expect(result.txSignature).toBe("mock-exit-sig");
    expect(result.isEmptyReap).toBe(true);
    expect(sentRaw).not.toBeNull();
    const sent = Transaction.from(sentRaw!);
    const priceIx = priceInstructionFromLegacy(sent);
    expect(priceIx).toBeDefined();
    const price = decodedPrice(priceIx!);
    // Exit override 5,000,000 is capped to 1,000,000 micro-lamports/CU by
    // 100000 lamports over 100000 CU (not the 10,000 general fee).
    expect(price).toBe(1_000_000);
    expect((100_000 * price) / 1_000_000).toBeLessThanOrEqual(100_000);
    const marker = sent.instructions
      .flatMap((instruction) => instruction.keys)
      .find((key) => key.pubkey.equals(JITO_DONTFRONT_PUBKEY));
    expect(marker?.isSigner).toBe(false);
    expect(marker?.isWritable).toBe(false);
  });
});
