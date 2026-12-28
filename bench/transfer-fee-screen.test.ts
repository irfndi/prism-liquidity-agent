/** Transfer-tax (Robinhood rule 4) screen unit tests: the market gate must
 *  reject legs whose mint charges a Token-2022 transfer fee unless the
 *  operator opts in, and the adapter's parsed-mint detection must spot the
 *  transferFeeConfig extension. */
import { describe, it, expect } from "vitest";
import { gateAndRankMarketPoolsOracle } from "./market-gate-oracle-decisions.js";
import { marketLegPasses, type MarketGateConfig } from "../engine/market-gate.js";
import {
  hasParsedMintAuthorities,
  parsedMintHasTransferFee,
  type ParsedMintInfo,
} from "../engine/adapter-service.js";
import { screenToken2022MintKernel } from "../engine/blood-policy-kernels.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import {
  EXTENSION_TYPE_NUMBERS,
  defaultAccountStateData,
  mintCloseAuthorityData,
  nonTransferableData,
  pausableConfigData,
  permanentDelegateData,
  plainMintHeader,
  token2022MintBytes,
  transferFeeConfigData,
  transferHookData,
  zeroExtensionData,
} from "./token2022-mint-fixtures.js";
import { asOwner } from "./helpers.js";
import type { DiscoveredPool } from "../engine/services.js";

const SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

function makePool(overrides: Partial<DiscoveredPool> & { address: string }): DiscoveredPool {
  const { address, ...rest } = overrides;
  return {
    address,
    tvlUsd: 1_000_000,
    volume24hUsd: 500_000,
    fees24hUsd: 1_500,
    apr: 0.55,
    binStep: 20,
    tokenX: SOL,
    tokenY: USDC,
    tokenXSymbol: "SOL",
    tokenYSymbol: "USDC",
    tokenXVerified: true,
    tokenYVerified: true,
    tokenXFreezeDisabled: true,
    tokenYFreezeDisabled: true,
    tokenXHolders: 3_000_000,
    tokenYHolders: 2_000_000,
    ...rest,
  };
}

const config: MarketGateConfig = {
  minTvlUsd: 250_000,
  minFeeApr: 25,
  minVolumeTurnover: 0.02,
  maxVolumeTurnover: 50,
  minHolders: 1000,
  minPoolAgeHours: 0,
  minBinStep: 2,
  maxBinStep: 200,
  stablecoinMints: new Set([USDC]),
};

describe("marketLegPasses transfer-fee screen", () => {
  it("rejects a transfer-fee leg by default (allowTransferFeeTokens absent)", async () => {
    expect(
      marketLegPasses(
        {
          isStableOrSol: false,
          verified: true,
          freezeDisabled: true,
          holders: 10_000,
          transferFeeEnabled: true,
        },
        config.minHolders,
      ),
    ).toBe(false);
  });

  it("rejects a transfer-fee leg even when it is a stablecoin (screen overrides the allowlist exemption)", async () => {
    expect(
      marketLegPasses(
        {
          isStableOrSol: true,
          verified: true,
          freezeDisabled: true,
          holders: 10_000,
          transferFeeEnabled: true,
        },
        config.minHolders,
      ),
    ).toBe(false);
  });

  it("passes a clean leg (no transfer fee)", async () => {
    expect(
      marketLegPasses(
        {
          isStableOrSol: false,
          verified: true,
          freezeDisabled: true,
          holders: 10_000,
        },
        config.minHolders,
      ),
    ).toBe(true);
  });

  it("passes an unknown-fee leg (absent metadata is not a fee)", async () => {
    expect(
      marketLegPasses(
        {
          isStableOrSol: false,
          verified: false,
          freezeDisabled: true,
          holders: 10_000,
        },
        config.minHolders,
      ),
    ).toBe(true);
  });

  it("passes a transfer-fee leg when the operator opts in", async () => {
    expect(
      marketLegPasses(
        {
          isStableOrSol: false,
          verified: true,
          freezeDisabled: true,
          holders: 10_000,
          transferFeeEnabled: true,
        },
        config.minHolders,
        { allowTransferFeeTokens: true },
      ),
    ).toBe(true);
  });
});

