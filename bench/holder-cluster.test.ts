/**
 * holder-cluster: opt-in pre-rug ENTER screen + RugCheck extended parsing.
 *
 * Failure modes covered: unknown facts blocking by default (they must fail
 * OPEN outside strict lanes), major pairs being screened, a material ticket
 * being ignored when LP providers are thin, and parser regressions silently
 * dropping the new optional fields.
 */
import { describe, expect, it } from "vitest";
import {
  holderClusterVerdict,
  type HolderClusterConfig,
  type HolderClusterContext,
} from "../engine/holder-cluster.js";
import { parseRugCheckReport, type RugCheckReport } from "../engine/rugcheck-service.js";

function makeReport(overrides: Partial<RugCheckReport> = {}): RugCheckReport {
  return {
    mint: "Mint1111111111111111111111111111111111111111",
    scoreNormalised: 10,
    rugged: false,
    mintAuthority: null,
    freezeAuthority: null,
    tokenMetaMutable: false,
    totalHolders: 10_000,
    topHolders: [],
    risks: [],
    top10HolderPct: 20,
    dangerRiskCount: 0,
    totalLpProviders: 20,
    marketLiquidityUsd: 1_000_000,
    lowLpProviderRisk: false,
    insiderPct: 5,
    singleOwnerPct: 8,
    ...overrides,
  };
}

function makeContext(overrides: Partial<HolderClusterContext> = {}): HolderClusterContext {
  return {
    mcapUsd: 5_000_000,
    ticketUsd: 100,
    poolTvlUsd: 100_000,
    isMajorPair: false,
    ...overrides,
  };
}

const config: HolderClusterConfig = { enabled: true };

describe("parseRugCheckReport extended fields", () => {
  it("parses LP providers, liquidity and derives insider/single-owner shares", () => {
    const parsed = parseRugCheckReport({
      mint: "Mint1111111111111111111111111111111111111111",
      score_normalised: 20,
      rugged: false,
      token: { mintAuthority: null, freezeAuthority: null },
      tokenMeta: { mutable: false },
      totalHolders: 500,
      topHolders: [
        { address: "A", owner: "O1", pct: 10, insider: true },
        { address: "B", owner: "O2", pct: 8, insider: false },
        { address: "C", owner: "O1", pct: 5, insider: false },
      ],
      risks: [{ name: "Low LP Providers", value: "", description: "", level: "warn" }],
      totalLPProviders: 3,
      totalMarketLiquidity: 50_000,
      ownerPercentage: 12,
    });
    expect(parsed).not.toBeNull();
    expect(parsed).toMatchObject({
      top10HolderPct: 23,
      totalLpProviders: 3,
      marketLiquidityUsd: 50_000,
      lowLpProviderRisk: true,
      insiderPct: 10,
      singleOwnerPct: 12,
    });
  });

  it("falls back to the largest owner cluster when no ownerPercentage exists", () => {
    const parsed = parseRugCheckReport({
      mint: "Mint1111111111111111111111111111111111111111",
      token: {},
      tokenMeta: {},
      topHolders: [
        { address: "A", owner: "O1", pct: 10, insider: true },
        { address: "B", owner: "O2", pct: 8, insider: false },
        { address: "C", owner: "O1", pct: 5, insider: true },
      ],
      risks: [],
      totalLPProviders: 4,
    });
    expect(parsed?.singleOwnerPct).toBe(15);
    expect(parsed?.insiderPct).toBe(15);
  });

  it("prefers explicit scalar fields over every derivation", () => {
    const parsed = parseRugCheckReport({
      mint: "Mint1111111111111111111111111111111111111111",
      token: {},
      tokenMeta: {},
      topHolders: [{ address: "A", owner: "O1", pct: 90, insider: true }],
      risks: [],
      totalLPProviders: 1,
      lowLpProviderRisk: false,
      insiderPct: 1,
      singleOwnerPct: 2,
      totalMarketLiquidity: 123,
    });
    expect(parsed).toMatchObject({
      lowLpProviderRisk: false,
      insiderPct: 1,
      singleOwnerPct: 2,
      totalLpProviders: 1,
      marketLiquidityUsd: 123,
    });
  });

  it("keeps all-null insider flags unknown rather than a known zero", () => {
    const parsed = parseRugCheckReport({
      mint: "Mint1111111111111111111111111111111111111111",
      token: {},
      tokenMeta: {},
      topHolders: [{ address: "A", owner: null, pct: 5, insider: null }],
      risks: [],
    });
    expect(parsed?.insiderPct).toBeNull();
    // A missing owner cannot be clustered by address: the derived cluster
    // share stays unknown instead of presenting a per-address lower bound.
    expect(parsed?.singleOwnerPct).toBeNull();
  });

  it("keeps a partially classified insider set unknown", () => {
    const parsed = parseRugCheckReport({
      mint: "Mint1111111111111111111111111111111111111111",
      token: {},
      tokenMeta: {},
      topHolders: [
        { address: "A", owner: null, pct: 10, insider: true },
        { address: "B", owner: null, pct: 8, insider: null },
      ],
      risks: [],
    });
    // B may also be an insider, so A's 10% cannot stand in for the full share.
    expect(parsed?.insiderPct).toBeNull();
  });
});

