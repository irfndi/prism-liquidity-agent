import { describe, expect, it, vi } from "vitest";
import { Effect } from "effect";
import { generateKeyPairSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import bs58 from "bs58";
import { Keypair, MessageV0, ComputeBudgetProgram, VersionedTransaction } from "@solana/web3.js";
import { evaluateAgentProposal, evaluateRisk, type RiskConfig } from "../engine/risk-service.js";
import type { RiskContext } from "../engine/services.js";
import type {
  AgentDecision,
  AgentProposal,
  JsonValue,
  SettlementJobRecord,
} from "../engine/types.js";
import { defaultAppConfig, asOwner, makeAdapter, makeDb, makePosition } from "./helpers.js";
import { commitProposalDecision } from "../engine/cycle/program-policy.js";
import { decisionChangesExecutableBehavior } from "../engine/cycle/proposal-dispatch.js";
import {
  persistenceFailedJob,
  resolveBroadcastSettlement,
  retryPendingChunkRemainder,
} from "../engine/autonomous/settlement-retry.js";
import { sweepOrphanSettlements } from "../engine/autonomous-runtime.js";
import { fetchGoPlusTokenSecurity } from "../engine/goplus-token-security.js";
import { consultTokenRisks, clearTokenRiskCache } from "../engine/token-risk-service.js";
import { isProcessAlive } from "../engine/lock-record.js";
import {
  signCopySignalV2,
  verifyCopySignalV2,
  COPY_SIGNAL_V2_SCHEMA_VERSION,
  type CopySignalV2Envelope,
  type CopySignalV2Payload,
} from "../engine/copy-signal-v2.js";
import { evaluateHealth, route } from "../engine/copy-signal-feed.js";
import { computePaperFeeAccrualDetailed } from "../engine/cycle/paper-economics.js";
import { resolveDecisionExecPool } from "../engine/paper-ledger.js";
import { planRedeploySolGate } from "../engine/cycle/sol-budget.js";
import { computeSlotAwareEntrySizeUsd } from "../engine/entry-sizing.js";
import {
  anchorDiscriminator,
  applyTxHistoryEvents,
  decodeDlmmInstruction,
  dlmmProgramId,
  type TxHistoryEvent,
} from "../engine/tx-history/dlmm-decode.js";
import { normalizeDecodedTransaction } from "../engine/tx-history/rpc-pool.js";
import { parseJupiterV2OrderResponse } from "../engine/jupiter-v2.js";
import { applyVersionedTransactionGuards } from "../engine/compiled-tx-guards.js";

const POOL = "TestPool111111111111111111111111111111111111";
const RISK_CONFIG: RiskConfig = {
  confidenceThreshold: 0.65,
  maxRebalanceRangeBins: 50,
  stopLossPct: 0.15,
  maxPerPoolAllocationPct: 0.4,
  maxPositionsPerPool: 2,
};

function riskContext(overrides: Partial<RiskContext> = {}): RiskContext {
  return {
    openPositions: [],
    portfolioValueUsd: 10_000,
    recentPnlUsd: 0,
    poolAddress: POOL,
    ...overrides,
  };
}

function decision(overrides: Partial<AgentDecision> = {}): AgentDecision {
  return { action: "HOLD", poolAddress: POOL, confidence: 0.8, reasoning: "test", ...overrides };
}

function proposal(overrides: Partial<AgentProposal> = {}): AgentProposal {
  return {
    proposalId: "p-1",
    source: "cli",
    action: "HOLD",
    poolAddress: POOL,
    confidence: 0.8,
    reasoning: "test",
    proposedAt: 1,
    expiresAt: 1_000_000,
    status: "pending",
    ...overrides,
  };
}

function settlementJob(overrides: Partial<SettlementJobRecord> = {}): SettlementJobRecord {
  return {
    id: "job-1",
    walletAddress: "wallet-1",
    agentInstanceId: "primary",
    positionId: "pos-1",
    poolAddress: "pool-1",
    tokenMint: "mint-1",
    amountAtomic: "1000",
    destinationAsset: "SOL",
    status: "submitted",
    attempts: 1,
    nextRetryAt: null,
    txSignature: "sig-1",
    confirmedOutputAtomic: null,
    outputUsd: null,
    executionCostUsd: null,
    finalizedAt: null,
    realizedPnlUsd: null,
    expiresAt: 100_000,
    error: null,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

describe("risk gate hardening", () => {
  it("rejects NaN and non-integer rebalance bounds", () => {
    for (const params of [
      { newLowerBinId: Number.NaN, newUpperBinId: Number.NaN, slippageBps: 50 },
      { newLowerBinId: 4990.5, newUpperBinId: 5010, slippageBps: 50 },
    ]) {
      const result = evaluateRisk(
        RISK_CONFIG,
        decision({ action: "REBALANCE", confidence: 0.9, rebalanceParams: params }),
        riskContext(),
      );
      expect(result.approved).toBe(false);
      expect(result.reason).toContain("finite integers");
    }
  });

  it("blocks fresh-capital REBALANCE top-ups under the halt and drawdown gates", () => {
    const topUp = {
      newLowerBinId: 4990,
      newUpperBinId: 5010,
      slippageBps: 50,
      topUp: { amountXAtomic: 1n, amountYAtomic: 0n },
      topUpUsd: 25,
    };
    const rebalance = decision({ action: "REBALANCE", confidence: 0.9, rebalanceParams: topUp });
    expect(
      evaluateRisk(RISK_CONFIG, rebalance, riskContext({ rollingRealizedPnlHalted: true }))
        .approved,
    ).toBe(false);
    expect(
      evaluateRisk(RISK_CONFIG, rebalance, riskContext({ recentPnlUsd: -2_000 })).approved,
    ).toBe(false);
    const plain = decision({
      action: "REBALANCE",
      confidence: 0.9,
      rebalanceParams: { newLowerBinId: 4990, newUpperBinId: 5010, slippageBps: 50 },
    });
    expect(
      evaluateRisk(RISK_CONFIG, plain, riskContext({ rollingRealizedPnlHalted: true })).approved,
    ).toBe(true);
    expect(evaluateRisk(RISK_CONFIG, plain, riskContext({ recentPnlUsd: -2_000 })).approved).toBe(
      true,
    );
  });

  it("uses the trusted original decision for EXIT-downgrade and ENTER-promotion bans", () => {
    const cfg = defaultAppConfig();
    const downgrade = evaluateAgentProposal(
      proposal({ action: "HOLD", originalAction: "HOLD", confidence: 0.9 }),
      riskContext({
        originalDecision: decision({ action: "EXIT", confidence: 0.9, reasoning: "safety exit" }),
      }),
      cfg,
    );
    expect(downgrade.valid).toBe(false);
    expect(downgrade.reason).toMatch(/safety EXIT/);

    const promotion = evaluateAgentProposal(
      proposal({
        action: "ENTER",
        originalAction: "ENTER",
        confidence: 0.9,
        positionSizeUsd: 50,
      }),
      riskContext({ originalDecision: decision({ action: "HOLD", confidence: 0.9 }) }),
      cfg,
    );
    expect(promotion.valid).toBe(false);
    expect(promotion.reason).toMatch(/Cannot promote HOLD to ENTER/);
  });

  it("validates confidence bounds even on defensive downgrades", () => {
    const cfg = defaultAppConfig();
    for (const confidence of [Number.NaN, Number.POSITIVE_INFINITY, -1, 5]) {
      const result = evaluateAgentProposal(
        proposal({ action: "HOLD", confidence }),
        riskContext({ originalDecision: decision({ action: "ENTER", confidence: 0.9 }) }),
        cfg,
      );
      expect(result.valid).toBe(false);
      expect(result.reason).toMatch(/Confidence/);
    }
  });
});

describe("proposal commit and equivalence", () => {
  it("does not copy deterministic EXIT reasoning onto a HOLD and only hard-floors ENTER", () => {
    const deterministic = decision({
      action: "EXIT",
      confidence: 1,
      reasoning: "[safety-exit] deterministic",
    });
    const committed = commitProposalDecision({
      deterministic,
      adjusted: decision({ action: "HOLD", confidence: 0.8, reasoning: "agent hold" }),
      hardFloorReason: "[drift-gate] net drift too negative",
    });
    expect(committed.decision.action).toBe("HOLD");
    expect(committed.decision.reasoning).toBe("agent hold");
    expect(committed.hardFloorBlocked).toBe(false);

    const enter = commitProposalDecision({
      deterministic: decision({ action: "ENTER", confidence: 0.9, positionSizeUsd: 100 }),
      adjusted: decision({ action: "ENTER", confidence: 0.9, positionSizeUsd: 100 }),
      hardFloorReason: "[fee-il-gate] low",
    });
    expect(enter.decision.action).toBe("HOLD");
    expect(enter.hardFloorBlocked).toBe(true);
  });

  it("treats topUp and allowOutsideActiveBin differences as executable changes", () => {
    const base = decision({
      action: "REBALANCE",
      confidence: 0.9,
      rebalanceParams: {
        newLowerBinId: 4990,
        newUpperBinId: 5010,
        slippageBps: 50,
        topUp: { amountXAtomic: 1n, amountYAtomic: 0n },
        topUpUsd: 25,
        allowOutsideActiveBin: true,
      },
    });
    const withoutTopUp = decision({
      ...base,
      rebalanceParams: {
        newLowerBinId: 4990,
        newUpperBinId: 5010,
        slippageBps: 0,
        allowOutsideActiveBin: true,
      },
    });
    expect(decisionChangesExecutableBehavior(base, withoutTopUp)).toBe(true);
    const withoutFlag = decision({
      ...base,
      rebalanceParams: { ...base.rebalanceParams!, allowOutsideActiveBin: false },
    });
    expect(decisionChangesExecutableBehavior(base, withoutFlag)).toBe(true);
  });
});

describe("settlement fail-closed guards", () => {
  it("retains a signed job for reconciliation when the adapter lacks getSwapStatus", async () => {
    const input = asOwner<Parameters<typeof resolveBroadcastSettlement>[0]>({
      adapter: makeAdapter({}, {}),
      db: makeDb(),
      jobs: [],
      mode: "live",
      now: 5_000,
      maxSwapSlippageBps: 50,
    });
    const result = await Effect.runPromise(
      resolveBroadcastSettlement(input, settlementJob({ status: "submitted", txSignature: "sig" })),
    );
    expect(result).not.toBeNull();
    expect(result?.status).toBe("submitted");
    expect(result?.nextRetryAt).toBeGreaterThan(5_000);
    expect(result?.error).toContain("unavailable");
  });

  it("recovers the confirmed parent at expiry when the remainder child is already durable", async () => {
    const input = asOwner<Parameters<typeof retryPendingChunkRemainder>[0]>({
      adapter: makeAdapter({}, {}),
      db: makeDb({
        getSettlementJob: (id) =>
          Effect.succeed(id.endsWith(":remainder") ? settlementJob({ id }) : null),
      }),
      jobs: [],
      mode: "live",
      now: 2_000,
      maxSwapSlippageBps: 50,
    });
    const recovered = await Effect.runPromise(
      retryPendingChunkRemainder(
        input,
        settlementJob({
          id: "parent-job",
          status: "retryable",
          expiresAt: 2_000,
          chunkRemainderAtomic: "500",
          confirmedOutputAtomic: "700",
          outputUsd: 7,
          executionCostUsd: 0.1,
        }),
      ),
    );
    expect(recovered.status).toBe("confirmed");
    expect(recovered.chunkRemainderAtomic).toBeNull();
    expect(recovered.error).toBeNull();
    expect(recovered.confirmedOutputAtomic).toBe("700");
  });

  it("terminalizes an expired chunk-remainder retry and honors backoff", async () => {
    const input = asOwner<Parameters<typeof retryPendingChunkRemainder>[0]>({
      adapter: makeAdapter({}, {}),
      db: makeDb(),
      jobs: [],
      mode: "live",
      now: 2_000,
      maxSwapSlippageBps: 50,
    });
    const expired = await Effect.runPromise(
      retryPendingChunkRemainder(
        input,
        settlementJob({
          status: "retryable",
          expiresAt: 2_000,
          chunkRemainderAtomic: "500",
        }),
      ),
    );
    expect(expired.status).toBe("terminal");
    expect(expired.nextRetryAt).toBeNull();
    expect(expired.chunkRemainderAtomic).toBeNull();
  });

  it("keeps persistence failures retryable instead of terminalizing on SQLite errors", () => {
    const retryable = persistenceFailedJob(
      settlementJob({ status: "pending", expiresAt: 10_000 }),
      5_000,
      new Error("database is locked"),
    );
    expect(retryable.status).toBe("retryable");
    expect(retryable.nextRetryAt).toBeGreaterThan(5_000);
    const expired = persistenceFailedJob(
      settlementJob({ status: "pending", expiresAt: 5_000 }),
      5_000,
      new Error("database is locked"),
    );
    expect(expired.status).toBe("terminal");
  });

  it("defers the orphan sweep when the active settlement job list is unreadable", async () => {
    const adapter = makeAdapter(
      {},
      {
        hasWallet: () => true,
        // 10 tokens at $10 = $100, well above the $0.10 dust floor.
        getWalletHoldings: () =>
          Effect.succeed(new Map([["mint-x", { amountAtomic: 10_000_000n, decimals: 6 }]])),
        getTokenPrices: () => Effect.succeed({ "mint-x": 10 }),
      },
    );
    const emptyBooks = {
      getAllPositions: () => Effect.succeed([]),
      getClosedPositions: () => Effect.succeed([]),
    };
    const sweep = (db: ReturnType<typeof makeDb>) =>
      Effect.runPromise(
        sweepOrphanSettlements({
          adapter,
          db,
          walletAddress: "wallet-1",
          agentInstanceId: "primary",
          settlementMaxPendingMs: 60_000,
          settlementDustUsd: 0.1,
          now: 10_000,
        }),
      );
    // Control: a readable empty ledger sweeps the priced holding into one job,
    // proving the fixture reaches job creation.
    const control = await sweep(
      makeDb({ ...emptyBooks, listSettlementJobs: () => Effect.succeed([]) }),
    );
    expect(control).toHaveLength(1);
    expect(control[0]?.tokenMint).toBe("mint-x");
    // A failed ledger read defers the sweep: no jobs created.
    const deferred = await sweep(
      makeDb({ ...emptyBooks, listSettlementJobs: () => Effect.fail(new Error("db locked")) }),
    );
    expect(deferred).toEqual([]);
  });
});

describe("token-risk cache and GoPlus validation", () => {
  it("rejects a GoPlus 200 response without a plain-object result map", async () => {
    for (const body of [{}, { result: null }, { result: [] }]) {
      await expect(
        fetchGoPlusTokenSecurity(["Mint1111111111111111111111111111111111111111"], "tok", {
          fetchImpl: async () => new Response(JSON.stringify(body), { status: 200 }),
        }),
      ).rejects.toThrow(/result map/);
    }
  });

  it("keeps stale Jupiter hard-risk signals across repeated failed refreshes past TTL", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      clearTokenRiskCache();
      const mint = "MintStale11111111111111111111111111111111111";
      const config = { jupiterTokenRiskEnabled: true };
      await consultTokenRisks([mint], config, {
        fetchImpl: async () =>
          new Response(JSON.stringify([{ address: mint, audit: { isSus: true } }]), {
            status: 200,
          }),
      });
      vi.setSystemTime(Date.now() + 31 * 60_000);
      const failFetch = async () => {
        throw new Error("network down");
      };
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const stale = await consultTokenRisks([mint], config, { fetchImpl: failFetch });
        expect(stale.get(mint)?.isSus).toBe(true);
      }
    } finally {
      clearTokenRiskCache();
      vi.useRealTimers();
    }
  });
});

