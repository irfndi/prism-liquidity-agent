/**
 * Typed venue protocol capabilities registry (W3-VENUES-DEDUP).
 *
 * This is the single in-repo, versioned source of truth for Solana LP venue
 * protocol constants and execution-mode capabilities. It is deliberately
 * code, never a remote JSON fetch: protocol safety (program IDs, liquidity
 * model, executable mode) must not depend on network availability or
 * third-party metadata.
 *
 * Architectural boundary:
 * - user/profile settings -> `.env` / `config.toml`
 * - secrets -> `.env`
 * - AI model metadata -> System One registry
 * - venue protocol constants/capabilities -> THIS module
 *
 * Non-Meteora-DLMM venues are `paper-only` by construction. `isLiveExecutionSupported`
 * and `assertVenueExecutionMode` fail closed so enabling live execution on a
 * paper-only venue is impossible without an explicit registry change.
 */

export type VenueId =
  | "meteora-dlmm"
  | "meteora-dlmm-pro"
  | "raydium-clmm"
  | "orca-whirlpool"
  | "meteora-damm-v2";

type VenueLiquidityModel = "dlmm-bins" | "clmm-ticks" | "cpmm-dynamic";

type VenueExecutionMode = "live-and-paper" | "paper-only";

type VenueFeeClaimModel = "claimable-fees" | "embedded-in-lp";

type VenueDataSource =
  | "meteora-datapi"
  | "damm-v2-datapi"
  | "dlmm-pro-api"
  | "raydium-api-v3"
  | "orca-api-v2"
  | "dexscreener"
  | "geckoterminal"
  | "solana-rpc"
  | "jupiter";

interface VenueCapabilitySpec {
  readonly id: VenueId;
  readonly displayName: string;
  readonly programId: string;
  readonly liquidityModel: VenueLiquidityModel;
  readonly executionMode: VenueExecutionMode;
  readonly supportsLiveExecution: boolean;
  readonly supportsPaperExecution: boolean;
  readonly supportsShadowRecording: boolean;
  readonly supportsBinSlices: boolean;
  readonly supportsActiveTickFeeEstimate: boolean;
  readonly supportsAutoCompound: boolean;
  readonly maxBinsOrTicksPerPosition: number;
  readonly defaultMinRangeHalfWidthPct: number;
  readonly feeClaimModel: VenueFeeClaimModel;
  readonly dataSources: ReadonlyArray<VenueDataSource>;
}

/** Bump when a capability/execution-mode change alters consumer semantics. */
export const VENUE_REGISTRY_VERSION = 1 as const;

export const VENUE_IDS: ReadonlyArray<VenueId> = [
  "meteora-dlmm",
  "meteora-dlmm-pro",
  "raydium-clmm",
  "orca-whirlpool",
  "meteora-damm-v2",
];

