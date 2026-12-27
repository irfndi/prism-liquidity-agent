/**
 * Wallet dust classifier + `prism wallet --dust` CLI.
 *
 * Failure modes enumerated before the code:
 * - an active LP token flagged as sweepable (would break an open position);
 * - SOL / a stablecoin / a caller-declared major treated as leftover;
 * - an unpriced token fabricated as $0.00 or silently priced as meaningful;
 * - dust vs meaningful leftovers conflated at the USD cutoff;
 * - ATA rent counted for positive balances (not yet closeable) or skipped for
 *   empty ATAs;
 * - the CLI mutating the wallet (it must be read-only);
 * - private key / RPC URL / secret leakage in `--dust --json`;
 * - `prism wallet` bare losing its help/exit-1 behavior.
 */
import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SOL_MINT } from "../engine/constants.js";
import { classifyWalletDust } from "../engine/wallet-dust.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SECRET_API_KEY = ["example", "test", "api", "key", "placeholder"].join("-");

function decode(buffer: Uint8Array): string {
  return new TextDecoder().decode(buffer);
}

function isolatedChildEnv(home: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  delete env.WALLET_PRIVATE_KEY;
  delete env.SOLANA_RPC_URL;
  delete env.SOLANA_RPC_FALLBACK_URL;
  delete env.PRISM_CALLER_CWD;
  env.NO_COLOR = "1";
  env.HOME = home;
  env.PRISM_INSTALL_DIR = path.join(home, "install");
  env.PRISM_CONFIG_DIR = path.join(home, ".config", "prism");
  env.PRISM_DATA_DIR = path.join(home, ".local", "share", "prism");
  env.PRISM_LOGS_DIR = path.join(home, "logs");
  env.SQLITE_DB_PATH = path.join(home, "prism.db");
  return env;
}

function runCli(env: Record<string, string>, args: ReadonlyArray<string>) {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  return {
    exitCode: result.exitCode ?? -1,
    stdout: decode(result.stdout),
    stderr: decode(result.stderr),
  };
}

