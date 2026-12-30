import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as Effect from "effect/Effect";
import {
  classifyConfigKeyForMigration,
  clearConfigWarnings,
  configDefaultFor,
  configWarnings,
  ConfigLive,
  ConfigService,
  KNOWN_CONFIG_KEYS,
} from "../engine/config-service.js";
import { isEnvOnlyConfigKey, isSecretConfigKey } from "../engine/config/fields.js";
import {
  admitConfigTomlValues,
  applyConfigTomlLayer,
  parseConfigTomlText,
  redactConfigValue,
} from "../engine/config-toml.js";
import { SOL_MINT, USDC_MINT } from "../engine/constants.js";
import { EURC_MINT } from "../engine/depeg-liquidity-detector.js";
import { checkPerTokenPositionCap } from "../engine/per-token-position-cap.js";
import { riskConfigFromAppConfig, type RiskConfig } from "../engine/risk-service.js";
import { evaluateRiskReplay as evaluateRisk } from "../scripts/blood/oracle-replay-risk.js";
import type { RiskContext } from "../engine/services.js";
import type { AgentDecision, Position } from "../engine/types.js";
import { defaultAppConfig } from "./helpers.js";

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "cli", "index.ts");

// Real allowlisted stable mints (the production STABLECOIN_MINTS default).
const USDT_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
const PYUSD_MINT = "2b1kV6DkPAnxd5ixfnxCpjxmKwqjjaYmCZfHsFu24GXo";
const STABLECOINS: ReadonlySet<string> = new Set([USDC_MINT, USDT_MINT, PYUSD_MINT, EURC_MINT]);

// Distinct meme/base tokens; the cap keys on these, never on the quote leg.
const TOKEN_A = "TokenAMint111111111111111111111111111111111";
const TOKEN_B = "TokenBMint111111111111111111111111111111111";
const TOKEN_C = "TokenCMint111111111111111111111111111111111";

function riskConfigFor(
  maxPositionsPerToken: number,
  stablecoinMints: ReadonlySet<string> = STABLECOINS,
): RiskConfig {
  // Projected through the production AppConfig -> RiskConfig path so the
  // config field is proven to reach the gate, not just the RiskConfig shape.
  return riskConfigFromAppConfig(defaultAppConfig({ maxPositionsPerToken, stablecoinMints }));
}

function makeOpenPosition(args: {
  id: string;
  poolAddress: string;
  tokenXMint?: string | null;
  tokenYMint?: string | null;
}): Position {
  return {
    id: args.id,
    poolAddress: args.poolAddress,
    poolName: "TOKEN/QUOTE",
    lowerBinId: 4_990,
    upperBinId: 5_010,
    liquidityShares: 0n,
    depositedUsd: 100,
    currentValueUsd: 100,
    unrealizedPnlUsd: 0,
    feesEarnedUsd: 0,
    openedAt: 1_000,
    tokenXMint: args.tokenXMint,
    tokenYMint: args.tokenYMint,
  };
}

function makeCtx(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: "candidate-pool",
    candidateTokenMints: [TOKEN_A, SOL_MINT],
    ...overrides,
  };
}

function makeEnter(poolAddress: string, overrides: Partial<AgentDecision> = {}): AgentDecision {
  return {
    action: "ENTER",
    poolAddress,
    confidence: 0.8,
    reasoning: "test entry",
    positionSizeUsd: 100,
    ...overrides,
  };
}

async function evaluateRiskWithTokenCap(
  riskConfig: RiskConfig,
  decision: AgentDecision,
  ctx: RiskContext,
): Promise<ReturnType<typeof evaluateRisk>> {
  const cap = riskConfig.maxPositionsPerToken ?? 0;
  if (decision.action !== "ENTER" || !(cap > 0)) {
    return evaluateRisk(riskConfig, decision, ctx);
  }
  if (ctx.externalTokenExposureRequired === true && ctx.externalTokenExposure === null) {
    return evaluateRisk(riskConfig, decision, ctx);
  }
  const verdict = await checkPerTokenPositionCap({
    candidateTokenMints: ctx.candidateTokenMints ?? [],
    openPositions: [...ctx.openPositions, ...(ctx.externalTokenExposure ?? [])],
    maxPositionsPerToken: cap,
    stablecoinMints: riskConfig.stablecoinMints,
  });
  return evaluateRisk(riskConfig, decision, { ...ctx, tokenCapVerdict: verdict });
}

