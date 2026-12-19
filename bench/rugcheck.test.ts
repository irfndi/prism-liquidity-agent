import { describe, it, expect, vi, afterEach } from "vitest";
import {
  clearRugCheckReportCache,
  getCachedRugCheckReport,
  parseRugCheckReport,
  getRugCheckReport,
} from "../engine/rugcheck-service.js";

// Live-verified payload (2026-08-05, ANTFUN CWZ6BsdnjkDVTGkmL6bGbJXXig6ceef12KvyGQW14cMt):
// score_normalised 56 = RISKY (higher=riskier); has danger risks + topHolders.
const LIVE_RISKY = {
  mint: "CWZ6BsdnjkDVTGkmL6bGbJXXig6ceef12KvyGQW14cMt",
  token: { mintAuthority: null, freezeAuthority: null, decimals: 6 },
  tokenMeta: { name: "AntFun", symbol: "ANTFUN", mutable: false },
  topHolders: [
    {
      address: "hA1",
      amount: 1000,
      decimals: 6,
      pct: 31.8,
      uiAmount: 1000,
      owner: "o1",
      insider: false,
    },
    {
      address: "hA2",
      amount: 500,
      decimals: 6,
      pct: 12.0,
      uiAmount: 500,
      owner: "o2",
      insider: null,
    },
    {
      address: "hA3",
      amount: 300,
      decimals: 6,
      pct: 5.0,
      uiAmount: 300,
      owner: null,
      insider: true,
    },
  ],
  risks: [
    {
      name: "Large Amount of LP Unlocked",
      value: "100.00%",
      description:
        "A large amount of LP tokens are unlocked, allowing the owner to remove liquidity at any point.",
      score: 11000,
      level: "danger",
    },
    {
      name: "Mutable metadata",
      value: "Yes",
      description: "The token metadata is mutable.",
      score: 500,
      level: "warn",
    },
  ],
  score: 15218,
  score_normalised: 56,
  rugged: false,
  totalHolders: 1234,
};

// Live-verified payload (2026-08-05, JitoSOL J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn):
// mint authority still enabled → danger; top-10 = 32.5%; normalised 71.
const LIVE_JITO = {
  mint: "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn",
  token: { mintAuthority: "MINT_AUTH_ADDR", freezeAuthority: null },
  tokenMeta: { mutable: true },
  topHolders: [
    { address: "hj1", amount: 1, decimals: 9, pct: 10.0, owner: "oj1", insider: false },
    { address: "hj2", amount: 1, decimals: 9, pct: 9.0, owner: null, insider: false },
    { address: "hj3", amount: 1, decimals: 9, pct: 8.0, owner: null, insider: false },
    { address: "hj4", amount: 1, decimals: 9, pct: 5.5, owner: null, insider: false },
  ],
  risks: [
    {
      name: "Mint Authority still enabled",
      value: "Yes",
      description: "The mint authority is still set.",
      score: 20000,
      level: "danger",
    },
  ],
  score: 50101,
  score_normalised: 71,
  rugged: false,
  totalHolders: 549967,
};