describe("gateAndRankMarketPools transfer-fee screen", () => {
  it("rejects a pool with a fee-charging leg and records a clear reason", () => {
    const result = gateAndRankMarketPoolsOracle(
      [makePool({ address: "feeleg", tokenXTransferFeeEnabled: true })],
      config,
    );
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]!.address).toBe("feeleg");
    expect(result.rejected[0]!.reason).toContain("transfer fee");
  });

  it("admits a fee-charging pool when allowTransferFeeTokens is set", () => {
    const result = gateAndRankMarketPoolsOracle(
      [makePool({ address: "feeleg", tokenXTransferFeeEnabled: true })],
      { ...config, allowTransferFeeTokens: true },
    );
    expect(result.ranked).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
  });

  it("admits a clean pool (no fee flags)", () => {
    const result = gateAndRankMarketPoolsOracle([makePool({ address: "clean" })], config);
    expect(result.ranked).toHaveLength(1);
    expect(result.rejected).toHaveLength(0);
  });

  it("rejects a pool whose Y leg charges a transfer fee", async () => {
    // The token-Y screen is a separate block with its own field read and its
    // own reject string — a wrong field reference would pass an X-only suite.
    const result = gateAndRankMarketPoolsOracle(
      [makePool({ address: "feelegy", tokenYTransferFeeEnabled: true })],
      config,
    );
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("transfer fee");
  });

  it("rejects a pool whose X leg charges a transfer fee via the shared reason helper", () => {
    const result = gateAndRankMarketPoolsOracle(
      [makePool({ address: "feelegx", tokenXTransferFeeEnabled: true })],
      config,
    );
    expect(result.ranked).toHaveLength(0);
    expect(result.rejected[0]?.reason).toContain("charges a transfer fee");
  });
});

describe("parsedMintHasTransferFee (adapter mint parse)", () => {
  const baseMint: ParsedMintInfo = {};

  it("detects a non-zero basis-point rate on the newer fee", async () => {
    expect(
      parsedMintHasTransferFee({
        ...baseMint,
        extensions: [
          {
            extension: "transferFeeConfig",
            state: {
              olderTransferFee: { transferFeeBasisPoints: 0, maximumFee: "0" },
              newerTransferFee: { transferFeeBasisPoints: 100, maximumFee: "1000000" },
            },
          },
        ],
      }),
    ).toBe(true);
  });

  it("detects a non-zero max fee even at zero basis points", async () => {
    expect(
      parsedMintHasTransferFee({
        ...baseMint,
        extensions: [
          {
            extension: "transferFeeConfig",
            state: {
              olderTransferFee: { transferFeeBasisPoints: 0, maximumFee: "0" },
              newerTransferFee: { transferFeeBasisPoints: 0, maximumFee: "500000" },
            },
          },
        ],
      }),
    ).toBe(true);
  });

  it("detects a non-zero fee on the older fee (transition window)", async () => {
    expect(
      parsedMintHasTransferFee({
        ...baseMint,
        extensions: [
          {
            extension: "transferFeeConfig",
            state: {
              olderTransferFee: { transferFeeBasisPoints: 250, maximumFee: "250000" },
              newerTransferFee: { transferFeeBasisPoints: 0, maximumFee: "0" },
            },
          },
        ],
      }),
    ).toBe(true);
  });

  it("ignores a transferFeeConfig with zero rate and zero max fee", async () => {
    expect(
      parsedMintHasTransferFee({
        ...baseMint,
        extensions: [
          {
            extension: "transferFeeConfig",
            state: {
              olderTransferFee: { transferFeeBasisPoints: 0, maximumFee: "0" },
              newerTransferFee: { transferFeeBasisPoints: 0, maximumFee: "0" },
            },
          },
        ],
      }),
    ).toBe(false);
  });

  it("returns false for a plain mint or unrelated extensions", async () => {
    expect(parsedMintHasTransferFee(baseMint)).toBe(false);
    // The guard branch: no parsed data / non-object input / non-array
    // extensions all fail open — this is the fail-open path the screen
    // depends on when getParsedAccountInfo returns nothing.
    expect(parsedMintHasTransferFee(undefined)).toBe(false);
    expect(parsedMintHasTransferFee(null)).toBe(false);
    expect(parsedMintHasTransferFee(asOwner<ParsedMintInfo>({ ...baseMint, extensions: {} }))).toBe(
      false,
    );
    // transferHook is not a transfer FEE (parsed fee helper stays false), but
    // the deterministic raw-TLV Token-2022 screen rejects it unconditionally.
    const parsedHook = asOwner<ParsedMintInfo>({
      ...baseMint,
      extensions: [{ extension: "transferHook", state: { programId: "hook" } }],
    });
    expect(parsedMintHasTransferFee(parsedHook)).toBe(false);
    const hookResult = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.TransferHook,
          data: transferHookData(PublicKey.default, PublicKey.default),
        },
      ]),
    });
    expect(hookResult.safe).toBe(false);
    expect(hookResult.rejectReasons.join(" ").toLowerCase()).toContain("transfer hook");
  });

  it("detects the fee from an older parser that flattens the fields", async () => {
    expect(
      parsedMintHasTransferFee({
        ...baseMint,
        extensions: [
          {
            extension: "transferFeeConfig",
            state: { transferFeeBasisPoints: 50, maximumFee: "0" },
          },
        ],
      }),
    ).toBe(true);
  });
});