async function tokenCapAllows(
  input: Parameters<typeof checkPerTokenPositionCap>[0],
): Promise<boolean> {
  return (await checkPerTokenPositionCap(input)).allowed;
}

async function loadConfig() {
  return Effect.runPromise(
    Effect.provide(
      Effect.gen(function* () {
        return yield* ConfigService;
      }),
      ConfigLive,
      { local: true },
    ),
  );
}

beforeEach(() => {
  clearConfigWarnings();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("MAX_POSITIONS_PER_TOKEN config registration", () => {
  it("is a known key with an evidenced default of 0 (off)", async () => {
    expect(KNOWN_CONFIG_KEYS).toContain("MAX_POSITIONS_PER_TOKEN");
    expect(configDefaultFor("MAX_POSITIONS_PER_TOKEN")).toBe("0");
    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", undefined);
    const config = await loadConfig();
    expect(config.maxPositionsPerToken).toBe(0);
  });

  it("accepts an opt-in integer and clamps out-of-band values to [0, 50]", async () => {
    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", "2");
    expect((await loadConfig()).maxPositionsPerToken).toBe(2);

    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", "-3");
    expect((await loadConfig()).maxPositionsPerToken).toBe(0);
    expect(configWarnings.some((w) => w.name === "MAX_POSITIONS_PER_TOKEN")).toBe(true);

    vi.stubEnv("MAX_POSITIONS_PER_TOKEN", "500");
    expect((await loadConfig()).maxPositionsPerToken).toBe(50);
  });
});

describe("MAX_POSITIONS_PER_TOKEN is a tuning knob, never a credential", () => {
  it("classifies the per-token cap as non-secret and config.toml/DB-admissible", async () => {
    // Regression: `SECRET_KEY_RE` anchors `TOKEN` as a credential suffix, so
    // the Solana per-token risk cap was rejected as env-only in config.toml
    // and redacted as `***` by `prism config show`.
    expect(isSecretConfigKey("MAX_POSITIONS_PER_TOKEN")).toBe(false);
    expect(isSecretConfigKey("max_positions_per_token")).toBe(false);
    expect(isEnvOnlyConfigKey("MAX_POSITIONS_PER_TOKEN")).toBe(false);
    expect(redactConfigValue("MAX_POSITIONS_PER_TOKEN", "1")).toBe("1");
    expect(classifyConfigKeyForMigration("MAX_POSITIONS_PER_TOKEN")).toBe("db-settable");
  });

  it("parses and admits MAX_POSITIONS_PER_TOKEN = 1 from config.toml through the boot layer", async () => {
    const parsed = parseConfigTomlText("MAX_POSITIONS_PER_TOKEN = 1\n");
    expect(parsed.warnings).toEqual([]);
    const admitted = admitConfigTomlValues(parsed.values);
    // No "env-only — ignored in config.toml" refusal and no dropped key.
    expect(admitted.warnings).toEqual([]);
    expect(admitted.values.get("MAX_POSITIONS_PER_TOKEN")).toBe("1");

    const previous = process.env.MAX_POSITIONS_PER_TOKEN;
    try {
      delete process.env.MAX_POSITIONS_PER_TOKEN;
      expect(applyConfigTomlLayer(admitted.values, process.env)).toEqual([
        "MAX_POSITIONS_PER_TOKEN",
      ]);
      expect(process.env.MAX_POSITIONS_PER_TOKEN).toBe("1");
      // The loaded AppConfig proves the value survived, not just the map.
      expect((await loadConfig()).maxPositionsPerToken).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.MAX_POSITIONS_PER_TOKEN;
      else process.env.MAX_POSITIONS_PER_TOKEN = previous;
    }
  });

  it("keeps every shipped credential-shaped _TOKEN key secret/env-only", async () => {
    const tokenKeys = KNOWN_CONFIG_KEYS.filter((key) => key.endsWith("_TOKEN"));
    expect(tokenKeys).toContain("MAX_POSITIONS_PER_TOKEN");
    for (const key of tokenKeys) {
      if (key === "MAX_POSITIONS_PER_TOKEN") continue;
      expect(isSecretConfigKey(key)).toBe(true);
      expect(isEnvOnlyConfigKey(key)).toBe(true);
    }
  });

  it.each([
    "GITHUB_TOKEN",
    "GH_TOKEN",
    "TELEGRAM_BOT_TOKEN",
    "API_TOKEN",
    "WALLET_PRIVATE_KEY",
    "COPY_SIGNALS_TOKEN",
    "CLOUDFLARE_API_TOKEN",
    "BOT_API_SECRET",
  ])("keeps real credential %s secret, env-only and redacted", (key) => {
    expect(isSecretConfigKey(key)).toBe(true);
    expect(isEnvOnlyConfigKey(key)).toBe(true);
    expect(redactConfigValue(key, "super-secret-value")).toBe("***");
    const admitted = admitConfigTomlValues(new Map([[key, "super-secret-value"]]));
    expect(admitted.values.has(key)).toBe(false);
    expect(admitted.warnings).toHaveLength(1);
    expect(admitted.warnings[0]).toContain(`${key} is env-only`);
    if (KNOWN_CONFIG_KEYS.includes(key)) {
      expect(classifyConfigKeyForMigration(key)).toBe("secret-env");
    }
  });

  it("shows the config.toml value in `prism config show`, not `***`", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "prism-per-token-show-"));
    const configDir = path.join(home, ".config", "prism");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "config.toml"), "MAX_POSITIONS_PER_TOKEN = 1\n", "utf8");
    const childEnv: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
      if (value !== undefined && key !== "MAX_POSITIONS_PER_TOKEN") childEnv[key] = value;
    }
    Object.assign(childEnv, {
      NO_COLOR: "1",
      HOME: home,
      PRISM_INSTALL_DIR: path.join(home, "install"),
      PRISM_CONFIG_DIR: configDir,
      PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
      SQLITE_DB_PATH: path.join(home, "prism.db"),
    });
    try {
      const result = Bun.spawnSync(
        [process.execPath, CLI, "config", "show", "--json", "--key", "MAX_POSITIONS_PER_TOKEN"],
        { env: childEnv, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
      );
      const stdout = new TextDecoder().decode(result.stdout);
      const stderr = new TextDecoder().decode(result.stderr);
      expect(result.exitCode, `config show failed:\n${stdout}\n${stderr}`).toBe(0);
      // SAFETY: `config show --json` emits one JSON object on stdout keyed by
      // ENV key; the rendered row shape is asserted here.
      const parsed = JSON.parse(stdout.slice(stdout.indexOf("{"))) as Record<
        string,
        { value?: string | null; provenance?: { resolved?: string } } | undefined
      >;
      expect(parsed.MAX_POSITIONS_PER_TOKEN?.value).toBe("1");
      expect(parsed.MAX_POSITIONS_PER_TOKEN?.provenance?.resolved).toBe("config.toml");
      expect(stdout).not.toContain("***");
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("checkPerTokenPositionCap (pure helper)", () => {
  it("allows immediately when the cap is 0 or non-finite", async () => {
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    for (const cap of [0, -1, Number.NaN]) {
      expect(
        await tokenCapAllows({
          candidateTokenMints: [TOKEN_A, SOL_MINT],
          openPositions,
          maxPositionsPerToken: cap,
          stablecoinMints: STABLECOINS,
        }),
      ).toBe(true);
    }
  });

  it("never caps SOL or allowlisted stablecoin legs", async () => {
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: SOL_MINT,
        tokenYMint: USDC_MINT,
      }),
      makeOpenPosition({
        id: "p2",
        poolAddress: "pool-2",
        tokenXMint: SOL_MINT,
        tokenYMint: USDT_MINT,
      }),
    ];
    // SOL/USDC and SOL/USDT candidates have no non-major leg at all.
    for (const candidate of [
      [SOL_MINT, USDC_MINT],
      [SOL_MINT, USDT_MINT],
      [USDC_MINT, EURC_MINT],
    ] as const) {
      expect(
        await tokenCapAllows({
          candidateTokenMints: [...candidate],
          openPositions,
          maxPositionsPerToken: 1,
          stablecoinMints: STABLECOINS,
        }),
      ).toBe(true);
    }
  });

  it("preserves the integer-count comparison for positive fractional caps", async () => {
    const openOne = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    const halfCap = await checkPerTokenPositionCap({
      candidateTokenMints: [TOKEN_A, SOL_MINT],
      openPositions: openOne,
      maxPositionsPerToken: 0.5,
      stablecoinMints: STABLECOINS,
    });
    expect(halfCap.allowed).toBe(false);
    if (halfCap.allowed) throw new Error("expected rejection");
    expect(halfCap.maxPositionsPerToken).toBe(0.5);
    expect(
      await tokenCapAllows({
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        openPositions: [],
        maxPositionsPerToken: 0.5,
        stablecoinMints: STABLECOINS,
      }),
    ).toBe(true);
    expect(
      await tokenCapAllows({
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        openPositions: openOne,
        maxPositionsPerToken: 1.5,
        stablecoinMints: STABLECOINS,
      }),
    ).toBe(true);
    expect(
      await tokenCapAllows({
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        openPositions: [
          ...openOne,
          makeOpenPosition({
            id: "p2",
            poolAddress: "pool-2",
            tokenXMint: TOKEN_A,
            tokenYMint: USDC_MINT,
          }),
        ],
        maxPositionsPerToken: 1.5,
        stablecoinMints: STABLECOINS,
      }),
    ).toBe(false);
  });

  it("counts a token on either leg and fails safe on missing mints", async () => {
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
      makeOpenPosition({
        id: "p2",
        poolAddress: "pool-2",
        tokenXMint: USDC_MINT,
        tokenYMint: TOKEN_A,
      }),
      // Legacy row: leg mints never persisted — unknown, so it cannot match.
      makeOpenPosition({ id: "legacy", poolAddress: "pool-3" }),
    ];
    const verdict = await checkPerTokenPositionCap({
      candidateTokenMints: [TOKEN_A, SOL_MINT],
      openPositions,
      maxPositionsPerToken: 2,
      stablecoinMints: STABLECOINS,
    });
    expect(verdict.allowed).toBe(false);
    if (verdict.allowed) throw new Error("expected rejection");
    expect(verdict.mint).toBe(TOKEN_A);
    expect(verdict.openCount).toBe(2);

    // Missing candidate mints and missing open-position mints never crash or block.
    expect(
      await tokenCapAllows({
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        openPositions: [makeOpenPosition({ id: "legacy", poolAddress: "pool-3" })],
        maxPositionsPerToken: 1,
        stablecoinMints: STABLECOINS,
      }),
    ).toBe(true);
    expect(
      await tokenCapAllows({
        candidateTokenMints: [null, undefined],
        openPositions: openPositions.slice(0, 2),
        maxPositionsPerToken: 1,
        stablecoinMints: STABLECOINS,
      }),
    ).toBe(true);
  });
});

