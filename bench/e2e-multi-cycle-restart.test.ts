/**
 * E2E multi-cycle persistence + restart drill against a REAL SQLite file.
 *
 * Ways this could fail:
 *  - a restart reloads duplicate position rows or re-books an ENTER/CLAIM/EXIT;
 *  - the live mark/OOR state is not persisted before an exit;
 *  - an OOR/loss-cap EXIT books realized PnL that disagrees with settlement proceeds;
 *  - settlement finalization changes realized after reload or finalizes twice;
 *  - a crash-pending close is not reconciled from the authoritative chain read.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { program } from "../engine/program.js";
import { DbLive, type PositionRecord } from "../engine/db-service.js";
import { StrategyLive } from "../engine/strategy-service.js";
import { MemoryLive } from "../engine/memory-service.js";
import { RiskLive } from "../engine/risk-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { AgentStateMutable } from "../engine/state-service.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { SOL_MINT } from "../engine/constants.js";
import {
  AdapterService,
  BlacklistService,
  AuditService,
  ScreenerService,
  DbService,
  RevenueConfigService,
  HttpStatusServerService,
  EntryPrepService,
  MeteoraDatapiService,
  GeckoTerminalService,
  AlertService,
  type AdapterApi,
  type DbApi,
  type DecisionRecord,
  type MeteoraDatapiApi,
  type PreparedSwap,
  type SwapQuote,
} from "../engine/services.js";
import {
  defaultAppConfig,
  makeAdapter,
  makeBinArray,
  makeDatapiStats,
  makePool,
  makePosition,
  asOwner,
  runProgramCycle,
  type RunProgramCycleOptions,
} from "./helpers.js";
import { stringifySafe } from "../engine/bigint-json.js";

const POOL = "E2ERestartPool1111111111111111111111111111111";
const WALLET = "WalletE2ERestart111111111111111111111111111";
const TOKEN_Y = "E2ERestartToken11111111111111111111111111111";
const POS_PK = "E2ERestartPosition111111111111111111111111111";
const ENTRY_SIZE_USD = 20;
const ENTRY_OVERHEAD_USD = 2.96;
const WITHDRAWN_GROSS_USD = 15;
const DIRECT_LEG_USD = 5;
const SWEEP_FEE_USD = 0.25;
const SETTLEMENT_OUTPUT_LAMPORTS = 66_666_667n; // ≈ $10 at SOL $150
const SETTLEMENT_TOKEN_AMOUNT = 1_000_000n; // 1.0 token (6dp)

interface PhaseOutcome {
  readonly decisions: ReadonlyArray<DecisionRecord>;
  readonly active: ReadonlyArray<PositionRecord>;
  readonly closed: ReadonlyArray<PositionRecord>;
  readonly events: ReadonlyArray<{
    readonly positionId: string | null;
    readonly event: string;
    readonly feesUsd: number | null;
    /** JSON string — the row shape `getPositionEvents` returns. */
    readonly metadata: string | null;
  }>;
  readonly jobs: ReadonlyArray<{
    readonly id: string;
    readonly status: string;
    readonly outputUsd: number | null;
    readonly executionCostUsd: number | null;
    readonly finalizedAt: number | null;
    readonly realizedPnlUsd: number | null;
  }>;
  readonly snapshots: number;
}

