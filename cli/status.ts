import { Command } from "commander";
import * as Effect from "effect/Effect";
import { DbService, AdapterService, type AdapterApi, type DbApi } from "../engine/services.js";
import { ConfigService, type AppConfig } from "../engine/config-service.js";
import { type HarnessReadModel } from "../engine/harness-read-model.js";
import { createLogger } from "../engine/logger.js";
import type { SettlementJobRecord } from "../engine/types.js";
import { buildStatusPayload, parseStatusLimit, type StatusJsonOutput } from "./status-payload.js";
import { buildCliDbConfigLayer, resolveCliDbPath } from "./runtime.js";
import { requireBloodFrame } from "../engine/blood-binary.js";

export { buildSolEquityView } from "../engine/harness-read-model.js";
export type { StatusJsonOutput } from "./status-payload.js";

/** Overall bound for the live wallet + SOL reads on the online status path. */
const LIVE_WALLET_READ_TIMEOUT_MS = 1_500;

interface LiveWalletSnapshot {
  /** null = FAILED/unknown (never a fabricated stale balance). */
  readonly walletBalanceUsd: number | null;
  readonly solPriceUsd: number | null;
}

/** Run the live wallet and SOL reads concurrently under one bounded timeout. */
export function readLiveWalletSnapshot<R>(
  walletRead: Effect.Effect<number | null, never, R>,
  solRead: Effect.Effect<number | null, never, R>,
  timeoutMs: number = LIVE_WALLET_READ_TIMEOUT_MS,
): Effect.Effect<LiveWalletSnapshot, never, R> {
  return Effect.all([walletRead, solRead], { concurrency: 2 }).pipe(
    Effect.timeout(timeoutMs),
    Effect.map(([walletBalanceUsd, solPriceUsd]) => ({ walletBalanceUsd, solPriceUsd })),
    Effect.catchCause(() => Effect.succeed({ walletBalanceUsd: null, solPriceUsd: null })),
  );
}

const logger = createLogger("status-cli");

/** Outcome of a per-mint lookup (price or decimals), three channels:
 *  ok (resolved), unavailable (typed transport/provider failure), unpriceable
 *  (defect or no resolvable value). Collapsing the first two would mislabel
 *  real stranded capital as worthless dust during the exact outage window an
 *  operator checks status. */
export type StrandedLookupState = "ok" | "unavailable" | "unpriceable";

type StrandedLookup = { state: StrandedLookupState; value: number };