const VENUE_REGISTRY_RECORD: Readonly<Record<VenueId, VenueCapabilitySpec>> = {
  "meteora-dlmm": {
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
    // MAX_SINGLE_POSITION_WIDTH_BINS (engine/strategy-service.ts) caps width.
    maxBinsOrTicksPerPosition: 70,
    // MIN_RANGE_HALF_WIDTH_PCT default (5% price coverage).
    defaultMinRangeHalfWidthPct: 0.05,
    feeClaimModel: "claimable-fees",
    dataSources: ["meteora-datapi", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
  },
  "meteora-dlmm-pro": {
    id: "meteora-dlmm-pro",
    displayName: "Meteora DLMM Pro",
    programId: "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n",
    liquidityModel: "clmm-ticks",
    // Deliberately paper-only. The opt-in live canary lane
    // (`DLMM_PRO_LIVE_ENABLED=true && !PAPER_TRADING`, Slice 4) bypasses this
    // registry by design and is never enabled here; promotion to a
    // live-and-paper registry entry is approval-gated (docs/dlmm-pro-live.md).
    executionMode: "paper-only",
    supportsLiveExecution: false,
    supportsPaperExecution: true,
    supportsShadowRecording: true,
    supportsBinSlices: false,
    supportsActiveTickFeeEstimate: true,
    supportsAutoCompound: false,
    // Multi-range NFT positions are bounded to 45 ranges on DLMM Pro.
    maxBinsOrTicksPerPosition: 45,
    // Matches DLMM_PRO_PAPER_RANGE_HALF_WIDTH_PCT default (0.15).
    defaultMinRangeHalfWidthPct: 0.15,
    feeClaimModel: "claimable-fees",
    dataSources: ["dlmm-pro-api", "solana-rpc", "jupiter"],
  },
  "raydium-clmm": {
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
    // Matches RAYDIUM_PAPER_RANGE_HALF_WIDTH_PCT default (0.15).
    defaultMinRangeHalfWidthPct: 0.15,
    feeClaimModel: "claimable-fees",
    dataSources: ["raydium-api-v3", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
  },
  "orca-whirlpool": {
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
    // Matches ORCA_PAPER_RANGE_HALF_WIDTH_PCT default (0.15).
    defaultMinRangeHalfWidthPct: 0.15,
    feeClaimModel: "claimable-fees",
    dataSources: ["orca-api-v2", "dexscreener", "geckoterminal", "solana-rpc", "jupiter"],
  },
  "meteora-damm-v2": {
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
    // Full-range dynamic CP: there is no ranged bin/tick position bound.
    maxBinsOrTicksPerPosition: 0,
    defaultMinRangeHalfWidthPct: 0,
    feeClaimModel: "claimable-fees",
    dataSources: ["damm-v2-datapi", "meteora-datapi", "dexscreener", "solana-rpc", "jupiter"],
  },
};

export const VENUE_REGISTRY: Readonly<Record<VenueId, VenueCapabilitySpec>> = VENUE_REGISTRY_RECORD;

const VENUE_BY_ID: ReadonlyMap<string, VenueCapabilitySpec> = new Map(
  VENUE_IDS.map((id) => [id, VENUE_REGISTRY_RECORD[id]]),
);

/**
 * Capability spec for a known venue id. Unknown runtime ids fail closed to
 * null (never default to Meteora DLMM).
 */
export function getVenueSpec(id: string): VenueCapabilitySpec | null {
  return VENUE_BY_ID.get(id) ?? null;
}

/** All registered venue specs in stable registry order. */
export function listVenues(): ReadonlyArray<VenueCapabilitySpec> {
  return VENUE_IDS.map((id) => VENUE_REGISTRY_RECORD[id]);
}

/**
 * Fail-closed live-execution guard. True only for a registered venue whose
 * execution mode is `live-and-paper` AND whose live capability is explicitly
 * true. Unknown ids and paper-only venues return false.
 */
export function isLiveExecutionSupported(id: string): boolean {
  const spec = getVenueSpec(id);
  return (
    spec !== null && spec.executionMode === "live-and-paper" && spec.supportsLiveExecution === true
  );
}

/**
 * Assert that `id` may run in the requested mode. Paper mode requires
 * `supportsPaperExecution`; live mode requires the fail-closed live gate
 * (paper-only venues always throw). Unknown venues and non-boolean modes
 * fail closed. Returns the spec on success.
 */
export function assertVenueExecutionMode(id: string, paperTrading: boolean): VenueCapabilitySpec {
  const spec = getVenueSpec(id);
  if (spec === null) {
    throw new Error(`[venue-registry] unknown venue id: ${String(id)}`);
  }
  if (paperTrading === true) {
    if (!spec.supportsPaperExecution) {
      throw new Error(`[venue-registry] ${spec.id} does not support paper execution`);
    }
    return spec;
  }
  if (paperTrading !== false) {
    throw new Error(
      `[venue-registry] ${spec.id} execution mode input must be a boolean (paperTrading)`,
    );
  }
  if (!isLiveExecutionSupported(spec.id)) {
    throw new Error(
      `[venue-registry] ${spec.id} is ${spec.executionMode}; live execution is disabled by construction`,
    );
  }
  return spec;
}