describe("screenToken2022Mint raw TLV fixtures", () => {
  it("accepts plain legacy SPL and clean Token-2022 mints", async () => {
    const legacy = await screenToken2022MintKernel({
      owner: TOKEN_PROGRAM_ID,
      data: plainMintHeader(),
    });
    expect(legacy).toMatchObject({
      decodable: true,
      safe: true,
      program: "token",
      mintAuthority: null,
      freezeAuthority: null,
      transferFeeEnabled: false,
      rejectReasons: [],
    });
    const clean2022 = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: plainMintHeader(),
    });
    expect(clean2022).toMatchObject({
      decodable: true,
      safe: true,
      program: "token-2022",
      transferFeeEnabled: false,
      rejectReasons: [],
    });
  });

  it("rejects an invalid owner program and malformed TLV", async () => {
    expect(
      (
        await screenToken2022MintKernel({
          owner: PublicKey.default,
          data: plainMintHeader(),
        })
      ).safe,
    ).toBe(false);
    const malformed = token2022MintBytes([{ type: 999, data: Buffer.alloc(4) }]);
    const result = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: malformed,
    });
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain("unsupported");
  });

  it("rejects PermanentDelegate unconditionally", async () => {
    const result = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.PermanentDelegate,
          data: permanentDelegateData(PublicKey.default),
        },
      ]),
    });
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain("permanent delegate");
  });

  it("rejects NonTransferable unconditionally", async () => {
    const result = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        { type: EXTENSION_TYPE_NUMBERS.NonTransferable, data: nonTransferableData() },
      ]),
    });
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain("non-transferable");
  });

  it("rejects DefaultAccountState(Frozen) even with null freezeAuthority", async () => {
    const result = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.DefaultAccountState,
          data: defaultAccountStateData(2),
        },
      ]),
    });
    expect(result.freezeAuthority).toBeNull();
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain("frozen");
  });

  it("rejects TransferHook", async () => {
    const result = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.TransferHook,
          data: transferHookData(PublicKey.default, PublicKey.default),
        },
      ]),
    });
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain("transfer hook");
  });

  it("rejects PausableConfig with authority or paused", async () => {
    const withAuthority = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.PausableConfig,
          data: pausableConfigData(new PublicKey(Uint8Array.from({ length: 32 }, () => 7)), false),
        },
      ]),
    });
    expect(withAuthority.safe).toBe(false);
    expect(withAuthority.rejectReasons.join(" ").toLowerCase()).toContain("pausable");
    const paused = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.PausableConfig,
          data: pausableConfigData(PublicKey.default, true),
        },
      ]),
    });
    expect(paused.safe).toBe(false);
    expect(paused.rejectReasons.join(" ").toLowerCase()).toContain("paused");
  });

  it("rejects TransferFeeConfig nonzero fee or live authority unless opted in", async () => {
    const feeData = transferFeeConfigData({ newerBps: 100, newerMaxFee: 1_000_000n });
    const feeMint = token2022MintBytes([
      { type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig, data: feeData },
    ]);
    const rejected = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: feeMint,
    });
    expect(rejected.safe).toBe(false);
    expect(rejected.transferFeeEnabled).toBe(true);
    expect(rejected.rejectReasons.join(" ").toLowerCase()).toContain("transfer fee");
    const allowed = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: feeMint,
      options: { allowTransferFeeTokens: true },
    });
    expect(allowed.safe).toBe(true);
    const liveAuthority = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.TransferFeeConfig,
          data: transferFeeConfigData({
            configAuthority: new PublicKey(Uint8Array.from({ length: 32 }, () => 9)),
          }),
        },
      ]),
    });
    expect(liveAuthority.safe).toBe(false);
    expect(liveAuthority.rejectReasons.join(" ").toLowerCase()).toContain("authority");
  });

  it.each([
    [
      "ConfidentialTransferMint",
      EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint,
      zeroExtensionData(EXTENSION_TYPE_NUMBERS.ConfidentialTransferMint),
    ],
    [
      "ScaledUiAmountConfig",
      EXTENSION_TYPE_NUMBERS.ScaledUiAmountConfig,
      zeroExtensionData(EXTENSION_TYPE_NUMBERS.ScaledUiAmountConfig),
    ],
    [
      "InterestBearingConfig",
      EXTENSION_TYPE_NUMBERS.InterestBearingConfig,
      zeroExtensionData(EXTENSION_TYPE_NUMBERS.InterestBearingConfig),
    ],
    [
      "MintCloseAuthority",
      EXTENSION_TYPE_NUMBERS.MintCloseAuthority,
      mintCloseAuthorityData(PublicKey.default),
    ],
    ["unknown type 99", 99, Buffer.alloc(0)],
  ] as const)("rejects unsupported extension %s fail-closed", async (_name, type, data) => {
    const result = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([{ type, data }]),
    });
    expect(result.safe).toBe(false);
    expect(result.rejectReasons.join(" ").toLowerCase()).toContain("unsupported");
  });

  it("accepts benign MetadataPointer and TokenMetadata extensions", async () => {
    const metadataPointer = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        {
          type: EXTENSION_TYPE_NUMBERS.MetadataPointer,
          data: zeroExtensionData(EXTENSION_TYPE_NUMBERS.MetadataPointer),
        },
      ]),
    });
    expect(metadataPointer.decodable).toBe(true);
    expect(metadataPointer.safe).toBe(true);
    expect(metadataPointer.rejectReasons).toEqual([]);
    expect(metadataPointer.extensions).toContain("MetadataPointer");

    const tokenMetadata = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        { type: EXTENSION_TYPE_NUMBERS.TokenMetadata, data: Buffer.alloc(16) },
      ]),
    });
    expect(tokenMetadata.decodable).toBe(true);
    expect(tokenMetadata.safe).toBe(true);
    expect(tokenMetadata.rejectReasons).toEqual([]);
    expect(tokenMetadata.extensions).toContain("TokenMetadata");
  });

  it("keeps malformed metadata TLV entries and dangerous siblings fail-closed", async () => {
    // Truncated MetadataPointer data must still fail TLV length validation.
    const malformedPointer = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        { type: EXTENSION_TYPE_NUMBERS.MetadataPointer, data: Buffer.alloc(4) },
      ]),
    });
    expect(malformedPointer.safe).toBe(false);

    // A benign metadata extension must not exempt a dangerous sibling.
    const delegateWithMetadata = await screenToken2022MintKernel({
      owner: TOKEN_2022_PROGRAM_ID,
      data: token2022MintBytes([
        { type: EXTENSION_TYPE_NUMBERS.MetadataPointer, data: Buffer.alloc(64) },
        {
          type: EXTENSION_TYPE_NUMBERS.PermanentDelegate,
          data: permanentDelegateData(PublicKey.default),
        },
      ]),
    });
    expect(delegateWithMetadata.safe).toBe(false);
    expect(delegateWithMetadata.rejectReasons.join(" ").toLowerCase()).toContain(
      "permanent delegate",
    );
  });

  it("fails closed on Token-2022 decode failure (short/truncated/unknown type)", async () => {
    expect(
      await screenToken2022MintKernel({ owner: TOKEN_2022_PROGRAM_ID, data: Buffer.alloc(10) }),
    ).toMatchObject({ decodable: false, safe: false });
    const truncated = token2022MintBytes([{ type: 1, data: Buffer.alloc(4) }]);
    expect(
      (await screenToken2022MintKernel({ owner: TOKEN_2022_PROGRAM_ID, data: truncated })).safe,
    ).toBe(false);
    expect(
      (
        await screenToken2022MintKernel({
          owner: TOKEN_2022_PROGRAM_ID,
          data: token2022MintBytes([{ type: 77, data: Buffer.alloc(0) }]),
        })
      ).safe,
    ).toBe(false);
  });
});

describe("hasParsedMintAuthorities (adapter mint safety parse)", () => {
  it("accepts explicit null authorities as a parsed, renounced mint", async () => {
    expect(hasParsedMintAuthorities({ mintAuthority: null, freezeAuthority: null })).toBe(true);
  });

  it("keeps null account values and incomplete payloads unknown", async () => {
    expect(hasParsedMintAuthorities(null)).toBe(false);
    expect(hasParsedMintAuthorities(undefined)).toBe(false);
    expect(hasParsedMintAuthorities({ mintAuthority: null })).toBe(false);
    expect(hasParsedMintAuthorities({ mintAuthority: null, freezeAuthority: undefined })).toBe(
      false,
    );
  });

  it("rejects malformed authority values instead of coercing them to revoked", async () => {
    expect(hasParsedMintAuthorities({ mintAuthority: 1, freezeAuthority: null })).toBe(false);
  });
});