export type StrandedSettlementClassification =
  | { readonly kind: "stranded"; readonly valueUsd: number }
  | { readonly kind: "dust"; readonly valueUsd: number }
  | { readonly kind: "recovered" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unpriceable" };

/**
 * Expired-unresolved rows for the status report: broadcast (txSignature set)
 * but never priced and never finalized. A finalized row was already
 * reconciled by finalization, so listing it again double-reports it.
 */
export function isExpiredUnresolvedSettlement(
  settlement: Pick<SettlementJobRecord, "status" | "txSignature" | "outputUsd" | "finalizedAt">,
): boolean {
  return (
    settlement.status === "terminal" &&
    settlement.txSignature !== null &&
    settlement.outputUsd === null &&
    settlement.finalizedAt === null
  );
}

/**
 * Issue #183: classifies a typed `getTokenDecimals` failure. The adapter
 * raises the SAME typed error for an RPC outage and for a genuinely
 * unresolvable mint ("Cannot resolve decimals for mint X via Helius or
 * standard RPC" — adapter-service.ts) — only the message distinguishes the
 * two. Outage → Unavailable (retry later); unresolvable → Unpriceable
 * (permanent; a retry can never succeed). Exported for unit coverage.
 */
export function decimalsFailureState(cause: Error | null | undefined): StrandedLookupState {
  return cause?.message.includes("Cannot resolve decimals") === true
    ? "unpriceable"
    : "unavailable";
}

function lookupStateForPositive(value: number): StrandedLookupState {
  return value > 0 ? "ok" : "unpriceable";
}

/**
 * Issue #183: pure classification of a stranded terminal settlement against
 * the sweep's dust policy. A known zero wallet balance for the mint wins
 * first: the job is recovered/phantom and no capital is stranded. Priceable
 * value at/above `dustUsd` is real stranded capital; below the cutoff it is
 * dust (intentionally never re-queued, excluded from the report); an
 * unavailable lookup stays distinct from a genuinely unpriceable token.
 */
export function classifyStrandedSettlement(input: {
  readonly priceState: StrandedLookupState;
  readonly priceUsd: number;
  readonly decimalsState: StrandedLookupState;
  readonly decimals: number;
  readonly amountAtomic: string;
  readonly dustUsd: number;
  readonly walletBalanceAtomic?: bigint | null | undefined;
}): StrandedSettlementClassification {
  if (input.walletBalanceAtomic === 0n) {
    return { kind: "recovered" };
  }
  if (input.priceState === "unavailable" || input.decimalsState === "unavailable") {
    return { kind: "unavailable" };
  }
  if (input.priceState === "unpriceable" || input.decimalsState === "unpriceable") {
    return { kind: "unpriceable" };
  }
  const amountNum = Number(input.amountAtomic);
  if (!Number.isFinite(amountNum)) {
    return { kind: "unpriceable" };
  }
  const valueUsd = (amountNum / 10 ** input.decimals) * input.priceUsd;
  return valueUsd >= input.dustUsd ? { kind: "stranded", valueUsd } : { kind: "dust", valueUsd };
}

interface SettlementLineBuckets {
  readonly overdue: ReadonlyArray<SettlementJobRecord>;
  readonly stranded: ReadonlyArray<{
    readonly settlement: SettlementJobRecord;
    readonly valueUsd: number;
  }>;
  readonly recovered: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>;
  readonly unpriceable: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>;
  readonly unavailable: ReadonlyArray<{ readonly settlement: SettlementJobRecord }>;
  readonly expiredUnresolved: ReadonlyArray<SettlementJobRecord>;
}

function collectSettlementBuckets(
  settlements: ReadonlyArray<SettlementJobRecord>,
  classifications: ReadonlyArray<
    ({ readonly settlement: SettlementJobRecord } & StrandedSettlementClassification) | null
  >,
  maxPendingMs: number,
): SettlementLineBuckets {
  const now = Date.now();
  const overdue = settlements
    .filter(
      (s) =>
        s.status !== "confirmed" && s.status !== "terminal" && now - s.createdAt > maxPendingMs,
    )
    .sort((a, b) => a.createdAt - b.createdAt);
  const expiredUnresolved = settlements
    .filter(isExpiredUnresolvedSettlement)
    .sort((a, b) => a.createdAt - b.createdAt);
  const stranded: Array<{ settlement: SettlementJobRecord; valueUsd: number }> = [];
  const recovered: Array<{ settlement: SettlementJobRecord }> = [];
  const unpriceable: Array<{ settlement: SettlementJobRecord }> = [];
  const unavailable: Array<{ settlement: SettlementJobRecord }> = [];
  for (const entry of classifications) {
    if (entry === null) continue;
    if (entry.kind === "stranded")
      stranded.push({ settlement: entry.settlement, valueUsd: entry.valueUsd });
    else if (entry.kind === "recovered") recovered.push({ settlement: entry.settlement });
    else if (entry.kind === "unpriceable") unpriceable.push({ settlement: entry.settlement });
    else if (entry.kind === "unavailable") unavailable.push({ settlement: entry.settlement });
  }
  return { overdue, stranded, recovered, unpriceable, unavailable, expiredUnresolved };
}

interface StatusFrameMarketStageEntry {
  readonly at: string;
  readonly stage: string;
}

interface StatusFrameMarketStage {
  readonly stage: string;
  readonly known: {
    readonly solTrend: boolean;
    readonly feeAltitude: boolean;
    readonly herding: boolean;
    readonly crash: boolean;
  };
  readonly reasons: ReadonlyArray<string>;
  readonly history: ReadonlyArray<StatusFrameMarketStageEntry>;
}

type StatusFramePayload = Omit<StatusJsonOutput, "marketStage"> & {
  readonly marketStage: StatusFrameMarketStage | null;
};

interface SettlementBucketOverdueEntry {
  readonly id: string;
  readonly status: string;
  readonly hours: number;
  readonly error: string | null;
}

interface SettlementBucketTokenEntry {
  readonly poolAddress: string;
  readonly tokenMint: string;
}

interface SettlementBucketStrandedEntry extends SettlementBucketTokenEntry {
  readonly valueUsd: number;
}

interface SettlementBucketsDocument {
  readonly overdue: ReadonlyArray<SettlementBucketOverdueEntry>;
  readonly stranded: ReadonlyArray<SettlementBucketStrandedEntry>;
  readonly recovered: ReadonlyArray<SettlementBucketTokenEntry>;
  readonly unpriceable: ReadonlyArray<SettlementBucketTokenEntry>;
  readonly unavailable: ReadonlyArray<SettlementBucketTokenEntry>;
  readonly expiredUnresolved: ReadonlyArray<SettlementBucketTokenEntry>;
}

/** The status text/message renderer document (`native/blood/status_frame.blood`). */
export interface StatusFrameDocument {
  readonly mode: "text" | "message";
  readonly walletError: string | null;
  readonly settlementBuckets: SettlementBucketsDocument;
  readonly payload: StatusFramePayload;
}

function emptySettlementBucketsDocument(): SettlementBucketsDocument {
  return {
    overdue: [],
    stranded: [],
    recovered: [],
    unpriceable: [],
    unavailable: [],
    expiredUnresolved: [],
  };
}

function tokenEntry(settlement: SettlementJobRecord): SettlementBucketTokenEntry {
  return { poolAddress: settlement.poolAddress, tokenMint: settlement.tokenMint };
}

function toSettlementBucketsDocument(
  buckets: SettlementLineBuckets,
  nowMs: number = Date.now(),
): SettlementBucketsDocument {
  return {
    overdue: buckets.overdue.map((settlement) => ({
      id: settlement.id,
      status: settlement.status,
      hours: (nowMs - settlement.createdAt) / 3_600_000,
      error: settlement.error,
    })),
    stranded: buckets.stranded.map((entry) => ({
      ...tokenEntry(entry.settlement),
      valueUsd: entry.valueUsd,
    })),
    recovered: buckets.recovered.map((entry) => tokenEntry(entry.settlement)),
    unpriceable: buckets.unpriceable.map((entry) => tokenEntry(entry.settlement)),
    unavailable: buckets.unavailable.map((entry) => tokenEntry(entry.settlement)),
    expiredUnresolved: buckets.expiredUnresolved.map(tokenEntry),
  };
}

function toStatusFramePayload(payload: StatusJsonOutput): StatusFramePayload {
  const marketStage = payload.marketStage;
  return {
    ...payload,
    marketStage:
      marketStage === null
        ? null
        : {
            stage: marketStage.stage,
            known: marketStage.known,
            reasons: marketStage.reasons,
            history: marketStage.history.map((entry) => ({
              at: new Date(entry.at).toISOString(),
              stage: entry.stage,
            })),
          },
  };
}

/**
 * The human status text and message summary, rendered by Blood
 * (`native/blood/status_frame.blood`) from the status frame document. Missing or failing
 * Blood binaries fail with an actionable message.
 */
export function renderStatusFrame(
  document: StatusFrameDocument,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  return requireBloodFrame(
    "prism status",
    "status",
    JSON.stringify(document),
    "Run `prism status --json` to emit the JSON document without the renderer.",
    env,
  );
}

/** Collect settlement notification buckets for the human output (network best-effort). */
function readHumanSettlementBuckets(
  db: DbApi,
  config: AppConfig,
  model: HarnessReadModel,
): Effect.Effect<SettlementLineBuckets, never, AdapterService> {
  return Effect.gen(function* () {
    const adapter = yield* AdapterService;
    const wallet = model.autonomous.walletAddress ?? "paper";
    const settlements = yield* db
      .listSettlementJobs(wallet, config.agentInstanceId)
      .pipe(Effect.catch(() => Effect.succeed<ReadonlyArray<SettlementJobRecord>>([])));
    const newestConfirmedAt = new Map<string, number>();
    for (const settlement of settlements) {
      if (settlement.status !== "confirmed") continue;
      const previous = newestConfirmedAt.get(settlement.tokenMint);
      if (previous === undefined || settlement.createdAt > previous) {
        newestConfirmedAt.set(settlement.tokenMint, settlement.createdAt);
      }
    }
    const strandedCandidates = settlements.filter(
      (settlement) =>
        settlement.status === "terminal" &&
        settlement.confirmedOutputAtomic === null &&
        (newestConfirmedAt.get(settlement.tokenMint) ?? -1) < settlement.createdAt,
    );
    if (strandedCandidates.length === 0) {
      return collectSettlementBuckets(settlements, [], config.settlementMaxPendingMs);
    }
    const mints = [...new Set(strandedCandidates.map((s) => s.tokenMint))];
    const walletBalances = new Map<string, bigint>();
    if (adapter.hasWallet()) {
      const results = yield* Effect.all(
        mints.map((mint) =>
          adapter.getTokenBalance(mint).pipe(
            Effect.map((balance) => ({ mint, balance })),
            Effect.catchCause(() => Effect.succeed(null)),
          ),
        ),
        { concurrency: 4 },
      );
      for (const result of results) {
        if (result !== null) walletBalances.set(result.mint, result.balance);
      }
    }
    const priceableMints = mints.filter((mint) => walletBalances.get(mint) !== 0n);
    const priceLookup = yield* lookupStrandedPrices(adapter, priceableMints);
    const decimalsLookup = yield* lookupStrandedDecimals(adapter, priceLookup, priceableMints);
    const classifications = strandedCandidates.map((settlement) => {
      const price = priceLookup.get(settlement.tokenMint) ?? {
        state: "unpriceable" as const,
        value: 0,
      };
      const decimals = decimalsLookup.get(settlement.tokenMint) ?? {
        state: "unpriceable" as const,
        value: 0,
      };
      return {
        settlement,
        ...classifyStrandedSettlement({
          priceState: price.state,
          priceUsd: price.value,
          decimalsState: decimals.state,
          decimals: decimals.value,
          amountAtomic: settlement.amountAtomic,
          dustUsd: config.settlementDustUsd,
          walletBalanceAtomic: walletBalances.get(settlement.tokenMint) ?? null,
        }),
      };
    });
    return collectSettlementBuckets(settlements, classifications, config.settlementMaxPendingMs);
  });
}

function lookupStrandedPrices(
  adapter: AdapterApi,
  mints: ReadonlyArray<string>,
): Effect.Effect<Map<string, StrandedLookup>, never> {
  const resolvePriceForMint = (
    mint: string,
  ): Effect.Effect<{ readonly mint: string } & StrandedLookup, never> =>
    adapter.getTokenPrices([mint], { useFallback: false }).pipe(
      Effect.map((p) => {
        const price = p[mint] ?? 0;
        return {
          mint,
          state: lookupStateForPositive(price),
          value: price,
        };
      }),
      Effect.catchCause(() => Effect.succeed({ mint, state: "unpriceable" as const, value: 0 })),
    );
  return adapter.getTokenPrices(mints, { useFallback: false }).pipe(
    Effect.map((fetched) => {
      const entries: Array<[string, StrandedLookup]> = mints.map((mint) => {
        const price = fetched[mint] ?? 0;
        return [mint, { state: lookupStateForPositive(price), value: price }];
      });
      return new Map<string, StrandedLookup>(entries);
    }),
    Effect.catchCause(() =>
      Effect.all(mints.map(resolvePriceForMint), { concurrency: 4 }).pipe(
        Effect.map(
          (results) => new Map(results.map((r) => [r.mint, { state: r.state, value: r.value }])),
        ),
      ),
    ),
  );
}

function lookupStrandedDecimals(
  adapter: AdapterApi,
  priceLookup: ReadonlyMap<string, StrandedLookup>,
  mints: ReadonlyArray<string>,
): Effect.Effect<Map<string, StrandedLookup>, never> {
  return Effect.gen(function* () {
    const decimalsLookup = new Map<string, StrandedLookup>();
    const results = yield* Effect.all(
      mints
        .filter((mint) => priceLookup.get(mint)?.state === "ok")
        .map((mint) =>
          adapter.getTokenDecimals(mint).pipe(
            Effect.map((decimals) => ({
              mint,
              state: lookupStateForPositive(decimals),
              value: decimals,
            })),
            Effect.catch((err) =>
              Effect.succeed({
                mint,
                state: decimalsFailureState(err),
                value: 0,
              }),
            ),
            Effect.catchCause(() =>
              Effect.succeed({ mint, state: "unpriceable" as const, value: 0 }),
            ),
          ),
        ),
      { concurrency: 4 },
    );
    for (const result of results) {
      decimalsLookup.set(result.mint, { state: result.state, value: result.value });
    }
    return decimalsLookup;
  });
}

export const statusCommand = new Command("status")
  .description("Show current agent status for humans and agent runtimes")
  .option("-j, --json", "Output as JSON for agent consumption")
  .option("-m, --message", "Output a short markdown summary for messaging apps")
  .option("--offline", "DB-only inspection: zero RPC/network reads (instant)")
  .option("--limit <n>", "Max recent decision rows included in JSON output (1-100)", "20")
  .addHelpText(
    "after",
    `\nExamples:
  $ prism status                 # Human-readable status summary
  $ prism status --json          # JSON output for agents / skills
  $ prism status --json --offline --limit 50  # DB-only, bounded, zero RPC
  $ prism status --message       # Markdown summary for Telegram/Discord/Slack/WhatsApp

The status command reads the shared DB-backed harness read model and is safe
to call from agent skills or cron jobs. It does not require the engine to be
running. --offline skips wallet/SOL RPC reads for instant DB-only results.`,
  )
  .action(
    async (opts: { json?: boolean; message?: boolean; offline?: boolean; limit?: string }) => {
      try {
        const limit = parseStatusLimit(opts.limit);
        const offline = opts.offline === true;
        const json = opts.json === true;
        const message = opts.message === true;
        const dbPath = resolveCliDbPath();
        // Online paths (including `--json`) keep the live wallet/SOL reads and
        // lazily build the adapter layer; `--offline` stays on the DB+Config
        // layer (no adapter import, no SDK graph).
        const liveReads = !offline;
        const loadPayload = (
          walletBalanceUsd: number | null | undefined,
          solPriceUsd: number | null | undefined,
        ) =>
          Effect.gen(function* () {
            const db = yield* DbService;
            const config = yield* ConfigService;
            const payload = yield* buildStatusPayload({
              db,
              config,
              dbPath,
              decisionLimit: limit,
              walletBalanceUsd,
              solPriceUsd,
            });
            return { db, config, payload };
          });
        if (liveReads) {
          const [{ buildCliStatusCoreLayer }, { readCliWalletBalance, readCliSolPriceUsd }] =
            await Promise.all([import("./runtime-adapter.js"), import("./lib/portfolio-state.js")]);
          const effectiveWallet = message
            ? null
            : (await import("./wallet.js")).resolveEffectivePubkey();
          await Effect.runPromise(
            Effect.gen(function* () {
              // Online reads keep null = FAILED (unknown) so a timed-out wallet
              // read does not silently fall back to a stale heartbeat balance;
              // the pair shares one bounded timeout and runs concurrently.
              const live = yield* readLiveWalletSnapshot(
                readCliWalletBalance(),
                readCliSolPriceUsd(),
              );
              const { db, config, payload } = yield* loadPayload(
                live.walletBalanceUsd,
                live.solPriceUsd,
              );
              if (json) {
                console.log(JSON.stringify(payload, null, 2));
                return;
              }
              if (message) {
                console.log(
                  renderStatusFrame({
                    mode: "message",
                    walletError: null,
                    settlementBuckets: emptySettlementBucketsDocument(),
                    payload: toStatusFramePayload(payload),
                  }),
                );
                return;
              }
              const buckets = yield* readHumanSettlementBuckets(db, config, payload);
              console.log(
                renderStatusFrame({
                  mode: "text",
                  walletError: effectiveWallet?.error ?? null,
                  settlementBuckets: toSettlementBucketsDocument(buckets),
                  payload: toStatusFramePayload(payload),
                }),
              );
            }).pipe(Effect.provide(buildCliStatusCoreLayer(dbPath))),
          );
        } else {
          const effectiveWallet = json
            ? null
            : (await import("./wallet.js")).resolveEffectivePubkey();
          await Effect.runPromise(
            Effect.gen(function* () {
              const { payload } = yield* loadPayload(undefined, undefined);
              if (json) {
                console.log(JSON.stringify(payload, null, 2));
                return;
              }
              if (message) {
                console.log(
                  renderStatusFrame({
                    mode: "message",
                    walletError: null,
                    settlementBuckets: emptySettlementBucketsDocument(),
                    payload: toStatusFramePayload(payload),
                  }),
                );
                return;
              }
              console.log(
                renderStatusFrame({
                  mode: "text",
                  walletError: effectiveWallet?.error ?? null,
                  settlementBuckets: emptySettlementBucketsDocument(),
                  payload: toStatusFramePayload(payload),
                }),
              );
            }).pipe(Effect.provide(buildCliDbConfigLayer(dbPath))),
          );
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`Status command failed: ${message}`);
        console.error(`✗ Failed to load status: ${message}`);
        process.exit(1);
      }
    },
  );