describe("classifyWalletDust", () => {
  it("keeps SOL, stablecoins, majors, and active-position tokens in core holdings", () => {
    const report = classifyWalletDust({
      balances: [
        // SOL is detected by mint even when the caller forgets isMajor.
        { mint: SOL_MINT, symbol: "SOL", uiAmount: 1, usdValue: 150, isMajor: false },
        // A configured stablecoin is core even when isMajor is omitted.
        { mint: USDC, symbol: "USDC", uiAmount: 20, usdValue: 20, isMajor: false },
        // An active LP leg is protected even if it looks like a memecoin.
        {
          mint: "ActiveLpMint111111111111111111111111111111",
          symbol: "ACTIVE",
          uiAmount: 1_000,
          usdValue: 500,
          isMajor: false,
          inActivePosition: true,
        },
        // Caller-declared major.
        {
          mint: "MajorMint1111111111111111111111111111111",
          symbol: "MAJOR",
          uiAmount: 5,
          usdValue: 5,
          isMajor: true,
        },
      ],
      stablecoinMints: new Set([USDC]),
    });

    expect(report.coreHoldings).toHaveLength(4);
    expect(report.coreHoldings.map((holding) => holding.reason)).toEqual([
      "sol",
      "stablecoin",
      "active-position",
      "major",
    ]);
    expect(report.leftoverTokens).toEqual([]);
    expect(report.dustTokens).toEqual([]);
    expect(report.sweepCandidates).toEqual([]);
    expect(report.estimatedRentReclaimSol).toBe(0);
  });

  it("separates dust from meaningful leftovers and never values an unpriced token", () => {
    const report = classifyWalletDust({
      balances: [
        { mint: "BonkMint", symbol: "BONK", uiAmount: 1_000, usdValue: 2.5, isMajor: false },
        { mint: "JupMint", symbol: "JUP", uiAmount: 10, usdValue: 50, isMajor: false },
        { mint: "UnpricedMint", symbol: null, uiAmount: 5, usdValue: null, isMajor: false },
        { mint: "ZeroAtaMint", symbol: null, uiAmount: 0, usdValue: null, isMajor: false },
        { mint: "SecondZeroAta", symbol: null, uiAmount: 0, usdValue: null, isMajor: false },
      ],
      dustMaxUsd: 5,
    });

    expect(report.dustMaxUsd).toBe(5);
    expect(report.rentPerAtaSol).toBe(0.00203928);
    expect(report.leftoverTokens.map((token) => token.mint)).toEqual([
      "BonkMint",
      "JupMint",
      "UnpricedMint",
    ]);
    expect(report.dustTokens.map((token) => token.mint)).toEqual(["BonkMint", "UnpricedMint"]);
    expect(report.dustTokens[0]?.dustReason).toBe("below-threshold");
    expect(report.dustTokens[1]?.dustReason).toBe("unpriced");
    expect(report.dustTokens[1]?.usdValue).toBeNull();
    expect(report.totals).toMatchObject({
      coreCount: 0,
      leftoverCount: 3,
      dustCount: 2,
      closeableAtaCount: 2,
      pricedLeftoverUsd: null,
      unpricedLeftoverCount: 1,
    });
    expect(report.sweepCandidates.map((candidate) => [candidate.mint, candidate.action])).toEqual([
      ["BonkMint", "sweep_to_sol"],
      ["JupMint", "sweep_to_sol"],
      ["UnpricedMint", "sweep_to_sol"],
      ["ZeroAtaMint", "close_empty_ata"],
      ["SecondZeroAta", "close_empty_ata"],
    ]);
    expect(report.sweepCandidates[0]?.estimatedRentReclaimSol).toBe(0);
    expect(report.sweepCandidates[0]?.hint).toContain("Jupiter");
    expect(report.sweepCandidates[3]?.hint).toContain("prism reclaim-rent");
    expect(report.estimatedRentReclaimSol).toBeCloseTo(0.00203928 * 2, 12);
  });

  it("honors a custom cutoff and sums only fully priced leftovers", () => {
    const balances = [
      { mint: "BonkMint", symbol: "BONK", uiAmount: 1_000, usdValue: 2.5, isMajor: false },
      { mint: "JupMint", symbol: "JUP", uiAmount: 10, usdValue: 50, isMajor: false },
    ];
    const defaultCutoff = classifyWalletDust({ balances });
    expect(defaultCutoff.dustTokens.map((token) => token.mint)).toEqual(["BonkMint"]);
    expect(defaultCutoff.totals.pricedLeftoverUsd).toBe(52.5);

    const tenDollarCutoff = classifyWalletDust({ balances, dustMaxUsd: 10 });
    expect(tenDollarCutoff.dustTokens.map((token) => token.mint)).toEqual(["BonkMint"]);
    expect(tenDollarCutoff.totals.pricedLeftoverUsd).toBe(52.5);

    const hundredDollarCutoff = classifyWalletDust({ balances, dustMaxUsd: 100 });
    expect(hundredDollarCutoff.dustTokens.map((token) => token.mint)).toEqual([
      "BonkMint",
      "JupMint",
    ]);
  });

  it("never proposes closing zero-balance core accounts (SOL, stablecoins, active legs)", () => {
    const report = classifyWalletDust({
      balances: [
        { mint: SOL_MINT, symbol: "SOL", uiAmount: 0, usdValue: null, isMajor: true },
        { mint: USDC, symbol: "USDC", uiAmount: 0, usdValue: null, isMajor: true },
        {
          mint: "ActiveLpMint111111111111111111111111111111",
          symbol: "ACTIVE",
          uiAmount: 0,
          usdValue: null,
          isMajor: false,
          inActivePosition: true,
        },
      ],
      stablecoinMints: new Set([USDC]),
    });
    expect(report.coreHoldings).toEqual([]);
    expect(report.leftoverTokens).toEqual([]);
    expect(report.sweepCandidates).toEqual([]);
    expect(report.estimatedRentReclaimSol).toBe(0);
    expect(report.totals.closeableAtaCount).toBe(0);
  });

  it("skips invalid amounts, treats non-finite USD as unpriced, and is deterministic", () => {
    const input = {
      balances: [
        { mint: "InvalidAmount", symbol: null, uiAmount: Number.NaN, usdValue: 10, isMajor: false },
        { mint: "NegativeAmount", symbol: null, uiAmount: -1, usdValue: 10, isMajor: false },
        { mint: "BadUsd", symbol: "BAD", uiAmount: 1, usdValue: Number.NaN, isMajor: false },
      ],
    };
    const first = classifyWalletDust(input);
    const second = classifyWalletDust(input);
    expect(first).toEqual(second);
    expect(first.leftoverTokens.map((token) => token.mint)).toEqual(["BadUsd"]);
    expect(first.dustTokens[0]?.dustReason).toBe("unpriced");
    expect(first.dustTokens[0]?.usdValue).toBeNull();
    expect(first.totals.pricedLeftoverUsd).toBeNull();
  });

  it("uses the $5 default for invalid or negative thresholds", () => {
    expect(classifyWalletDust({ balances: [], dustMaxUsd: Number.NaN }).dustMaxUsd).toBe(5);
    expect(classifyWalletDust({ balances: [], dustMaxUsd: -1 }).dustMaxUsd).toBe(5);
  });
});