function makeFileLayer(
  dbPath: string,
  opts: {
    adapter: AdapterApi;
    datapi?: MeteoraDatapiApi;
    configOverrides?: Partial<AppConfig>;
  },
) {
  const config = defaultAppConfig({
    scanIntervalMs: 600_000,
    paperTrading: false,
    autonomousTokenMode: "canary",
    agentHttpPort: 0,
    autoUpdate: false,
    enableSnapshotCapture: true,
    ...opts.configOverrides,
  });
  const dbLayer = DbLive(dbPath);
  return Layer.mergeAll(
    Layer.succeed(ConfigService, config),
    Layer.succeed(AdapterService, opts.adapter),
    StrategyLive,
    Layer.provide(MemoryLive, dbLayer),
    RiskLive({
      confidenceThreshold: config.confidenceThreshold,
      maxRebalanceRangeBins: config.maxRebalanceRangeBins,
      stopLossPct: config.stopLossPct,
      maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
      maxPositionsPerPool: config.maxPositionsPerPool,
    }),
    Layer.succeed(BlacklistService, {
      isDeployerBlacklisted: () => false,
      isTokenBlacklisted: () => false,
      checkPool: () => Effect.void,
    }),
    Layer.provide(AuditLive, dbLayer),
    Layer.succeed(ScreenerService, { screenPools: () => Effect.succeed([]) }),
    dbLayer,
    Layer.succeed(RevenueConfigService, {
      getConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
      refreshConfig: () =>
        Effect.succeed({
          tier: "free",
          platformFeeRate: 0,
          revenueShareEnabled: false,
          revenueShareOperatorPct: 0,
          feeWalletAddress: "",
        }),
    }),
    AgentStateMutable().layer,
    Layer.succeed(HttpStatusServerService, { start: () => Effect.void, stop: () => Effect.void }),
    Layer.succeed(EntryPrepService, { prepareEntryTokens: () => Effect.succeed(undefined) }),
    Layer.succeed(MeteoraDatapiService, opts.datapi ?? { getPoolData: () => Effect.succeed(null) }),
    Layer.succeed(GeckoTerminalService, { getPoolStats: () => Effect.succeed(null) }),
    Layer.succeed(AlertService, {
      sendAlert: () => Effect.void,
      recordFeeClaim: () => Effect.void,
    }),
  );
}

function makeLiveAdapter(opts: {
  readonly pool: ReturnType<typeof makePool>;
  readonly onChainPosition: () => ReadonlyArray<{
    readonly poolAddress: string;
    readonly positionPubKey: string;
    readonly lowerBinId: number | null;
    readonly upperBinId: number | null;
  }>;
  readonly markUsd?: () => number | null;
  readonly enterPosition?: AdapterApi["enterPosition"];
  readonly exitPosition?: AdapterApi["exitPosition"];
  readonly settlement?: boolean;
  readonly nativeLamports: { current: bigint };
  readonly swaps: Array<{ readonly mint: string; readonly amount: bigint }>;
}): AdapterApi {
  const pool = opts.pool;
  type MutableAdapterOverrides = {
    -readonly [K in keyof AdapterApi]?: AdapterApi[K];
  };
  const overrides: MutableAdapterOverrides = {
    hasWallet: () => true,
    getWalletAddress: () => WALLET,
    getWalletBalanceUsd: () => Effect.succeed(10_000),
    getWalletHoldings: () =>
      Effect.succeed(new Map<string, { amountAtomic: bigint; decimals: number }>()),
    getNativeSolBalance: () => Effect.sync(() => opts.nativeLamports.current),
    getTokenPrices: () =>
      Effect.succeed({ [SOL_MINT]: 150, [TOKEN_Y]: 1, [pool.tokenX]: 150, [pool.tokenY]: 1 }),
    getTokenDecimals: (mint: string) => Effect.succeed(mint === SOL_MINT ? 9 : 6),
    getTokenBalance: (mint: string) =>
      Effect.succeed(mint === TOKEN_Y ? SETTLEMENT_TOKEN_AMOUNT : 0n),
    getMintAuthorities: () => Effect.succeed({ mintAuthority: null, freezeAuthority: null }),
    getBinArray: () => Effect.succeed(makeBinArray(pool.activeBinId)),
    getPositions: (poolAddress: string) =>
      Effect.succeed(
        poolAddress === pool.address
          ? opts
              .onChainPosition()
              .filter((p) => p.poolAddress === poolAddress)
              .map((p) => ({ id: p.positionPubKey }))
          : [],
      ),
    getAllWalletPositions: () => Effect.succeed(opts.onChainPosition()),
  };
  if (opts.markUsd !== undefined) {
    const markUsd = opts.markUsd;
    overrides.getPositionValueUsd = (_poolAddress: string, _pubkey: string) =>
      Effect.succeed(markUsd());
  }
  if (opts.enterPosition !== undefined) overrides.enterPosition = opts.enterPosition;
  if (opts.exitPosition !== undefined) overrides.exitPosition = opts.exitPosition;
  if (opts.settlement === true) {
    overrides.quoteSwap = (request) =>
      Effect.succeed({
        request,
        outAmountAtomic: SETTLEMENT_OUTPUT_LAMPORTS,
        minimumOutAmountAtomic: SETTLEMENT_OUTPUT_LAMPORTS,
        priceImpactBps: 10,
        quotedAt: Date.now(),
        route: [{ inputMint: request.inputMint, outputMint: request.outputMint }],
        rawQuote: {},
      });
    overrides.prepareSwap = (quote: SwapQuote): Effect.Effect<PreparedSwap, never> =>
      Effect.succeed({
        quote,
        transactionBase64: "prepared-settlement",
        transactionFormat: "versioned",
        preparedAt: Date.now(),
      });
    overrides.simulateSwap = () =>
      Effect.succeed({ successful: true as const, logs: [], unitsConsumed: null });
    overrides.submitSwap = (_prepared, onBroadcast) =>
      Effect.gen(function* () {
        if (onBroadcast) yield* onBroadcast("settlement-tx-sig");
        opts.nativeLamports.current += SETTLEMENT_OUTPUT_LAMPORTS;
        return "settlement-tx-sig";
      });
  }
  return makeAdapter({ [pool.address]: pool }, overrides);
}