describe("holderClusterVerdict", () => {
  it("is inert when disabled and skips major pairs", () => {
    expect(
      holderClusterVerdict(makeReport({ rugged: true }), makeContext(), { enabled: false })
        .blockEnter,
    ).toBe(false);
    const major = holderClusterVerdict(
      makeReport({ top10HolderPct: 99 }),
      makeContext({ isMajorPair: true }),
      config,
    );
    expect(major.blockEnter).toBe(false);
    expect(major.reason).toBe("major pair");
  });

  it("blocks a rugged token first", () => {
    const verdict = holderClusterVerdict(makeReport({ rugged: true }), makeContext(), config);
    expect(verdict.blockEnter).toBe(true);
    expect(verdict.blockers).toEqual(["rugged"]);
  });

  it("blocks concentration, insider share and single-owner clusters independently", () => {
    expect(
      holderClusterVerdict(makeReport({ top10HolderPct: 70 }), makeContext(), config).blockers.join(
        " ",
      ),
    ).toContain("top10 holders");
    expect(
      holderClusterVerdict(makeReport({ insiderPct: 25 }), makeContext(), config).blockers.join(
        " ",
      ),
    ).toContain("insider");
    expect(
      holderClusterVerdict(makeReport({ singleOwnerPct: 20 }), makeContext(), config).blockers.join(
        " ",
      ),
    ).toContain("single owner cluster");
  });

  it("binds the LP-provider floor only when the ticket is material to TVL", () => {
    const material = holderClusterVerdict(
      makeReport({ totalLpProviders: 5 }),
      makeContext({ ticketUsd: 3_000, poolTvlUsd: 100_000 }), // 3% of TVL
      config,
    );
    expect(material.blockEnter).toBe(true);
    expect(material.blockers.join(" ")).toContain("5 LP providers");

    const immaterial = holderClusterVerdict(
      makeReport({ totalLpProviders: 5 }),
      makeContext({ ticketUsd: 500, poolTvlUsd: 100_000 }), // 0.5% of TVL
      config,
    );
    expect(immaterial.blockEnter).toBe(false);
  });

  it("blocks a low-LP-provider risk flag with a material ticket", () => {
    const verdict = holderClusterVerdict(
      makeReport({ lowLpProviderRisk: true }),
      makeContext({ ticketUsd: 3_000, poolTvlUsd: 100_000 }),
      config,
    );
    expect(verdict.blockEnter).toBe(true);
    expect(verdict.blockers.join(" ")).toContain("low LP-provider risk");
  });

  it("blocks an unknown low-LP flag with a material ticket in a strict lane", () => {
    const strict: HolderClusterConfig = { enabled: true, strictLanes: ["runner"] };
    const unknown = holderClusterVerdict(
      makeReport({ lowLpProviderRisk: null }),
      makeContext({ ticketUsd: 5_000, poolTvlUsd: 100_000, lane: "runner" }),
      strict,
    );
    expect(unknown.unknownSignals).toContain("lowLpProviderRisk");
    expect(unknown.blockEnter).toBe(true);

    const explicitFalse = holderClusterVerdict(
      makeReport({ lowLpProviderRisk: false }),
      makeContext({ ticketUsd: 5_000, poolTvlUsd: 100_000, lane: "runner" }),
      strict,
    );
    expect(explicitFalse.unknownSignals).not.toContain("lowLpProviderRisk");
    expect(explicitFalse.blockEnter).toBe(false);

    // An immaterial ticket cannot bind the LP checks → unknown stays fail-open.
    const immaterial = holderClusterVerdict(
      makeReport({ lowLpProviderRisk: null }),
      makeContext({ ticketUsd: 500, poolTvlUsd: 100_000, lane: "runner" }),
      strict,
    );
    expect(immaterial.unknownSignals).not.toContain("lowLpProviderRisk");
    expect(immaterial.blockEnter).toBe(false);
  });

  it("fails open on unknown facts in normal lanes but closed in strict lanes", () => {
    const context = makeContext({ mcapUsd: null, poolTvlUsd: 100_000 });
    const normal = holderClusterVerdict(null, context, config);
    expect(normal.blockEnter).toBe(false);
    expect(normal.unknownSignals).toEqual([
      "top10HolderPct",
      "insiderPct",
      "singleOwnerPct",
      "totalLpProviders",
    ]);
    expect(normal.reason).toContain("unknown:");

    const strict: HolderClusterConfig = { enabled: true, strictLanes: ["runner"] };
    const strictVerdict = holderClusterVerdict(null, { ...context, lane: "runner" }, strict);
    expect(strictVerdict.blockEnter).toBe(true);
    expect(strictVerdict.blockers.join(" ")).toContain("strict lane");

    const otherLane = holderClusterVerdict(null, { ...context, lane: "normal" }, strict);
    expect(otherLane.blockEnter).toBe(false);
  });

  it("allows a healthy distribution and echoes mcap for audit", () => {
    const verdict = holderClusterVerdict(makeReport(), makeContext({ mcapUsd: 2_000_000 }), config);
    expect(verdict).toMatchObject({
      blockEnter: false,
      reason: "holder clustering within limits",
      marketCapUsd: 2_000_000,
      ticketTvlPct: 0.001,
    });
  });
});