describe("prism wallet --dust CLI", () => {
  it("emits bounded, secret-free JSON offline and keeps human output read-only", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-wallet-dust-"));
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    const env = isolatedChildEnv(home);

    const jsonResult = runCli(env, ["wallet", "--dust", "--json"]);
    expect(jsonResult.exitCode).toBe(0);
    // SAFETY: the CLI emits one JSON document on stdout; a parse failure is a test failure.
    const parsed = JSON.parse(jsonResult.stdout) as {
      readonly schemaVersion: number;
      readonly walletAddress: string | null;
      readonly paperTrading: boolean;
      readonly dustMaxUsd: number;
      readonly rentPerAtaSol: number;
      readonly coreHoldings: ReadonlyArray<unknown>;
      readonly leftoverTokens: ReadonlyArray<unknown>;
      readonly dustTokens: ReadonlyArray<unknown>;
      readonly sweepCandidates: ReadonlyArray<unknown>;
      readonly estimatedRentReclaimSol: number;
      readonly ataReclaim: unknown;
      readonly warnings: ReadonlyArray<string>;
      readonly totals: { readonly closeableAtaCount: number };
      readonly truncated: { readonly leftoverTokens: boolean };
    };
    expect(parsed.schemaVersion).toBe(1);
    expect(parsed.walletAddress).toBeNull();
    expect(parsed.paperTrading).toBe(true);
    expect(parsed.dustMaxUsd).toBe(5);
    expect(parsed.rentPerAtaSol).toBe(0.00203928);
    expect(parsed.coreHoldings).toEqual([]);
    expect(parsed.leftoverTokens).toEqual([]);
    expect(parsed.dustTokens).toEqual([]);
    expect(parsed.sweepCandidates).toEqual([]);
    expect(parsed.estimatedRentReclaimSol).toBe(0);
    expect(parsed.ataReclaim).toBeNull();
    expect(parsed.warnings).toEqual([]);
    expect(parsed.totals.closeableAtaCount).toBe(0);
    expect(parsed.truncated.leftoverTokens).toBe(false);
    expect(jsonResult.stdout).not.toContain("secretKey");
    expect(jsonResult.stdout).not.toContain("WALLET_PRIVATE_KEY");
    expect(jsonResult.stdout).not.toContain("http");
    expect(jsonResult.stdout).not.toContain(SECRET_API_KEY);

    const custom = runCli(env, ["wallet", "--dust", "--json", "--dust-max-usd", "2.5"]);
    expect(custom.exitCode).toBe(0);
    // SAFETY: one JSON document on stdout.
    const customParsed = JSON.parse(custom.stdout) as { readonly dustMaxUsd: number };
    expect(customParsed.dustMaxUsd).toBe(2.5);

    const invalidCutoff = runCli(env, [
      "wallet",
      "--dust",
      "--json",
      "--dust-max-usd",
      "not-a-number",
    ]);
    expect(invalidCutoff.exitCode).toBe(0);
    // SAFETY: one JSON document on stdout.
    const invalidParsed = JSON.parse(invalidCutoff.stdout) as { readonly dustMaxUsd: number };
    expect(invalidParsed.dustMaxUsd).toBe(5);

    const human = runCli(env, ["wallet", "--dust"]);
    expect(human.exitCode).toBe(0);
    expect(human.stdout).toContain("No wallet configured");
    expect(human.stdout).not.toContain("secretKey");
    expect(human.stdout).not.toContain("http");
  }, 120_000);

  it("keeps bare `prism wallet` showing help and exiting 1", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-wallet-dust-help-"));
    fs.mkdirSync(path.join(home, "install"), { recursive: true });
    const env = isolatedChildEnv(home);
    const bare = runCli(env, ["wallet"]);
    expect(bare.exitCode).toBe(1);
    expect(bare.stdout.trim()).toBe("");
    expect(bare.stderr).toContain("Manage Solana wallet");
    expect(bare.stderr).toContain("--dust");

    const help = runCli(env, ["wallet", "--help"]);
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("--dust");
    expect(help.stdout).toContain("--dust-max-usd");
  }, 120_000);
});