function runPhase(
  dbPath: string,
  opts: {
    adapter: AdapterApi;
    datapi?: MeteoraDatapiApi;
    configOverrides?: Partial<AppConfig>;
    cycles: number;
    fallbackMs?: number;
    seed?: (db: DbApi) => Effect.Effect<void, Error>;
  },
): Promise<PhaseOutcome> {
  const layer = makeFileLayer(dbPath, opts);
  const test = Effect.gen(function* () {
    const db = yield* DbService;
    if (opts.seed) yield* opts.seed(db);
    const options: RunProgramCycleOptions = {
      cycles: opts.cycles,
      fallbackMs: opts.fallbackMs ?? 8_000,
      settleMs: 25,
    };
    yield* runProgramCycle(program, options);
    const audit = yield* AuditService;
    const decisions = yield* audit.getRecentDecisions(300);
    const active = yield* db.getAllPositions();
    const closed = yield* db.getClosedPositions();
    const events = yield* db.getPositionEvents(POOL, 500);
    const jobs = yield* db.listSettlementJobs(WALLET, "primary");
    const snapshotCount = yield* db.getSnapshotCount(POOL);
    return {
      decisions,
      active,
      closed,
      events,
      jobs,
      snapshots: snapshotCount,
    };
  });
  return Effect.runPromise(
    asOwner<Effect.Effect<PhaseOutcome, Error, never>>(Effect.provide(test, layer)),
  );
}