describe("MAX_POSITIONS_PER_TOKEN ENTER gate", () => {
  it("default 0 (off) allows multiple pools sharing one meme token", async () => {
    const result = await evaluateRiskWithTokenCap(
      riskConfigFor(0),
      makeEnter("pool-3"),
      makeCtx({
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
          makeOpenPosition({
            id: "p2",
            poolAddress: "pool-2",
            tokenXMint: TOKEN_A,
            tokenYMint: USDC_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(true);
  });

  it("cap 1 blocks a second TOKEN/SOL pool (different bin step) with a [token-position-cap] audit tag", async () => {
    const result = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toContain("[token-position-cap]");
    expect(result.reason).toContain(TOKEN_A);
    expect(result.reason).toContain("(1/1 open)");
  });

  it("cap 1 blocks TOKEN/USDC when TOKEN/SOL is already open", async () => {
    const result = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        candidateTokenMints: [TOKEN_A, USDC_MINT],
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(false);
    expect(result.reason).toContain("[token-position-cap]");
    expect(result.reason).toContain("(1/1 open)");
  });

  it("counts open live DLMM Pro legs as cross-lane exposure under the same cap", async () => {
    // A live DLMM Pro position on TOKEN/SOL must block a classic TOKEN/USDC
    // entry: the DLMM Pro book lives in metadata and is exposed read-only.
    const blocked = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        externalTokenExposure: [{ tokenXMint: TOKEN_A, tokenYMint: SOL_MINT }],
      }),
    );
    expect(blocked.approved).toBe(false);
    expect(blocked.reason).toContain("[token-position-cap]");
    expect(blocked.reason).toContain(TOKEN_A);
    expect(blocked.reason).toContain("(1/1 open)");

    // Caps-only: exposure on another token never blocks this candidate, and
    // majors (SOL/stablecoins) on the external row never count.
    const allowed = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-3"),
      makeCtx({
        poolAddress: "pool-3",
        candidateTokenMints: [TOKEN_B, SOL_MINT],
        externalTokenExposure: [{ tokenXMint: TOKEN_A, tokenYMint: SOL_MINT }],
      }),
    );
    expect(allowed.approved).toBe(true);
  });

  it("fails cap-controlled ENTERs closed while the enabled lane's exposure is unreadable", async () => {
    // UNKNOWN (null) external exposure is not a verified-empty book: with the
    // live lane enabled and the cap armed, the gate cannot prove the cap, so
    // ENTER is refused fail-closed (the startup/hydration state after a failed
    // persisted-book read is exactly this null).
    const blocked = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        externalTokenExposure: null,
        externalTokenExposureRequired: true,
      }),
    );
    expect(blocked.approved).toBe(false);
    expect(blocked.reason).toContain("[token-position-cap]");
    expect(blocked.reason).toContain("unreadable or not yet hydrated");

    // A verified-EMPTY external book is a known state and admits normally.
    const verifiedEmpty = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        externalTokenExposure: [],
        externalTokenExposureRequired: true,
      }),
    );
    expect(verifiedEmpty.approved).toBe(true);
  });

  it("keeps a disabled live lane zero-impact on unknown exposure and on EXIT", async () => {
    // DLMM_PRO_LIVE_ENABLED=false: an un-hydrated snapshot (null) must not block
    // classic entries at all.
    const disabledLane = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        externalTokenExposure: null,
        externalTokenExposureRequired: false,
      }),
    );
    expect(disabledLane.approved).toBe(true);

    // EXIT never reaches the per-token cap gate even with unknown exposure.
    const exit = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      { ...makeEnter("pool-2"), action: "EXIT" },
      makeCtx({
        poolAddress: "pool-2",
        candidateTokenMints: [TOKEN_A, SOL_MINT],
        externalTokenExposure: null,
        externalTokenExposureRequired: true,
      }),
    );
    expect(exit.approved).toBe(true);
  });

  it("cap 2 allows the second pool of a token and blocks the third", async () => {
    const accepted = await evaluateRiskWithTokenCap(
      riskConfigFor(2),
      makeEnter("pool-2"),
      makeCtx({
        poolAddress: "pool-2",
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(accepted.approved).toBe(true);

    const blocked = await evaluateRiskWithTokenCap(
      riskConfigFor(2),
      makeEnter("pool-3"),
      makeCtx({
        poolAddress: "pool-3",
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
          makeOpenPosition({
            id: "p2",
            poolAddress: "pool-2",
            tokenXMint: TOKEN_A,
            tokenYMint: USDC_MINT,
          }),
        ],
      }),
    );
    expect(blocked.approved).toBe(false);
    expect(blocked.reason).toContain("[token-position-cap]");
    expect(blocked.reason).toContain("(2/2 open)");
  });

  it("never counts majors: TOKEN_A/SOL + TOKEN_B/SOL + TOKEN_C/USDC all enter under cap 1", async () => {
    const ctxBase = makeCtx({
      poolAddress: "pool-c",
      candidateTokenMints: [TOKEN_C, USDC_MINT],
      openPositions: [
        makeOpenPosition({
          id: "p1",
          poolAddress: "pool-a",
          tokenXMint: TOKEN_A,
          tokenYMint: SOL_MINT,
        }),
        makeOpenPosition({
          id: "p2",
          poolAddress: "pool-b",
          tokenXMint: TOKEN_B,
          tokenYMint: SOL_MINT,
        }),
      ],
    });
    const result = await evaluateRiskWithTokenCap(riskConfigFor(1), makeEnter("pool-c"), ctxBase);
    expect(result.approved).toBe(true);

    // A stablecoin quote leg (EURC configured) is equally exempt: a held
    // TOKEN_B/EURC position does not consume TOKEN_A's room.
    const eurcCtx = makeCtx({
      poolAddress: "pool-eurc",
      candidateTokenMints: [TOKEN_A, EURC_MINT],
      openPositions: [
        makeOpenPosition({
          id: "p1",
          poolAddress: "pool-b",
          tokenXMint: TOKEN_B,
          tokenYMint: EURC_MINT,
        }),
      ],
    });
    expect(
      (await evaluateRiskWithTokenCap(riskConfigFor(1), makeEnter("pool-eurc"), eurcCtx)).approved,
    ).toBe(true);
  });

  it("counts positions opened earlier in the same cycle (trackedPositions refresh)", async () => {
    // The live loop refreshes frame.openPositions from trackedPositions at
    // each pool boundary, so a position opened this cycle by an earlier pool
    // is already in the array a later pool's risk evaluation reads.
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    expect(
      (
        await evaluateRiskWithTokenCap(
          riskConfigFor(1),
          makeEnter("pool-2"),
          makeCtx({ poolAddress: "pool-2", openPositions }),
        )
      ).approved,
    ).toBe(false);
  });

  it("is enforced for every ENTER lane (normal, hot-window, launch, fallen-angel, legacy idle-redeploy)", async () => {
    // Every lane emits an AgentDecision through the single risk.evaluate
    // funnel (engine/cycle/live-decision-risk.ts). positionMode is the only
    // lane provenance the gate sees. The idle-redeploy lane was retired
    // upstream (its retired keys stay quarantined in config/fields.ts); its
    // redeploy pass emitted STANDARD decisions, exercised by the plain shape.
    const lanes: ReadonlyArray<readonly [string, Partial<AgentDecision>]> = [
      ["normal", {}],
      ["hot-window", { positionMode: "hot-window" }],
      ["launch", { positionMode: "launch" }],
      ["fallen-angel", { positionMode: "fallen-angel" }],
      ["legacy idle-redeploy (standard ENTER shape)", {}],
    ];
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
    ];
    for (const [lane, overrides] of lanes) {
      const result = await evaluateRiskWithTokenCap(
        riskConfigFor(1),
        makeEnter("pool-2", overrides),
        makeCtx({ poolAddress: "pool-2", openPositions }),
      );
      expect(result.approved, lane).toBe(false);
      expect(result.reason, lane).toContain("[token-position-cap]");
    }
  });

  it("never blocks EXIT or REBALANCE (capital protection and position management stay free)", async () => {
    const riskConfig = riskConfigFor(1);
    const openPositions = [
      makeOpenPosition({
        id: "p1",
        poolAddress: "pool-1",
        tokenXMint: TOKEN_A,
        tokenYMint: SOL_MINT,
      }),
      makeOpenPosition({
        id: "p2",
        poolAddress: "pool-2",
        tokenXMint: TOKEN_A,
        tokenYMint: USDC_MINT,
      }),
    ];
    const ctx = makeCtx({ poolAddress: "pool-2", openPositions });

    const exit = await evaluateRiskWithTokenCap(
      riskConfig,
      {
        action: "EXIT",
        poolAddress: "pool-2",
        positionId: "p2",
        confidence: 0.1,
        reasoning: "capital protection",
      },
      ctx,
    );
    expect(exit.approved).toBe(true);

    const rebalance = await evaluateRiskWithTokenCap(
      riskConfig,
      {
        action: "REBALANCE",
        poolAddress: "pool-1",
        positionId: "p1",
        confidence: 0.8,
        reasoning: "re-center",
        rebalanceParams: { newLowerBinId: 4_980, newUpperBinId: 5_020, slippageBps: 50 },
      },
      ctx,
    );
    expect(rebalance.approved).toBe(true);

    // A scale-in top-up spends fresh capital but is still a REBALANCE of an
    // existing position — the per-token ENTER cap must not block it.
    const scaleIn = await evaluateRiskWithTokenCap(
      riskConfig,
      {
        action: "REBALANCE",
        poolAddress: "pool-1",
        positionId: "p1",
        confidence: 0.8,
        reasoning: "runner scale-in",
        rebalanceParams: {
          newLowerBinId: 4_980,
          newUpperBinId: 5_020,
          slippageBps: 50,
          topUp: { amountXAtomic: 1n, amountYAtomic: 1n },
          topUpUsd: 10,
          launchScaleIn: true,
        },
      },
      ctx,
    );
    expect(scaleIn.approved).toBe(true);
  });

  it("allows major-pair candidates regardless of the cap", async () => {
    const result = await evaluateRiskWithTokenCap(
      riskConfigFor(1),
      makeEnter("pool-major"),
      makeCtx({
        poolAddress: "pool-major",
        candidateTokenMints: [SOL_MINT, USDC_MINT],
        openPositions: [
          makeOpenPosition({
            id: "p1",
            poolAddress: "pool-1",
            tokenXMint: TOKEN_A,
            tokenYMint: SOL_MINT,
          }),
        ],
      }),
    );
    expect(result.approved).toBe(true);
  });
});