describe("parseRugCheckReport", () => {
  it("parses the live-verified risky payload", () => {
    const r = parseRugCheckReport(LIVE_RISKY);
    expect(r).not.toBeNull();
    expect(r!.mint).toBe("CWZ6BsdnjkDVTGkmL6bGbJXXig6ceef12KvyGQW14cMt");
    expect(r!.scoreNormalised).toBe(56);
    expect(r!.rugged).toBe(false);
    expect(r!.mintAuthority).toBeNull();
    expect(r!.freezeAuthority).toBeNull();
    expect(r!.tokenMetaMutable).toBe(false);
    expect(r!.totalHolders).toBe(1234);
    expect(r!.dangerRiskCount).toBe(1);
    expect(r!.risks.map((x) => x.level)).toEqual(["danger", "warn"]);
  });

  it("computes top-10 holder concentration", () => {
    const r = parseRugCheckReport(LIVE_RISKY)!;
    expect(r.top10HolderPct).toBeCloseTo(31.8 + 12.0 + 5.0, 6);
    expect(r.topHolders.length).toBe(3);
  });

  it("parses a mint-authority-enabled report", () => {
    const r = parseRugCheckReport(LIVE_JITO)!;
    expect(r.mintAuthority).toBe("MINT_AUTH_ADDR");
    expect(r.dangerRiskCount).toBe(1);
    expect(r.top10HolderPct).toBeCloseTo(32.5, 6);
    expect(r.scoreNormalised).toBe(71);
  });

  it("returns null for non-object / mint-less payloads", () => {
    expect(parseRugCheckReport(null)).toBeNull();
    expect(parseRugCheckReport({})).toBeNull();
    expect(parseRugCheckReport({ mint: 42 })).toBeNull();
    expect(parseRugCheckReport({ mint: "" })).toBeNull();
  });

  it("degrades missing fields to null/empty", () => {
    const r = parseRugCheckReport({ mint: "abc" })!;
    expect(r.scoreNormalised).toBeNull();
    expect(r.totalHolders).toBeNull();
    expect(r.top10HolderPct).toBeNull();
    expect(r.dangerRiskCount).toBe(0);
    expect(r.tokenMetaMutable).toBeNull();
  });

  it("keeps every derived share unknown when a holder entry is discarded", () => {
    const withNullEntry = parseRugCheckReport({
      mint: "abc",
      topHolders: [{ address: "A", pct: 10, insider: true }, null],
    })!;
    // The parseable holder alone would understate concentration; a discarded
    // entry means the population is incomplete, so every derived share is
    // unknown — top-10, insider, and single-owner alike.
    expect(withNullEntry.topHolders).toHaveLength(1);
    expect(withNullEntry.top10HolderPct).toBeNull();
    expect(withNullEntry.insiderPct).toBeNull();
    expect(withNullEntry.singleOwnerPct).toBeNull();

    const withUnusablePct = parseRugCheckReport({
      mint: "abc",
      topHolders: [
        { address: "A", pct: 10, insider: true },
        { address: "B", pct: "not-a-number", insider: false },
      ],
    })!;
    expect(withUnusablePct.insiderPct).toBeNull();
    expect(withUnusablePct.top10HolderPct).toBeNull();
    expect(withUnusablePct.singleOwnerPct).toBeNull();

    const withMissingAddress = parseRugCheckReport({
      mint: "abc",
      topHolders: [
        { address: "A", pct: 10, insider: true },
        { address: "", pct: 5, insider: true },
      ],
    })!;
    expect(withMissingAddress.insiderPct).toBeNull();
    expect(withMissingAddress.top10HolderPct).toBeNull();
    expect(withMissingAddress.singleOwnerPct).toBeNull();
  });

  it("does not post a known owner share from a discarded holder entry", () => {
    // Regression: the discarded holder shares owner "O" with the kept one, so
    // summing the survivors (10) would understate the cluster (30 when the
    // address is valid). The derived share must stay unknown instead.
    const discarded = parseRugCheckReport({
      mint: "abc",
      topHolders: [
        { address: "A", owner: "O", pct: 10 },
        { address: "", owner: "O", pct: 20 },
      ],
    })!;
    expect(discarded.singleOwnerPct).toBeNull();
    expect(discarded.top10HolderPct).toBeNull();

    const complete = parseRugCheckReport({
      mint: "abc",
      topHolders: [
        { address: "A", owner: "O", pct: 10 },
        { address: "B", owner: "O", pct: 20 },
      ],
    })!;
    expect(complete.singleOwnerPct).toBe(30);
    expect(complete.top10HolderPct).toBe(30);
  });

  it("keeps explicit owner-share scalars ahead of an incomplete derivation", () => {
    for (const explicit of [{ singleOwnerPct: 42 }, { ownerPercentage: 42 }]) {
      const r = parseRugCheckReport({
        mint: "abc",
        topHolders: [{ address: "A", owner: "O", pct: 10 }, { address: "" }],
        ...explicit,
      })!;
      expect(r.singleOwnerPct).toBe(42);
      expect(r.top10HolderPct).toBeNull();
    }
  });

  it("keeps the derived owner cluster unknown when a holder owner is blank", () => {
    // Regression (#discussion_r4987435442): a valid address/pct row with a
    // blank owner used to be grouped under the shared "" key, letting unrelated
    // holders fabricate a single-owner cluster and block an eligible entry.
    for (const blankOwner of ["", "   ", null, undefined]) {
      const r = parseRugCheckReport({
        mint: "blank-owner-mint",
        topHolders: [
          { address: "holder-A", owner: blankOwner, pct: 10, insider: true },
          { address: "holder-B", owner: blankOwner, pct: 10, insider: false },
        ],
      })!;
      expect(r.singleOwnerPct).toBeNull();
      // Blank owners do not invalidate row-level facts: top-10 and insider
      // stay measured from the valid address/pct/insider fields.
      expect(r.top10HolderPct).toBe(20);
      expect(r.insiderPct).toBe(10);
    }
  });

  it("does not post a known owner cluster beside a blank-owner holder", () => {
    const mixed = parseRugCheckReport({
      mint: "mixed-owner-mint",
      topHolders: [
        { address: "holder-A", owner: "owner-cluster", pct: 10 },
        { address: "holder-B", owner: "  ", pct: 20 },
      ],
    })!;
    // The blank-owner holder may belong to the same cluster, so the known 10%
    // must not be posted as the measured largest cluster.
    expect(mixed.singleOwnerPct).toBeNull();
    expect(mixed.top10HolderPct).toBe(30);

    const owned = parseRugCheckReport({
      mint: "owned-cluster-mint",
      topHolders: [
        { address: "holder-A", owner: "owner-cluster", pct: 10 },
        { address: "holder-B", owner: "owner-cluster", pct: 20 },
      ],
    })!;
    expect(owned.singleOwnerPct).toBe(30);
  });

  it("keeps explicit owner-share scalars ahead of a blank-owner holder", () => {
    for (const explicit of [{ singleOwnerPct: 42 }, { ownerPercentage: 42 }]) {
      const r = parseRugCheckReport({
        mint: "blank-owner-explicit-mint",
        topHolders: [
          { address: "holder-A", owner: "", pct: 10 },
          { address: "holder-B", pct: 20 },
        ],
        ...explicit,
      })!;
      expect(r.singleOwnerPct).toBe(42);
      expect(r.top10HolderPct).toBe(30);
    }
  });

  it("reports the derived insider share only for a fully classified population", () => {
    const r = parseRugCheckReport({
      mint: "abc",
      topHolders: [
        { address: "A", pct: 10, insider: true },
        { address: "B", pct: 5, insider: false },
        { address: "C", pct: 2, insider: true },
      ],
    })!;
    expect(r.insiderPct).toBeCloseTo(12, 9);
    // An explicit scalar keeps precedence even when the holder list is partial.
    const explicit = parseRugCheckReport({
      mint: "abc",
      insiderPct: 42,
      topHolders: [{ address: "A", pct: 10, insider: true }, null],
    })!;
    expect(explicit.insiderPct).toBe(42);
  });
});

