import { describe, expect, it } from "vitest";
import {
  VENUE_CAPABILITIES,
  VENUE_IDS,
  VENUE_REGISTRY,
  venueById,
  venueByProgramId,
  type VenueDescriptor,
  type VenueId,
} from "../engine/venue.js";

/**
 * Parity pin for the venue.ts + venues/registry.ts fold: every descriptor
 * must carry exactly the capability flags the legacy capability table and
 * registry produced, so no caller's venue semantics changed.
 */
type CapabilitySnapshot = Pick<
  VenueDescriptor,
  | "id"
  | "label"
  | "programId"
  | "pricingModel"
  | "positionModel"
  | "feeAccounting"
  | "ranged"
  | "atomicRebalance"
  | "supportsLockOrVesting"
  | "hasClaimableRewards"
  | "hasBinUtilization"
  | "safetySource"
>;

const EXPECTED_CAPABILITIES = {
  "meteora-dlmm": {
    id: "meteora-dlmm",
    label: "Meteora DLMM",
    programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
    pricingModel: "bins",
    positionModel: "position-account",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: true,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: true,
    safetySource: "meteora-datapi",
  },
  "meteora-dlmm-pro": {
    id: "meteora-dlmm-pro",
    label: "Meteora DLMM Pro",
    programId: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
  "raydium-amm-v4": {
    id: "raydium-amm-v4",
    label: "Raydium AMM v4",
    programId: "675kPX9MHTjS2zt1qfr1NYHuzeLXfQM9H24wFSUt1Mp8",
    pricingModel: "constant-product",
    positionModel: "fungible-lp",
    feeAccounting: "embedded-in-lp",
    ranged: false,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: false,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
  "raydium-cpmm": {
    id: "raydium-cpmm",
    label: "Raydium CPMM",
    programId: "CPMMoo8L3F4NbTegBCKVNunggL7H1ZpdTHKxQB5qKP1C",
    pricingModel: "constant-product",
    positionModel: "fungible-lp",
    feeAccounting: "embedded-in-lp",
    ranged: false,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: false,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
  "raydium-clmm": {
    id: "raydium-clmm",
    label: "Raydium CLMM",
    programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
  "orca-whirlpool": {
    id: "orca-whirlpool",
    label: "Orca Whirlpool",
    programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
  "meteora-damm-v2": {
    id: "meteora-damm-v2",
    label: "Meteora DAMM v2",
    programId: "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
    pricingModel: "constant-product",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: false,
    atomicRebalance: false,
    supportsLockOrVesting: true,
    hasClaimableRewards: true,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
  "robinhood-evm": {
    id: "robinhood-evm",
    label: "Robinhood Chain EVM",
    programId: "robinhood-evm",
    pricingModel: "concentrated-ticks",
    positionModel: "position-nft",
    feeAccounting: "claimable-fees",
    ranged: true,
    atomicRebalance: false,
    supportsLockOrVesting: false,
    hasClaimableRewards: false,
    hasBinUtilization: false,
    safetySource: "onchain-and-token-risk-only",
  },
} satisfies Record<VenueId, CapabilitySnapshot>;

const CAPABILITY_KEYS = [
  "id",
  "label",
  "programId",
  "pricingModel",
  "positionModel",
  "feeAccounting",
  "ranged",
  "atomicRebalance",
  "supportsLockOrVesting",
  "hasClaimableRewards",
  "hasBinUtilization",
  "safetySource",
] as const satisfies ReadonlyArray<keyof CapabilitySnapshot>;

const EXPECTED_CAPABILITY_IDS: ReadonlyArray<VenueId> = [
  "meteora-dlmm",
  "meteora-dlmm-pro",
  "raydium-amm-v4",
  "raydium-cpmm",
  "raydium-clmm",
  "orca-whirlpool",
  "meteora-damm-v2",
  "robinhood-evm",
];

const EXPECTED_REGISTRY_FIELDS = [
  "id",
  "displayName",
  "programId",
  "liquidityModel",
  "executionMode",
  "supportsLiveExecution",
  "supportsPaperExecution",
  "supportsShadowRecording",
  "supportsBinSlices",
  "supportsActiveTickFeeEstimate",
  "supportsAutoCompound",
  "maxBinsOrTicksPerPosition",
  "defaultMinRangeHalfWidthPct",
  "feeClaimModel",
  "dataSources",
] as const;

describe("unified venue descriptor parity", () => {
  it("matches the legacy capability table field-for-field for all eight venues", () => {
    const capabilitiesById = new Map(VENUE_CAPABILITIES.map((venue) => [venue.id, venue]));
    expect(capabilitiesById.size).toBe(8);
    for (const id of EXPECTED_CAPABILITY_IDS) {
      const expected = EXPECTED_CAPABILITIES[id];
      const descriptor = venueById(id);
      expect(descriptor).toBe(capabilitiesById.get(descriptor.id));
      for (const key of CAPABILITY_KEYS) {
        expect(descriptor[key]).toEqual(expected[key]);
      }
      if (id === "robinhood-evm") {
        expect(descriptor.chainId).toBe("robinhood");
        expect(descriptor.quotingEntryPoint).toBe("evm");
        expect(descriptor.execution).toBeNull();
      } else {
        expect(descriptor.chainId).toBe("solana");
        expect(descriptor.quotingEntryPoint).toBe("jupiter");
      }
      expect(venueByProgramId(expected.programId)).toBe(descriptor);
    }
  });

  it("projects the same five-venue execution registry with every field preserved", () => {
    expect(Object.keys(VENUE_REGISTRY)).toHaveLength(5);
    expect(VENUE_REGISTRY["meteora-dlmm"]).toEqual({
      id: "meteora-dlmm",
      displayName: "Meteora DLMM",
      programId: "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo",
      liquidityModel: "dlmm-bins",
      executionMode: "live-and-paper",
      supportsLiveExecution: true,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: true,
      supportsActiveTickFeeEstimate: false,
      supportsAutoCompound: true,
      maxBinsOrTicksPerPosition: 70,
      defaultMinRangeHalfWidthPct: 0.05,
      feeClaimModel: "claimable-fees",
      dataSources: ["meteora-datapi", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
    });
    expect(VENUE_REGISTRY["meteora-dlmm-pro"]).toEqual({
      id: "meteora-dlmm-pro",
      displayName: "Meteora DLMM Pro",
      programId: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
      liquidityModel: "clmm-ticks",
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: true,
      supportsAutoCompound: false,
      maxBinsOrTicksPerPosition: 45,
      defaultMinRangeHalfWidthPct: 0.15,
      feeClaimModel: "claimable-fees",
      dataSources: ["dlmm-pro-api", "solana-rpc", "jupiter"],
    });
    expect(VENUE_REGISTRY["raydium-clmm"]).toEqual({
      id: "raydium-clmm",
      displayName: "Raydium CLMM",
      programId: "CAMMCzo5YL8w4VFF8KVHrK22GGUsp5VTaW7grrKgrWqK",
      liquidityModel: "clmm-ticks",
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: true,
      supportsAutoCompound: false,
      maxBinsOrTicksPerPosition: 6_000,
      defaultMinRangeHalfWidthPct: 0.15,
      feeClaimModel: "claimable-fees",
      dataSources: ["raydium-api-v3", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
    });
    expect(VENUE_REGISTRY["orca-whirlpool"]).toEqual({
      id: "orca-whirlpool",
      displayName: "Orca Whirlpool",
      programId: "whirLbMiicVdio4qvUfM5KAg6Ct8VwpYzGff3uctyCc",
      liquidityModel: "clmm-ticks",
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: true,
      supportsAutoCompound: false,
      maxBinsOrTicksPerPosition: 6_000,
      defaultMinRangeHalfWidthPct: 0.15,
      feeClaimModel: "claimable-fees",
      dataSources: ["orca-api-v2", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
    });
    expect(VENUE_REGISTRY["meteora-damm-v2"]).toEqual({
      id: "meteora-damm-v2",
      displayName: "Meteora DAMM v2",
      programId: "cpamdpZCGKUy5JxQXB4dcpGPiikHawvSWAd6mEn1sGG",
      liquidityModel: "cpmm-dynamic",
      executionMode: "paper-only",
      supportsLiveExecution: false,
      supportsPaperExecution: true,
      supportsShadowRecording: true,
      supportsBinSlices: false,
      supportsActiveTickFeeEstimate: false,
      supportsAutoCompound: false,
      maxBinsOrTicksPerPosition: 0,
      defaultMinRangeHalfWidthPct: 0,
      feeClaimModel: "claimable-fees",
      dataSources: ["damm-v2-datapi", "meteora-datapi", "dexscreener", "solana-rpc", "jupiter"],
    });
    for (const id of VENUE_IDS) {
      expect(Object.keys(VENUE_REGISTRY[id]).sort()).toEqual([...EXPECTED_REGISTRY_FIELDS].sort());
    }
    for (const id of ["raydium-amm-v4", "raydium-cpmm"] as const) {
      expect(venueById(id).execution).toBeNull();
      expect(venueById(id).poolKind).toBe("constant-product");
      expect(VENUE_REGISTRY).not.toHaveProperty(id);
    }
  });
});
