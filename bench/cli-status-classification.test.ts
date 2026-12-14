import { describe, expect, it } from "vitest";
import {
  classifyStrandedSettlement,
  decimalsFailureState,
  isExpiredUnresolvedSettlement,
} from "../cli/status.js";

const base = {
  priceState: "ok" as const,
  priceUsd: 1,
  decimalsState: "ok" as const,
  decimals: 6,
  amountAtomic: "1500000", // 1.5 tokens × $1 = $1.50
  dustUsd: 0.1,
};

describe("classifyStrandedSettlement (issue #183 three-channel split)", () => {
  it("classifies priceable value at/above the dust cutoff as stranded with USD value", () => {
    expect(classifyStrandedSettlement(base)).toEqual({ kind: "stranded", valueUsd: 1.5 });
  });

  it("classifies priceable value below the dust cutoff as dust (excluded)", () => {
    expect(
      classifyStrandedSettlement({ ...base, amountAtomic: "50000" }), // $0.05
    ).toEqual({ kind: "dust", valueUsd: 0.05 });
  });

  it("is stranded at exactly the dust cutoff", () => {
    expect(
      classifyStrandedSettlement({ ...base, amountAtomic: "100000" }), // $0.10
    ).toEqual({ kind: "stranded", valueUsd: 0.1 });
  });

  it("classifies a PRICE typed failure (provider outage) as unavailable", () => {
    expect(classifyStrandedSettlement({ ...base, priceState: "unavailable", priceUsd: 0 })).toEqual(
      { kind: "unavailable" },
    );
  });

  it("classifies a DECIMALS typed failure (RPC outage) as unavailable, not unpriceable", () => {
    expect(
      classifyStrandedSettlement({ ...base, decimalsState: "unavailable", decimals: 0 }),
    ).toEqual({ kind: "unavailable" });
  });

  it("classifies a genuinely unpriceable token (no price) as unpriceable", () => {
    expect(classifyStrandedSettlement({ ...base, priceState: "unpriceable", priceUsd: 0 })).toEqual(
      { kind: "unpriceable" },
    );
  });

  it("classifies a decimals defect (malformed mint) as unpriceable", () => {
    expect(
      classifyStrandedSettlement({ ...base, decimalsState: "unpriceable", decimals: 0 }),
    ).toEqual({ kind: "unpriceable" });
  });

  it("classifies a non-finite amount as unpriceable, never silently invisible", () => {
    expect(classifyStrandedSettlement({ ...base, amountAtomic: "not-a-number" })).toEqual({
      kind: "unpriceable",
    });
  });

  it("classifies a terminal job whose wallet mint balance is 0 as recovered, not stranded", () => {
    // Field forensic 2026-12-13: mis-minted phantom jobs reported $792 of
    // stranded value for tokens the wallet did not hold. A known zero balance
    // is definitive: nothing is stranded.
    expect(classifyStrandedSettlement({ ...base, walletBalanceAtomic: 0n })).toEqual({
      kind: "recovered",
    });
  });

  it("a known zero wallet balance wins even when the price channel is unavailable", () => {
    expect(
      classifyStrandedSettlement({
        ...base,
        priceState: "unavailable",
        priceUsd: 0,
        walletBalanceAtomic: 0n,
      }),
    ).toEqual({ kind: "recovered" });
  });

  it("keeps the price classification when the wallet balance is positive or unknown", () => {
    expect(classifyStrandedSettlement({ ...base, walletBalanceAtomic: 1_500_000n })).toEqual({
      kind: "stranded",
      valueUsd: 1.5,
    });
    expect(classifyStrandedSettlement({ ...base, walletBalanceAtomic: null })).toEqual({
      kind: "stranded",
      valueUsd: 1.5,
    });
    expect(classifyStrandedSettlement({ ...base })).toEqual({ kind: "stranded", valueUsd: 1.5 });
  });

  it("prefers unavailable over unpriceable when both channels are broken", () => {
    // A provider outage must never be reported as worthless dust even if the
    // mint is also unquotable.
    expect(
      classifyStrandedSettlement({
        ...base,
        priceState: "unavailable",
        priceUsd: 0,
        decimalsState: "unpriceable",
        decimals: 0,
      }),
    ).toEqual({ kind: "unavailable" });
  });
});

describe("isExpiredUnresolvedSettlement", () => {
  const broadcastUnpriced = {
    status: "terminal" as const,
    txSignature: "sig-1",
    outputUsd: null,
    finalizedAt: null,
  };

  it("lists a terminal broadcast with no priced output and no finalization", () => {
    expect(isExpiredUnresolvedSettlement(broadcastUnpriced)).toBe(true);
  });

  it("excludes a finalized row — finalization already reconciled it", () => {
    expect(isExpiredUnresolvedSettlement({ ...broadcastUnpriced, finalizedAt: 123 })).toBe(false);
  });

  it("excludes rows with priced output, no broadcast, or a non-terminal status", () => {
    expect(isExpiredUnresolvedSettlement({ ...broadcastUnpriced, outputUsd: 5 })).toBe(false);
    expect(isExpiredUnresolvedSettlement({ ...broadcastUnpriced, txSignature: null })).toBe(false);
    expect(isExpiredUnresolvedSettlement({ ...broadcastUnpriced, status: "confirmed" })).toBe(
      false,
    );
  });
});

describe("decimalsFailureState (issue #183 adapter error surface)", () => {
  it("maps the adapter's unresolvable-mint error to unpriceable, not unavailable", () => {
    // getTokenDecimals raises the SAME typed error for an RPC outage and for
    // a genuinely unresolvable mint; only the message distinguishes them. A
    // permanent unresolvable result must never say "retry later".
    expect(
      decimalsFailureState(
        new Error("Cannot resolve decimals for mint 8NR8R2dJ... via Helius or standard RPC"),
      ),
    ).toBe("unpriceable");
  });

  it("maps other typed failures (RPC outage) to unavailable", () => {
    expect(decimalsFailureState(new Error("fetch failed"))).toBe("unavailable");
    expect(decimalsFailureState(new Error("request timed out after 10000ms"))).toBe("unavailable");
    expect(decimalsFailureState(null)).toBe("unavailable");
  });
});