describe("getRugCheckReport", () => {
  it("returns null on HTTP error (fail-open)", async () => {
    const fetchImpl = async () => new Response("{}", { status: 404 });
    expect(await getRugCheckReport("abc", { fetchImpl })).toBeNull();
  });

  it("returns null on unparseable body", async () => {
    const fetchImpl = async () => new Response(JSON.stringify({}), { status: 200 });
    expect(await getRugCheckReport("abc", { fetchImpl })).toBeNull();
  });

  it("returns a parsed report on a valid payload", async () => {
    const fetchImpl = async () => new Response(JSON.stringify(LIVE_JITO), { status: 200 });
    const r = await getRugCheckReport("J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn", {
      fetchImpl,
    });
    expect(r).not.toBeNull();
    expect(r!.mintAuthority).toBe("MINT_AUTH_ADDR");
  });

  it("hits the /tokens/{mint}/report endpoint", async () => {
    let calledUrl = "";
    const fetchImpl = async (input: string | URL | Request) => {
      // SAFETY: The value is intentionally opaque at this boundary and is validated by the enclosing parser or schema before domain use.
      calledUrl = String(input as unknown);
      return new Response(JSON.stringify(LIVE_RISKY), { status: 200 });
    };
    await getRugCheckReport("abc123", { fetchImpl, baseUrl: "https://x.example/v1" });
    expect(calledUrl).toBe("https://x.example/v1/tokens/abc123/report");
  });
});

describe("getCachedRugCheckReport", () => {
  afterEach(() => {
    clearRugCheckReportCache();
    vi.useRealTimers();
  });

  it("retries a cached failure after its short retry TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let calls = 0;
    const fetchImpl = async () => {
      calls += 1;
      return calls === 1
        ? new Response("{}", { status: 404 })
        : new Response(JSON.stringify(LIVE_JITO), { status: 200 });
    };

    expect(await getCachedRugCheckReport("retry-mint", { fetchImpl })).toBeNull();
    expect(await getCachedRugCheckReport("retry-mint", { fetchImpl })).toBeNull();
    expect(calls).toBe(1);

    vi.setSystemTime(Date.now() + 61_000);
    expect(await getCachedRugCheckReport("retry-mint", { fetchImpl })).not.toBeNull();
    expect(calls).toBe(2);
  });

  it("refetches a clean report after the success TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    let calls = 0;
    const cleanReport = {
      ...LIVE_JITO,
      token: { mintAuthority: null, freezeAuthority: null },
      risks: [],
    };
    const fetchImpl = async () => {
      calls += 1;
      return new Response(JSON.stringify(cleanReport), { status: 200 });
    };

    await getCachedRugCheckReport("clean-mint", { fetchImpl });
    await getCachedRugCheckReport("clean-mint", { fetchImpl });
    expect(calls).toBe(1);

    vi.setSystemTime(Date.now() + 61 * 60_000);
    await getCachedRugCheckReport("clean-mint", { fetchImpl });
    expect(calls).toBe(2);
  });
});