describe("wallet, copy-signal, paper, entry and tx-history regressions", () => {
  it("treats PIDs outside the signed 32-bit range as dead without probing", () => {
    expect(isProcessAlive(2_147_483_648)).toBe(false);
    expect(isProcessAlive(Number.MAX_SAFE_INTEGER)).toBe(false);
  });

  it("treats EPERM from process.kill as an alive process", () => {
    const spy = vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    try {
      expect(isProcessAlive(12345)).toBe(true);
      spy.mockImplementation(() => {
        throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
      });
      expect(isProcessAlive(12345)).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it("rejects private Ed25519 key material passed in the public-key slot", () => {
    const pair = generateKeyPairSync("ed25519");
    const privatePem = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const payload: CopySignalV2Payload = {
      schemaVersion: COPY_SIGNAL_V2_SCHEMA_VERSION,
      feedId: "sol-runner-feed",
      seq: 1,
      creatorHandle: "@alice",
      creatorWallet: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
      poolAddress: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYsLVL9zYtAWWM",
      action: "ENTER",
      confidence: 0.8,
      observedAt: 1_799_999_999_000,
      expiresAt: 1_800_000_060_000,
    };
    const envelope = signCopySignalV2(payload, pair.privateKey);
    expect(
      verifyCopySignalV2(envelope, { nowMs: 1_800_000_000_000, publicKeyPem: pair.privateKey }).ok,
    ).toBe(false);
    const bufferVerdict = verifyCopySignalV2(envelope, {
      nowMs: 1_800_000_000_000,
      publicKeyPem: Buffer.from(privatePem),
    });
    expect(bufferVerdict.ok).toBe(false);
    if (!bufferVerdict.ok) expect(bufferVerdict.code).toBe("invalid_pubkey");
  });

  it("clamps future-skewed health age and rejects POST /health", () => {
    const now = 1_800_000_000_000;
    const future = asOwner<CopySignalV2Envelope>({ observedAt: now + 1_000 });
    const health = evaluateHealth([], now, 60_000, [future]);
    expect(health.ageMs).toBe(0);
    expect(health.ok).toBe(true);
    const reply = route(
      { observations: [] },
      {
        token: "t",
        retentionMs: 3_600_000,
        maxEntries: 10,
        staleMs: 60_000,
        now: () => now,
      },
      { method: "POST", path: "/health", body: "{}" },
    );
    expect(reply.status).toBe(404);
  });

  it("uses the stable fee base when 24h fees are missing in the measured tier", () => {
    const detail = computePaperFeeAccrualDetailed({
      fees24hUsd: null,
      stableDailyFeesUsd: 500,
      tvlUsd: 1_000_000,
      depositedUsd: 1_000,
      lowerBinId: 4995,
      upperBinId: 5005,
      activeBinId: 5000,
      rangeHalfWidthBins: 5,
      binStep: 40,
      firstCycle: true,
      elapsedMs: 60_000,
      scanIntervalMs: 60_000,
      valuedBins: [{ binId: 5000, usd: 1000 / 11 }],
    });
    expect(detail.resolution?.source).toBe("measured");
    expect(detail.resolution?.baseFeesUsd).toBe(500);
    expect(detail.accrualUsd).toBeGreaterThan(0);
  });

  it("preserves incumbent mints on cross-pool paper EXIT fallback", async () => {
    const adapter = makeAdapter(
      {},
      { getPoolState: () => Effect.fail(new Error("snapshot unavailable")) },
    );
    const currentPool = {
      activeBinId: 5000,
      binStep: 10,
      tokenXSymbol: "SOL",
      tokenYSymbol: "USDC",
      currentPrice: 100,
    };
    const resolved = await Effect.runPromise(
      resolveDecisionExecPool(
        adapter,
        decision({ action: "EXIT", poolAddress: POOL }),
        {
          ...makePosition({
            poolAddress: POOL,
            activeBinId: 5000,
            tokenXSymbol: "SOL",
            tokenYSymbol: "USDC",
            entryPriceUsd: 100,
          }),
          tokenXMint: "IncumbentMintX",
          tokenYMint: "IncumbentMintY",
        },
        currentPool,
        "other-pool",
      ),
    );
    expect(resolved.tokenX).toBe("IncumbentMintX");
    expect(resolved.tokenY).toBe("IncumbentMintY");
  });

  it("skips idle redeploys that do not exceed the normal entry size", () => {
    const gate = planRedeploySolGate({
      requestedSizeUsd: 20,
      normalEntrySizeUsd: 30,
      budgetKnown: true,
      freeSolLamports: 1_000_000_000n,
      solPriceUsd: 100,
      poolHasSolLeg: false,
    });
    expect(gate.kind).toBe("skip");
  });

  it("fails slot-aware sizing closed on non-finite explicit caps", () => {
    expect(
      computeSlotAwareEntrySizeUsd({
        walletBalanceUsd: 1_000,
        gasReserveUsd: 0,
        remainingSlots: 2,
        minTicketUsd: 10,
        maxEntryUsd: 500,
        maxPoolAllocationUsd: Number.NaN,
        tvlCapUsd: Number.NaN,
      }),
    ).toBe(0);
  });

  it("decodes a 16-byte initialize_position range with i32 bounds", () => {
    const bytes = Buffer.alloc(16);
    bytes.set(anchorDiscriminator("initialize_position"), 0);
    bytes.writeInt32LE(100, 8);
    bytes.writeInt32LE(21, 12);
    const decoded = decodeDlmmInstruction({
      programId: dlmmProgramId(),
      accounts: ["payer", "position", "pool"],
      dataBase58: bs58.encode(bytes),
    });
    expect(decoded?.lowerBinId).toBe(100);
    expect(decoded?.upperBinId).toBe(120);
  });

  it("dedupes claim signatures and ignores add-liquidity top-ups", () => {
    const base: TxHistoryEvent = {
      signature: "sig",
      timestampMs: 1,
      kind: "activity",
      poolAddress: POOL,
      positionPubKey: "pos",
      incompleteTx: false,
      lowerBinId: null,
      upperBinId: null,
      tokenDeltas: null,
    };
    const result = applyTxHistoryEvents([
      { ...base, signature: "open", kind: "open", timestampMs: 1 },
      { ...base, signature: "add-liq", kind: "open", timestampMs: 2 },
      { ...base, signature: "claim", kind: "activity", timestampMs: 3 },
      { ...base, signature: "claim", kind: "activity", timestampMs: 3 },
      { ...base, signature: "close", kind: "close", timestampMs: 4 },
    ]);
    expect(result.closed).toHaveLength(1);
    expect(result.closed[0]?.claimSignatures).toEqual(["claim"]);
  });

  it("retains inner groups with non-integer parent indices after the top-level list", () => {
    const raw = asOwner<Parameters<typeof normalizeDecodedTransaction>[0]>({
      transaction: {
        message: {
          instructions: [
            { programId: "TopA", accounts: [] },
            { programId: "TopB", accounts: [] },
          ],
        },
      },
      meta: {
        innerInstructions: [
          { index: 0.5, instructions: [{ programId: "InnerOdd", accounts: [] }] },
        ],
      },
      blockTime: 1,
    });
    const normalized = normalizeDecodedTransaction(raw, "sig");
    expect(normalized.instructions.map((ix) => ix.programId)).toEqual(["TopA", "TopB", "InnerOdd"]);
  });

  it("interleaves inner instructions after their parent top-level instruction", () => {
    const raw = asOwner<Parameters<typeof normalizeDecodedTransaction>[0]>({
      transaction: {
        message: {
          instructions: [
            { programId: "TopA", accounts: [] },
            { programId: "TopB", accounts: [] },
          ],
        },
      },
      meta: {
        innerInstructions: [{ index: 0, instructions: [{ programId: "InnerOfA", accounts: [] }] }],
      },
      blockTime: 1,
    });
    const normalized = normalizeDecodedTransaction(raw, "sig");
    expect(normalized.instructions.map((ix) => ix.programId)).toEqual(["TopA", "InnerOfA", "TopB"]);
  });

  it("rejects an order response whose taker is missing when a taker was requested", () => {
    const fixturePath = join(import.meta.dirname, "fixtures", "jupiter-v2", "jupiterz-order.json");
    // SAFETY: the committed fixture is a JSON object of JSON values.
    const raw = JSON.parse(readFileSync(fixturePath, "utf8")) as Record<string, JsonValue>;
    const taker = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
    const withTaker = { ...raw, taker };
    expect(parseJupiterV2OrderResponse(withTaker, { taker }).ok).toBe(true);
    const missing = { ...raw };
    delete missing.taker;
    expect(parseJupiterV2OrderResponse(missing, { taker }).ok).toBe(false);
    expect(parseJupiterV2OrderResponse({ ...raw, taker: null }, { taker }).ok).toBe(false);
  });

  it("prices compiled priority fees against the largest compute-unit limit", () => {
    const payer = Keypair.generate();
    const programKey = Keypair.generate().publicKey;
    const limit = (units: number) => {
      const data = new Uint8Array(5);
      data[0] = 2;
      new DataView(data.buffer).setUint32(1, units, true);
      return data;
    };
    const message = new MessageV0({
      header: {
        numRequiredSignatures: 1,
        numReadonlySignedAccounts: 0,
        numReadonlyUnsignedAccounts: 2,
      },
      staticAccountKeys: [payer.publicKey, ComputeBudgetProgram.programId, programKey],
      recentBlockhash: Keypair.generate().publicKey.toBase58(),
      compiledInstructions: [
        { programIdIndex: 1, accountKeyIndexes: [], data: limit(1_000) },
        { programIdIndex: 1, accountKeyIndexes: [], data: limit(1_400_000) },
        { programIdIndex: 2, accountKeyIndexes: [], data: Uint8Array.from([1]) },
      ],
      addressTableLookups: [],
    });
    const tx = new VersionedTransaction(message, [new Uint8Array(64)]);
    const guarded = applyVersionedTransactionGuards(tx, false, false, {
      outboundGuardsEnabled: true,
      jitoDontFrontEnabled: false,
      priorityFee: {
        dynamicMicroLamports: null,
        microLamports: 1_000_000,
        exitMicroLamports: 0,
        maxFeeLamports: 100_000,
      },
    });
    if (!(guarded.message instanceof MessageV0)) throw new Error("expected a v0 message");
    const priceIx = guarded.message.compiledInstructions.find(
      (ix) => ix.data.length === 9 && ix.data[0] === 3,
    );
    expect(priceIx).toBeDefined();
    const price = new DataView(priceIx!.data.buffer, priceIx!.data.byteOffset).getBigUint64(
      1,
      true,
    );
    expect((Number(price) * 1_400_000) / 1_000_000).toBeLessThanOrEqual(100_000);
  });
});