describe("multi-cycle persistence across a simulated process restart (real SQLite)", () => {
  it("ENTERS → marks/OOR → loss-cap EXIT + settlement → restart reloads without duplicates and conserves PnL", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-e2e-restart-"));
    const dbPath = join(dir, "prism.db");
    try {
      const nativeLamports = { current: 50_000_000_000n };
      const swaps: Array<{ readonly mint: string; readonly amount: bigint }> = [];
      let entered = false;
      const entryPool = makePool({
        address: POOL,
        tokenX: SOL_MINT,
        tokenY: TOKEN_Y,
        tokenXSymbol: "SOL",
        tokenYSymbol: "TOKEN",
        activeBinId: 5000,
        currentPrice: 150,
        tvlUsd: 100_000,
        volume24hUsd: 150_000,
        fees24hUsd: 1_500,
      });
      const entryAdapter = makeLiveAdapter({
        pool: entryPool,
        nativeLamports,
        swaps,
        onChainPosition: () =>
          entered
            ? [
                {
                  poolAddress: POOL,
                  positionPubKey: POS_PK,
                  lowerBinId: 4980,
                  upperBinId: 5020,
                },
              ]
            : [],
        enterPosition: (_pool, lower, upper, sizeUsd) =>
          Effect.sync(() => {
            entered = true;
            return {
              positionPubKey: POS_PK,
              txSignature: "entry-tx-sig",
              depositMode: "two-sided" as const,
              amountXUsd: sizeUsd / 2,
              amountYUsd: sizeUsd / 2,
              entryOverheadUsd: ENTRY_OVERHEAD_USD,
              fillVerified: true,
              lowerBinId: lower,
              upperBinId: upper,
            };
          }),
      });
      const baseConfig: Partial<AppConfig> = {
        watchlistPools: [POOL],
        minPoolTvlUsd: 10_000,
        maxEntrySizeUsd: ENTRY_SIZE_USD,
        maxOpenPositions: 1,
        maxPositionsPerPool: 1,
        minEntrySizeUsd: 0,
        autoSwapEntry: false,
      };
      const datapi: MeteoraDatapiApi = {
        getPoolData: (address: string) =>
          Effect.succeed(
            address === POOL
              ? makeDatapiStats({
                  address: POOL,
                  tvlUsd: 100_000,
                  volume24hUsd: 150_000,
                  fees24hUsd: 1_500,
                  currentPrice: 150,
                  tokenXSymbol: "SOL",
                  tokenYSymbol: "TOKEN",
                  tokenXPriceUsd: 150,
                  tokenYPriceUsd: 1,
                })
              : null,
          ),
      };

      // ── Phase 1: first process opens a live position ──────────────────────
      const phase1 = await runPhase(dbPath, {
        adapter: entryAdapter,
        datapi,
        configOverrides: baseConfig,
        cycles: 1,
      });
      const enteredDecision = phase1.decisions.find(
        (decision) => decision.action === "ENTER" && decision.executed,
      );
      expect(
        enteredDecision,
        `expected an executed live ENTER; decisions=${stringifySafe(
          phase1.decisions.map((d) => `${d.action}:${d.executed}:${d.reasoning.slice(0, 60)}`),
        )}`,
      ).toBeDefined();
      expect(phase1.active).toHaveLength(1);
      const opened = phase1.active[0]!;
      expect(opened.positionId).toBe(POS_PK);
      expect(opened.positionPubKey).toBe(POS_PK);
      expect(opened.depositedUsd).toBeCloseTo(ENTRY_SIZE_USD, 6);
      expect(phase1.events.filter((event) => event.event === "ENTER")).toHaveLength(1);

      // ── Phase 2 (restart): fresh read updates the mark + records OOR onset ─
      const oorPool = makePool({
        ...entryPool,
        activeBinId: 5300,
        currentPrice: 400,
        timestamp: Date.now(),
      });
      const markAdapter = makeLiveAdapter({
        pool: oorPool,
        nativeLamports,
        swaps,
        onChainPosition: () => [
          {
            poolAddress: POOL,
            positionPubKey: POS_PK,
            lowerBinId: opened.lowerBinId,
            upperBinId: opened.upperBinId,
          },
        ],
        markUsd: () => 18,
      });
      const phase2 = await runPhase(dbPath, {
        adapter: markAdapter,
        datapi,
        configOverrides: baseConfig,
        cycles: 1,
      });
      expect(phase2.active).toHaveLength(1);
      const marked = phase2.active[0]!;
      expect(marked.positionId).toBe(POS_PK);
      expect(marked.currentValueUsd).toBeCloseTo(18, 6);
      expect(marked.outOfRangeSince).not.toBeNull();
      expect(marked.oorCycleCount).toBeGreaterThanOrEqual(1);
      expect(phase2.closed).toHaveLength(0);
      expect(phase2.snapshots).toBeGreaterThanOrEqual(2);
      expect(phase2.events.filter((event) => event.event === "ENTER")).toHaveLength(1);

      // ── Phase 3 (restart): blind loss breaches cap → live EXIT + settlement
      const exitAdapter = makeLiveAdapter({
        pool: oorPool,
        nativeLamports,
        swaps,
        onChainPosition: () => [
          {
            poolAddress: POOL,
            positionPubKey: POS_PK,
            lowerBinId: opened.lowerBinId,
            upperBinId: opened.upperBinId,
          },
        ],
        markUsd: () => 6,
        exitPosition: () =>
          Effect.succeed({
            txSignature: "exit-tx-sig",
            withdrawnXAtomic: "0",
            withdrawnYAtomic: String(SETTLEMENT_TOKEN_AMOUNT),
            withdrawnUsd: WITHDRAWN_GROSS_USD - ENTRY_OVERHEAD_USD,
            grossWithdrawnUsd: WITHDRAWN_GROSS_USD,
            entryOverheadUsd: ENTRY_OVERHEAD_USD,
            tokenXMint: SOL_MINT,
            tokenYMint: TOKEN_Y,
            directLegProceedsUsd: DIRECT_LEG_USD,
            pendingFeeXAtomic: "0",
            pendingFeeYAtomic: "250000",
            pendingFeeUsd: SWEEP_FEE_USD,
            sweptRewards: [],
          }),
      });
      const phase3 = await runPhase(dbPath, {
        adapter: exitAdapter,
        datapi,
        configOverrides: baseConfig,
        cycles: 1,
      });
      const lossCapExit = phase3.decisions.find(
        (decision) => decision.action === "EXIT" && decision.executed,
      );
      expect(
        lossCapExit,
        `expected an executed loss-cap EXIT; decisions=${stringifySafe(
          phase3.decisions.map((d) => `${d.action}:${d.executed}:${d.reasoning.slice(0, 80)}`),
        )}`,
      ).toBeDefined();
      expect(phase3.active).toHaveLength(0);
      expect(phase3.closed).toHaveLength(1);
      const closed = phase3.closed[0]!;
      expect(closed.positionId).toBe(POS_PK);
      expect(closed.closedAt).not.toBeNull();
      expect(closed.realizedPnlUsd).not.toBeNull();
      // Booked realized = net withdrawn 12.04 − deposit 20 − modeled close
      // costs. The live EXIT debits the exit-swap leg, the entry/exit txs and
      // the per-day claim txs (the config knobs are required, so the close
      // never falls back to a free one), and the EXIT event records that
      // figure as `modeledCostsUsd`.
      const bookedRealized = closed.realizedPnlUsd!;
      const exitEvents = phase3.events.filter((event) => event.event === "EXIT");
      expect(exitEvents).toHaveLength(1);
      // SAFETY: EXIT event metadata is the JSON object `buildExitMetadata`
      // writes for this close, read back in its stored JSON-string form.
      const exitMeta = JSON.parse(exitEvents[0]!.metadata ?? "{}") as {
        readonly modeledCostsUsd?: number;
      };
      const modeledCostsUsd = Number(exitMeta.modeledCostsUsd ?? 0);
      // deposit 20 × RUNNER_SWAP_COST_PCT 0.005 = $0.10, plus $0.001 of
      // entry/exit tx cost, plus the harvest cost accrued since entry.
      expect(modeledCostsUsd).toBeGreaterThan(0.1);
      expect(modeledCostsUsd).toBeLessThan(0.12);
      expect(bookedRealized).toBeCloseTo(-7.96 - modeledCostsUsd, 6);
      const claimEvents = phase3.events.filter((event) => event.event === "CLAIM");
      expect(claimEvents).toHaveLength(1);
      expect(phase3.events.filter((event) => event.event === "ENTER")).toHaveLength(1);
      expect(phase3.jobs).toHaveLength(1);
      expect(phase3.jobs[0]?.status).toBe("pending");
      expect(phase3.jobs[0]?.finalizedAt).toBeNull();

      // ── Phase 4 (restart): settle pending job to confirmed + finalize once
      const settlementAdapter = makeLiveAdapter({
        pool: oorPool,
        nativeLamports,
        swaps,
        settlement: true,
        onChainPosition: () => [],
        markUsd: () => null,
      });
      const phase4 = await runPhase(dbPath, {
        adapter: settlementAdapter,
        datapi,
        configOverrides: { ...baseConfig, watchlistPools: [] },
        cycles: 1,
      });
      expect(phase4.jobs).toHaveLength(1);
      const settled = phase4.jobs[0]!;
      expect(settled.status).toBe("confirmed");
      expect(settled.finalizedAt).not.toBeNull();
      expect(settled.outputUsd).toBeCloseTo(10, 2);
      expect(settled.realizedPnlUsd).not.toBeNull();
      // The autonomous settlement path prices its output POST-swap and so
      // debits only gas + claim costs — never the exit-swap leg the close-time
      // booking carries. The settled figure is therefore the booking plus that
      // one leg (deposit × RUNNER_SWAP_COST_PCT).
      const exitSwapLegUsd = closed.depositedUsd * 0.005;
      const settledRealized = bookedRealized + exitSwapLegUsd;
      expect(settled.realizedPnlUsd!).toBeCloseTo(settledRealized, 4);
      const closedAfterSettlement = phase4.closed.find((p) => p.positionId === POS_PK)!;
      expect(closedAfterSettlement.realizedPnlUsd).toBeCloseTo(settledRealized, 4);
      // PnL conservation: direct leg + job output − deposit − measured overhead
      // equals the persisted realized figure.
      // The sweep fee sits inside the withdrawal, not in prior cumulative fees.
      const conserved =
        DIRECT_LEG_USD + (settled.outputUsd ?? 0) - closed.depositedUsd - ENTRY_OVERHEAD_USD;
      expect(closedAfterSettlement.realizedPnlUsd!).toBeCloseTo(conserved, 2);
      // The settled EXIT/CLAIM/ENTER events are single rows — no duplication.
      expect(phase4.events.filter((event) => event.event === "ENTER")).toHaveLength(1);
      expect(phase4.events.filter((event) => event.event === "EXIT")).toHaveLength(1);
      // Two CLAIM rows by design, each recorded once: the close's exit sweep,
      // then the settlement's actualization of the post-swap figure (it differs
      // from the close-time booking by exactly the exit-swap leg the settlement
      // path does not re-debit). A repeat of either kind is duplication.
      const claimKinds = phase4.events
        .filter((event) => event.event === "CLAIM")
        .map((event) => {
          // SAFETY: CLAIM rows carry the `kind` tag its writer sets (exit
          // sweep vs settlement actualization).
          const meta = JSON.parse(event.metadata ?? "{}") as { readonly kind?: string };
          return meta.kind;
        });
      expect(claimKinds).toEqual(["exit_sweep", "settlement_actualized"]);
      expect(phase4.active).toHaveLength(0);
      expect(phase4.closed.filter((p) => p.positionId === POS_PK)).toHaveLength(1);

      // ── Phase 5 (restart again): reload is idempotent (no re-book/re-finalize)
      const phase5 = await runPhase(dbPath, {
        adapter: settlementAdapter,
        datapi,
        configOverrides: { ...baseConfig, watchlistPools: [] },
        cycles: 1,
      });
      expect(phase5.active).toHaveLength(0);
      expect(phase5.closed).toHaveLength(1);
      expect(phase5.jobs).toHaveLength(1);
      expect(phase5.jobs[0]?.finalizedAt).toBe(settled.finalizedAt);
      expect(phase5.jobs[0]?.realizedPnlUsd).toBeCloseTo(settledRealized, 4);
      expect(phase5.closed[0]?.realizedPnlUsd).toBeCloseTo(settledRealized, 4);
      expect(phase5.events.filter((event) => event.event === "ENTER")).toHaveLength(1);
      expect(phase5.events.filter((event) => event.event === "EXIT")).toHaveLength(1);
      // Reload adds no events: the sweep + the settlement actualization only.
      expect(phase5.events.filter((event) => event.event === "CLAIM")).toHaveLength(2);
      // The audit trail retains the one original ENTER and never re-executes it.
      expect(
        phase5.decisions.filter(
          (d) => d.action === "ENTER" && d.executed && d.poolAddress === POOL,
        ),
      ).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 40_000);

  it("reconciles crash-pending closes on restart against the authoritative chain read", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prism-e2e-pending-close-"));
    const dbPath = join(dir, "prism.db");
    try {
      const presentId = "PendingPresentPubkey111111111111111111111";
      const presentPk = presentId;
      const absentId = "PendingAbsentPubkey11111111111111111111111";
      const absentPk = absentId;
      const nativeLamports = { current: 1_000_000_000n };
      const swaps: Array<{ readonly mint: string; readonly amount: bigint }> = [];
      const pool = makePool({
        address: POOL,
        activeBinId: 5000,
        currentPrice: 150,
        tvlUsd: 100_000,
      });
      const adapter = makeLiveAdapter({
        pool,
        nativeLamports,
        swaps,
        onChainPosition: () => [
          {
            poolAddress: POOL,
            positionPubKey: presentPk,
            lowerBinId: 4980,
            upperBinId: 5020,
          },
        ],
        markUsd: () => 100,
      });

      const phase = await runPhase(dbPath, {
        adapter,
        configOverrides: { watchlistPools: [] },
        cycles: 1,
        seed: (db) =>
          Effect.gen(function* () {
            const base = makePosition({
              poolAddress: POOL,
              depositedUsd: 100,
              currentValueUsd: 100,
              timestamp: Date.now() - 60_000,
            });
            yield* db.savePosition({ ...base, positionId: presentId, positionPubKey: presentPk });
            yield* db.savePosition({ ...base, positionId: absentId, positionPubKey: absentPk });
            yield* db.markClosePendingVerification(presentId, Date.now() - 1_000);
            yield* db.markClosePendingVerification(absentId, Date.now() - 1_000);
          }),
      });

      // Present on-chain: pending marker cleared, row restored, no duplicate.
      expect(phase.active).toHaveLength(1);
      const present = phase.active[0]!;
      expect(present.positionId).toBe(presentId);
      expect(present.closePendingVerificationAt ?? null).toBeNull();
      expect(present.positionPubKey).toBe(presentPk);
      // Absent on-chain: closed with unknown realized (never fabricated) and
      // kept for history.
      expect(phase.closed).toHaveLength(1);
      const absent = phase.closed[0]!;
      expect(absent.positionId).toBe(absentId);
      expect(absent.realizedPnlUsd).toBeNull();
      expect(absent.closedAt).not.toBeNull();
      // Exactly one resolution event per pending position; no duplicate row.
      const presentEvents = phase.events.filter((e) => e.positionId === presentId);
      const absentEvents = phase.events.filter((e) => e.positionId === absentId);
      expect(presentEvents.filter((e) => e.event === "EXIT_ATTEMPT")).toHaveLength(1);
      expect(absentEvents.filter((e) => e.event === "EXIT_ATTEMPT")).toHaveLength(1);
      expect(phase.active.filter((p) => p.positionId === presentId)).toHaveLength(1);
      expect(phase.closed.filter((p) => p.positionId === absentId)).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
