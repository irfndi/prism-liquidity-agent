/**
 * ATA rent-reclaim wallet discovery, exclusions, bot provenance and the opt-in
 * guarded sub-dust burn+close pass.
 *
 * Extracted from `wallet-and-positions.ts` (file-size ratchet). The runtime is
 * constructed once per adapter instance so the enumerated wallet-account cache
 * survives scan cycles; the zero-balance close path stays in the adapter.
 */
import {
  PACKET_DATA_SIZE,
  PublicKey,
  Transaction,
  type AccountInfo,
  type Keypair,
} from "@solana/web3.js";
import { TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import * as Effect from "effect/Effect";
import { createLogger } from "../../logger.js";
import { AdapterError, underlyingErrorMessage } from "../../errors.js";
import { SOL_MINT } from "../../constants.js";
import {
  ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS,
  TOKEN_ACCOUNT_BASE64_CONFIG,
} from "../types-and-constants.js";
import {
  buildDustBurnCloseInstructions,
  decodeReclaimTokenAccount,
  type WalletTokenAccountForReclaim,
} from "../../ata-rent-reclaim.js";
import {
  ATA_DUST_BURN_MAX_SOL_LAMPORTS,
  ATA_DUST_BURN_MAX_USD_MICROS,
  evaluateAtaDustBurn,
  majorMintsFor,
  mintDecimalsForBurn,
  token2022MintSafeForBurn,
  tokenAccountSafeForBurn,
  type AtaDustBurnAccount,
  type AtaDustBurnAccountContext,
} from "../../ata-dust-burn.js";
import { evaluateAtaDustBurnKernel } from "../../blood-ata-reclaim-kernels.js";
import { assertTransactionProgramsAllowed } from "../../tx-program-allowlist.js";
import type { AdapterRuntimeContext } from "./context.js";
import type { PricesRuntime } from "./prices-and-metadata.js";

const logger = createLogger("adapter-service");

const ACTIVE_ENTRY_OPERATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const SUBMITTED_ENTRY_OPERATION_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

interface AtaReclaimExclusionsResult {
  readonly stablecoinMints: ReadonlySet<string>;
  readonly openPositionMints: ReadonlySet<string>;
  readonly settlementMints: ReadonlySet<string>;
  readonly activeEntryMints: ReadonlySet<string>;
}

interface AtaDustBurnProvenance {
  readonly pendingFeeConversionMints: ReadonlySet<string>;
  readonly botProvenanceMints: ReadonlySet<string>;
}

interface AtaReclaimRuntimeDeps {
  readonly config: AdapterRuntimeContext["config"];
  readonly db: AdapterRuntimeContext["db"];
  readonly rpcCall: AdapterRuntimeContext["rpcCall"];
  readonly sendRawTransaction: AdapterRuntimeContext["sendRawTransaction"];
  readonly confirmSignatureOrFail: AdapterRuntimeContext["confirmSignatureOrFail"];
  readonly applyLegacyTransactionGuards: AdapterRuntimeContext["applyLegacyTransactionGuards"];
  readonly legacyTransactionWireSizeOrNull: AdapterRuntimeContext["legacyTransactionWireSizeOrNull"];
  readonly invalidateBalanceCaches: AdapterRuntimeContext["invalidateBalanceCaches"];
  readonly fetchTokenPrices: PricesRuntime["fetchTokenPrices"];
  readonly fetchPositionSlices: (
    walletAddress: string,
  ) => Effect.Effect<{ readonly rows: ReadonlyArray<{ readonly poolAddress: string }> }, Error>;
  readonly getPoolImmutableMeta: (
    poolAddress: string,
  ) => Effect.Effect<{ readonly tokenXMint: string; readonly tokenYMint: string }, Error>;
}

interface DustBurnBurned {
  readonly address: string;
  readonly mint: string;
  readonly programId: "token" | "token-2022";
  readonly amountAtomic: bigint;
  readonly valueUsd: number;
  readonly valueSol: number;
  readonly lamports: number;
}

interface DustBurnUnresolved {
  readonly address: string;
  readonly mint: string;
  readonly programId: "token" | "token-2022";
  readonly amountAtomic: bigint;
  readonly valueUsd: number;
  readonly valueSol: number;
  readonly signature: string;
  readonly lamports: number;
}

interface DustBurnSkipped {
  readonly address: string;
  readonly mint: string;
  readonly programId: "token" | "token-2022";
  readonly reason: string;
}

export interface DustBurnPassResult {
  readonly candidates: number;
  readonly burned: ReadonlyArray<DustBurnBurned>;
  readonly unresolved: ReadonlyArray<DustBurnUnresolved>;
  readonly skipped: ReadonlyArray<DustBurnSkipped>;
  readonly signatures: ReadonlyArray<string>;
}

interface DustBurnPassArgs {
  /** The explicit opt-in flag carried into the verdict (defense in depth). */
  readonly enabled: boolean;
  readonly wallet: Keypair;
  readonly walletAddress: string;
  readonly walletAccounts: ReadonlyArray<WalletTokenAccountForReclaim>;
  readonly exclusions: AtaReclaimExclusionsResult & {
    readonly pendingFeeConversionMints: ReadonlySet<string>;
    readonly botProvenanceMints: ReadonlySet<string>;
  };
  readonly dryRun: boolean;
  readonly maxPerCycle: number;
}

interface AtaReclaimRuntime {
  readonly readWalletAccounts: (
    walletPubkey: PublicKey,
  ) => Effect.Effect<ReadonlyArray<WalletTokenAccountForReclaim>, Error>;
  readonly collectExclusions: (
    walletAddress: string,
  ) => Effect.Effect<AtaReclaimExclusionsResult, Error>;
  readonly collectDustProvenance: (
    walletAddress: string,
  ) => Effect.Effect<AtaDustBurnProvenance, Error>;
  readonly runDustPass: (args: DustBurnPassArgs) => Effect.Effect<DustBurnPassResult, Error>;
  readonly invalidateWalletAccountsCache: () => void;
}

export function createAtaReclaimRuntime(deps: AtaReclaimRuntimeDeps): AtaReclaimRuntime {
  const {
    config,
    db,
    rpcCall,
    sendRawTransaction,
    confirmSignatureOrFail,
    applyLegacyTransactionGuards,
    legacyTransactionWireSizeOrNull,
    invalidateBalanceCaches,
    fetchTokenPrices,
    fetchPositionSlices,
    getPoolImmutableMeta,
  } = deps;

  // Empty-ATA rent reclaim runs once per scan cycle, but the wallet's token
  // account set changes only on transactions. Cache the enumerated accounts
  // across multiple scan cycles (invalidated on every mutating tx, and each
  // selected ATA is still re-checked on-chain before any close transaction)
  // so two getTokenAccountsByOwner calls are not paid every cycle for an
  // unchanged wallet.
  const walletAccountsCacheTtlMs = Math.max(30 * 60_000, config.scanIntervalMs ?? 600_000);
  let walletAccountsCache:
    | {
        readonly walletAddress: string;
        readonly fetchedAt: number;
        readonly accounts: ReadonlyArray<WalletTokenAccountForReclaim>;
      }
    | undefined;
  let walletAccountsGeneration = 0;

  function readWalletAccounts(
    walletPubkey: PublicKey,
  ): Effect.Effect<ReadonlyArray<WalletTokenAccountForReclaim>, Error> {
    return Effect.gen(function* () {
      const walletAddress = walletPubkey.toBase58();
      const cached = walletAccountsCache;
      if (
        cached !== undefined &&
        cached.walletAddress === walletAddress &&
        Date.now() - cached.fetchedAt < walletAccountsCacheTtlMs
      ) {
        return cached.accounts;
      }
      const generation = walletAccountsGeneration;
      const byAddress = new Map<string, WalletTokenAccountForReclaim>();
      for (const programId of [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID]) {
        const response = yield* rpcCall((conn) =>
          conn.getTokenAccountsByOwner(walletPubkey, { programId }, TOKEN_ACCOUNT_BASE64_CONFIG),
        );
        for (const entry of response.value) {
          if (!entry.account.owner.equals(programId)) continue;
          const decoded = decodeReclaimTokenAccount({
            pubkey: entry.pubkey,
            account: entry.account,
            expectedProgramId: programId,
          });
          if (decoded !== null) byAddress.set(decoded.address, decoded);
        }
      }
      const accounts = [...byAddress.values()];
      if (generation === walletAccountsGeneration) {
        walletAccountsCache = {
          walletAddress,
          fetchedAt: Date.now(),
          accounts,
        };
      }
      return accounts;
    });
  }

  function poolMintsForAtaReclaim(
    poolAddress: string,
  ): Effect.Effect<readonly [string, string], Error> {
    return Effect.gen(function* () {
      const meta = yield* getPoolImmutableMeta(poolAddress);
      return [meta.tokenXMint, meta.tokenYMint] as const;
    });
  }

  function collectExclusions(
    walletAddress: string,
  ): Effect.Effect<AtaReclaimExclusionsResult, Error> {
    // oxlint-disable-next-line complexity -- ordered DB + fresh-chain exclusion gathering.
    return Effect.gen(function* () {
      const agentInstanceId = config.agentInstanceId ?? "primary";
      const openPositionMints = new Set<string>();
      const poolsNeedingMintLookup = new Set<string>();
      const openPositions = yield* db.getAllPositions();
      for (const pos of openPositions) {
        if (pos.tokenXMint) openPositionMints.add(pos.tokenXMint);
        if (pos.tokenYMint) openPositionMints.add(pos.tokenYMint);
        if (!pos.tokenXMint || !pos.tokenYMint) poolsNeedingMintLookup.add(pos.poolAddress);
      }
      const pendingCloseIds = yield* db.getPendingCloseVerificationPositions();
      for (const positionId of pendingCloseIds) {
        const pos = yield* db.getPosition(positionId);
        if (pos === null) continue;
        if (pos.tokenXMint) openPositionMints.add(pos.tokenXMint);
        if (pos.tokenYMint) openPositionMints.add(pos.tokenYMint);
        if (!pos.tokenXMint || !pos.tokenYMint) poolsNeedingMintLookup.add(pos.poolAddress);
      }
      // Fresh on-chain positions: read the whole wallet position set so a
      // position opened outside Prism protects its pool-leg ATAs too.
      const chainPositions = yield* fetchPositionSlices(walletAddress);
      for (const row of chainPositions.rows) {
        poolsNeedingMintLookup.add(row.poolAddress);
      }
      for (const poolAddress of poolsNeedingMintLookup) {
        const [tokenX, tokenY] = yield* poolMintsForAtaReclaim(poolAddress);
        openPositionMints.add(tokenX);
        openPositionMints.add(tokenY);
      }
      const settlementMints = new Set<string>();
      const now = Date.now();
      const settlementJobs = yield* db.listSettlementJobs(walletAddress, agentInstanceId);
      for (const job of settlementJobs) {
        const nonTerminal = job.status !== "confirmed" && job.status !== "terminal";
        const recentlyBroadcast =
          job.txSignature !== null &&
          now - job.updatedAt <= ATA_RECLAIM_SETTLEMENT_LANDING_GRACE_MS;
        if (nonTerminal || recentlyBroadcast) settlementMints.add(job.tokenMint);
      }
      const activeEntryMints = new Set<string>();
      const operations = yield* db.listExecutionOperations(walletAddress, agentInstanceId);
      for (const operation of operations) {
        if (operation.operationType !== "entry") continue;
        const age = now - operation.updatedAt;
        const active =
          ((operation.status === "planned" ||
            operation.status === "prepared" ||
            operation.status === "retryable") &&
            age <= ACTIVE_ENTRY_OPERATION_MAX_AGE_MS) ||
          (operation.status === "submitted" && age <= SUBMITTED_ENTRY_OPERATION_MAX_AGE_MS);
        if (active) activeEntryMints.add(operation.tokenMint);
      }
      return {
        stablecoinMints: config.stablecoinMints ?? new Set<string>(),
        openPositionMints,
        settlementMints,
        activeEntryMints,
      };
    });
  }

  /**
   * Bot lineage for the guarded dust path: mints Prism itself once held
   * (closed position) or terminal-settled/converted. Pending/partial fee
   * conversions are a HARD exclusion, never provenance. Any ledger read that
   * is unavailable fails the Effect, and the caller then refuses the whole
   * dust pass (fail-closed) instead of burning an unproven mint.
   */
  function collectDustProvenance(
    walletAddress: string,
  ): Effect.Effect<AtaDustBurnProvenance, Error> {
    // oxlint-disable-next-line complexity -- ordered ledger provenance reads.
    return Effect.gen(function* () {
      const agentInstanceId = config.agentInstanceId ?? "primary";
      const botProvenanceMints = new Set<string>();
      const closedPositions = yield* db.getClosedPositions();
      for (const position of closedPositions) {
        // `getClosedPositions` also returns paper-exited rows. Only a real
        // close (`closed_at` set) is live bot lineage; a paper simulation
        // must never make a user-acquired balance burnable after a switch
        // from paper to live on the same database.
        if (position.closedAt === null) continue;
        if (position.tokenXMint) botProvenanceMints.add(position.tokenXMint);
        if (position.tokenYMint) botProvenanceMints.add(position.tokenYMint);
      }
      const settlementJobs = yield* db.listSettlementJobs(walletAddress, agentInstanceId);
      for (const job of settlementJobs) {
        if (job.status === "confirmed" || job.status === "terminal") {
          botProvenanceMints.add(job.tokenMint);
        }
      }
      const listFeeConversionPending = db.listFeeConversionPending;
      if (listFeeConversionPending === undefined) {
        return yield* Effect.fail(new Error("fee_conversion_pending ledger is unavailable"));
      }
      const pendingFeeConversionMints = new Set<string>();
      const feeConversions = yield* listFeeConversionPending();
      for (const row of feeConversions) {
        if (row.status === "converted" || row.status === "terminal") {
          botProvenanceMints.add(row.mint);
        } else {
          pendingFeeConversionMints.add(row.mint);
        }
      }
      return { pendingFeeConversionMints, botProvenanceMints };
    });
  }

  function skipIdentity(account: {
    readonly address: string;
    readonly mint: string;
    readonly programId: "token" | "token-2022";
  }): DustBurnSkipped {
    return {
      address: account.address,
      mint: account.mint,
      programId: account.programId,
      reason: "",
    };
  }

  /**
   * Guarded sub-dust burn+close pass. Every stage re-reads and re-verifies:
   * static exclusions -> fresh token/mint accounts -> fresh live prices ->
   * the integer verdict kernel (Lean/Blood twin) -> one atomic Burn+Close tx.
   * Any unknown/unavailable input skips the account, never the cycle.
   */
  function runDustPass(args: DustBurnPassArgs): Effect.Effect<DustBurnPassResult, Error> {
    // oxlint-disable-next-line complexity -- ordered fail-closed re-verification stages.
    return Effect.gen(function* () {
      if (!args.enabled) {
        return { candidates: 0, burned: [], unresolved: [], skipped: [], signatures: [] };
      }
      const { wallet: activeWallet, walletAddress, exclusions } = args;
      const skipped: DustBurnSkipped[] = [];
      const majors = majorMintsFor(exclusions.stablecoinMints);
      const candidates: WalletTokenAccountForReclaim[] = [];
      for (const account of args.walletAccounts) {
        if (account.amountAtomic <= 0n) continue;
        if (account.owner !== walletAddress || account.state !== "initialized") continue;
        if (majors.has(account.mint)) {
          skipped.push({ ...skipIdentity(account), reason: "major-mint-excluded" });
          continue;
        }
        if (exclusions.openPositionMints.has(account.mint)) {
          skipped.push({ ...skipIdentity(account), reason: "open-position-mint" });
          continue;
        }
        if (exclusions.settlementMints.has(account.mint)) {
          skipped.push({ ...skipIdentity(account), reason: "settlement-mint" });
          continue;
        }
        if (exclusions.activeEntryMints.has(account.mint)) {
          skipped.push({ ...skipIdentity(account), reason: "active-entry-mint" });
          continue;
        }
        if (exclusions.pendingFeeConversionMints.has(account.mint)) {
          skipped.push({ ...skipIdentity(account), reason: "pending-fee-conversion-mint" });
          continue;
        }
        if (!exclusions.botProvenanceMints.has(account.mint)) {
          skipped.push({ ...skipIdentity(account), reason: "unknown-mint-provenance" });
          continue;
        }
        candidates.push(account);
      }
      candidates.sort((left, right) => (left.address < right.address ? -1 : 1));
      // The per-cycle cap bounds BURN TRANSACTIONS, never the scan: a bounded
      // window must look past accounts refused by valuation/extension checks,
      // otherwise three permanently-refused prefix accounts would starve every
      // eligible account behind them.
      const scanLimit = Math.min(24, Math.max(args.maxPerCycle * 4, args.maxPerCycle + 4));
      const selected = candidates.slice(0, scanLimit);
      for (const extra of candidates.slice(scanLimit)) {
        skipped.push({ ...skipIdentity(extra), reason: "scan-window-deferred" });
      }
      if (selected.length === 0) {
        return { candidates: 0, burned: [], unresolved: [], skipped, signatures: [] };
      }
      const accountPubkeys = selected.map((account) => new PublicKey(account.address));
      const mintPubkeys = selected.map((account) => new PublicKey(account.mint));
      const infos = yield* rpcCall((conn) =>
        conn.getMultipleAccountsInfo([...accountPubkeys, ...mintPubkeys]),
      );
      interface VerifiedDust {
        readonly account: AtaDustBurnAccount;
        readonly accountInfo: AccountInfo<Buffer>;
        readonly mintDecimals: number | null;
        readonly token2022Safe: boolean;
        readonly tokenAccountSafe: boolean;
      }
      const verified: VerifiedDust[] = [];
      for (let index = 0; index < selected.length; index += 1) {
        const enumerated = selected[index]!;
        const accountInfo = infos[index] ?? null;
        const mintInfo = infos[selected.length + index] ?? null;
        const expectedProgramId =
          enumerated.programId === "token-2022" ? TOKEN_2022_PROGRAM_ID : TOKEN_PROGRAM_ID;
        if (accountInfo === null || mintInfo === null) {
          skipped.push({
            ...skipIdentity(enumerated),
            reason: accountInfo === null ? "account-closed-before-send" : "mint-unavailable",
          });
          continue;
        }
        const fresh = decodeReclaimTokenAccount({
          pubkey: accountPubkeys[index]!,
          account: accountInfo,
          expectedProgramId,
        });
        if (
          fresh === null ||
          fresh.mint !== enumerated.mint ||
          fresh.owner !== walletAddress ||
          fresh.state !== "initialized"
        ) {
          skipped.push({
            ...skipIdentity(enumerated),
            reason: "account-state-changed-before-send",
          });
          continue;
        }
        if (fresh.amountAtomic <= 0n) {
          skipped.push({ ...skipIdentity(enumerated), reason: "zero-balance-before-send" });
          continue;
        }
        const tokenAccountSafe = tokenAccountSafeForBurn({
          pubkey: accountPubkeys[index]!,
          account: accountInfo,
          programId: expectedProgramId,
        });
        const mintDecimals = mintDecimalsForBurn({
          pubkey: mintPubkeys[index]!,
          account: mintInfo,
          programId: expectedProgramId,
        });
        const token2022Safe =
          mintInfo.owner.equals(expectedProgramId) &&
          token2022MintSafeForBurn({ owner: mintInfo.owner, data: mintInfo.data });
        verified.push({
          account: {
            address: fresh.address,
            mint: fresh.mint,
            programId: fresh.programId,
            owner: fresh.owner,
            amountAtomic: fresh.amountAtomic,
            state: fresh.state,
            lamports: accountInfo.lamports,
          },
          accountInfo,
          mintDecimals,
          token2022Safe,
          tokenAccountSafe,
        });
      }
      if (verified.length === 0) {
        return { candidates: selected.length, burned: [], unresolved: [], skipped, signatures: [] };
      }
      const uniqueMints = [...new Set(verified.map((entry) => entry.account.mint))];
      const prices = yield* fetchTokenPrices([...uniqueMints, SOL_MINT], {
        useFallback: false,
        bypassCache: true,
      }).pipe(Effect.catch(() => Effect.succeed<Record<string, number>>({})));
      const solPriceUsd = prices[SOL_MINT];
      const eligible: Array<{
        readonly verified: VerifiedDust;
        readonly evaluation: ReturnType<typeof evaluateAtaDustBurn>;
      }> = [];
      for (const entry of verified) {
        const context: AtaDustBurnAccountContext = {
          enabled: args.enabled,
          walletAddress,
          stablecoinMints: exclusions.stablecoinMints,
          openPositionMints: exclusions.openPositionMints,
          settlementMints: exclusions.settlementMints,
          activeEntryMints: exclusions.activeEntryMints,
          pendingFeeConversionMints: exclusions.pendingFeeConversionMints,
          botProvenanceMints: exclusions.botProvenanceMints,
          mintPriceUsd: prices[entry.account.mint],
          solPriceUsd,
          mintDecimals: entry.mintDecimals,
          token2022Safe: entry.tokenAccountSafe && entry.token2022Safe ? true : null,
          maxDustLamports: ATA_DUST_BURN_MAX_SOL_LAMPORTS,
          maxDustUsdMicros: ATA_DUST_BURN_MAX_USD_MICROS,
        };
        const evaluation = evaluateAtaDustBurn(entry.account, context);
        if (!evaluation.verdict.allowed) {
          skipped.push({
            ...skipIdentity(entry.account),
            reason: evaluation.verdict.reason ?? "dust-burn-refused",
          });
          continue;
        }
        const kernelVerdict = yield* Effect.tryPromise({
          try: () =>
            evaluateAtaDustBurnKernel(evaluation.kernelInput, {
              warn: logger.warn.bind(logger),
            }),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        }).pipe(
          // Fail-safe to the TypeScript source of truth: the wrapper already
          // falls back internally, so a throw can only mean a broken worker.
          Effect.catch(() => Effect.succeed(evaluation.verdict)),
        );
        if (!kernelVerdict.allowed) {
          skipped.push({ ...skipIdentity(entry.account), reason: "dust-kernel-refused" });
          continue;
        }
        eligible.push({ verified: entry, evaluation });
      }
      if (args.dryRun) {
        return { candidates: eligible.length, burned: [], unresolved: [], skipped, signatures: [] };
      }
      if (eligible.length === 0) {
        return { candidates: 0, burned: [], unresolved: [], skipped, signatures: [] };
      }
      const sendable = eligible.slice(0, args.maxPerCycle);
      for (const extra of eligible.slice(args.maxPerCycle)) {
        skipped.push({ ...skipIdentity(extra.verified.account), reason: "per-cycle-cap" });
      }
      const sendContext = yield* rpcCall((conn) => conn.getLatestBlockhash());
      const burned: DustBurnBurned[] = [];
      const unresolved: DustBurnUnresolved[] = [];
      const signatures: string[] = [];
      for (const entry of sendable) {
        const { account } = entry.verified;
        const sendResult = yield* Effect.gen(function* () {
          const plan = buildDustBurnCloseInstructions({
            wallet: activeWallet.publicKey,
            account: {
              address: account.address,
              mint: account.mint,
              programId: account.programId,
              amountAtomic: account.amountAtomic,
            },
          });
          const tx = new Transaction({
            feePayer: activeWallet.publicKey,
            recentBlockhash: sendContext.blockhash,
          });
          tx.add(...plan.instructions);
          yield* Effect.tryPromise({
            try: () => applyLegacyTransactionGuards(tx, false, false),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          const wireSize = legacyTransactionWireSizeOrNull(tx);
          if (wireSize === null || wireSize > PACKET_DATA_SIZE) {
            throw new AdapterError({
              message: `[tx-size] dust burn+close transaction is ${
                wireSize === null ? `>${PACKET_DATA_SIZE}` : String(wireSize)
              } bytes > ${PACKET_DATA_SIZE}-byte Solana limit — refusing to broadcast`,
            });
          }
          yield* Effect.try({
            try: () => assertTransactionProgramsAllowed(tx, { context: "reclaim" }),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          tx.sign(activeWallet);
          return yield* sendRawTransaction(tx.serialize(), {
            skipPreflight: false,
            preflightCommitment: "confirmed",
          });
        }).pipe(Effect.result);
        if (sendResult._tag === "Failure") {
          logger.warn("ATA dust burn+close failed", {
            address: account.address,
            mint: account.mint,
            error: underlyingErrorMessage(sendResult.failure),
          });
          skipped.push({ ...skipIdentity(account), reason: "burn-close-failed" });
          continue;
        }
        const signature = sendResult.success;
        const confirmation = yield* confirmSignatureOrFail(
          signature,
          sendContext.lastValidBlockHeight,
        ).pipe(Effect.result);
        if (confirmation._tag === "Failure") {
          // The burn+close may have landed. Keep the submitted signature and
          // account details as an UNRESOLVED receipt (never a confirmed burn),
          // invalidate caches so the next pass re-reads the account, and let
          // the operator reconcile the signature.
          unresolved.push({
            address: account.address,
            mint: account.mint,
            programId: account.programId,
            amountAtomic: account.amountAtomic,
            valueUsd: entry.evaluation.valueUsd ?? 0,
            valueSol: entry.evaluation.valueSol ?? 0,
            signature,
            lamports: account.lamports,
          });
          logger.warn("rent_reclaim_dust_burn_unresolved", {
            event: "rent_reclaim_dust_burn_unresolved",
            wallet: walletAddress,
            signature,
            address: account.address,
            mint: account.mint,
            programId: account.programId,
            amountAtomic: account.amountAtomic.toString(),
            valueUsd: entry.evaluation.valueUsd,
            valueSol: entry.evaluation.valueSol,
            lamportsReclaimed: account.lamports,
            error: underlyingErrorMessage(confirmation.failure),
          });
          skipped.push({ ...skipIdentity(account), reason: "burn-close-unconfirmed" });
          yield* invalidateBalanceCaches;
          continue;
        }
        signatures.push(signature);
        burned.push({
          address: account.address,
          mint: account.mint,
          programId: account.programId,
          amountAtomic: account.amountAtomic,
          valueUsd: entry.evaluation.valueUsd ?? 0,
          valueSol: entry.evaluation.valueSol ?? 0,
          lamports: account.lamports,
        });
        logger.info("rent_reclaim_dust_burn", {
          event: "rent_reclaim_dust_burn",
          wallet: walletAddress,
          signature,
          address: account.address,
          mint: account.mint,
          programId: account.programId,
          amountAtomic: account.amountAtomic.toString(),
          valueUsd: entry.evaluation.valueUsd,
          valueSol: entry.evaluation.valueSol,
          valueUsdMicros: entry.evaluation.valueUsdMicros?.toString() ?? null,
          valueSolLamports: entry.evaluation.valueSolLamports?.toString() ?? null,
          lamportsReclaimed: account.lamports,
          maxDustLamports: entry.evaluation.kernelInput.maxDustLamports.toString(),
          maxDustUsdMicros: entry.evaluation.kernelInput.maxDustUsdMicros.toString(),
        });
        yield* invalidateBalanceCaches;
      }
      return { candidates: eligible.length, burned, unresolved, skipped, signatures };
    });
  }

  function invalidateWalletAccountsCache(): void {
    walletAccountsCache = undefined;
    walletAccountsGeneration += 1;
  }

  return {
    readWalletAccounts,
    collectExclusions,
    collectDustProvenance,
    runDustPass,
    invalidateWalletAccountsCache,
  };
}
