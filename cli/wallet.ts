import { Command } from "commander";
import fs from "fs";
import path from "path";
import readline from "readline";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import { SOL_MINT } from "../engine/constants.js";
import { getPrismUserConfigDir } from "../engine/paths.js";
import { getWalletKeystorePath } from "../engine/wallet-keystore.js";
import {
  generateEvmWalletFile,
  getEvmWalletKeystorePath,
  resolveEffectiveEvmWallet,
} from "../engine/evm-wallet-keystore.js";
import {
  EVM_BASE_BSC_CHAINS,
  createBaseBscReadOnlyContext,
  formatEvmFundingSummary,
} from "../engine/chains/evm-base-bsc.js";
import { LocalKeypairSigner } from "../engine/signer-service.js";
import type { WalletDustBalance, WalletDustReport } from "../engine/wallet-dust.js";
import { isJsonCliInvocation } from "./runtime.js";

const WALLET_DIR = getPrismUserConfigDir();
const WALLET_FILE = getWalletKeystorePath();

function ensureWalletDir() {
  if (!fs.existsSync(WALLET_DIR)) {
    fs.mkdirSync(WALLET_DIR, { recursive: true, mode: 0o700 });
  }
}

function isExistingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

// The `prism` wrapper (scripts/prism.sh) `cd`s into the package root before running
// the CLI, so a relative positional path like `./kp.json` must be resolved against the
// caller's original directory (captured as PRISM_CALLER_CWD), not the package root.
// Falls back to cwd for direct `bun cli/index.ts` invocations where no wrapper set it.
function resolveImportPath(candidate: string): string {
  if (path.isAbsolute(candidate)) return candidate;
  const callerCwd = process.env.PRISM_CALLER_CWD;
  return callerCwd ? path.resolve(callerCwd, candidate) : candidate;
}

function guardWalletAbsent(force: boolean): void {
  if (fs.existsSync(WALLET_FILE) && !force) {
    console.error("Error: Wallet already exists. Use --force to overwrite.");
    process.exit(1);
  }
}

function writeWalletFile(keypair: Keypair): string {
  const walletData = {
    pubkey: keypair.publicKey.toBase58(),
    secretKey: Array.from(keypair.secretKey),
  };
  fs.writeFileSync(WALLET_FILE, JSON.stringify(walletData, null, 2), { mode: 0o600 });
  fs.chmodSync(WALLET_FILE, 0o600);
  return walletData.pubkey;
}

function loadKeypairFile(resolvedPath: string, displayPath: string): number[] {
  try {
    return JSON.parse(fs.readFileSync(resolvedPath, "utf-8"));
  } catch {
    console.error(`Error: Failed to read or parse keypair file '${displayPath}'`);
    process.exit(1);
  }
}

function parseStdinKeypair(input: string): number[] {
  try {
    return JSON.parse(input);
  } catch {
    console.error("Error: Invalid keypair JSON from stdin");
    process.exit(1);
  }
}

function looksLikeInlineKeypairJson(value: string): boolean {
  return value.trimStart().startsWith("[");
}

async function readImportSecretKey(
  keypairStr: string | undefined,
  fileOpt: string | undefined,
  stdinOpt: boolean,
): Promise<number[]> {
  if (fileOpt) return loadKeypairFile(resolveImportPath(fileOpt), fileOpt);
  if (stdinOpt) return parseStdinKeypair(await readStdin());
  if (keypairStr === undefined) {
    console.error(
      "Error: Keypair required. Provide via --file <path>, --stdin, or a positional path to an existing keypair file.",
    );
    process.exit(1);
  }
  // A positional argument may only be a path to an existing keypair file.
  // Inline keypair JSON on argv is rejected outright: the secret is visible
  // to `ps` and shell history the moment it is typed, so warning alone does
  // not protect it. The rejected value is never echoed back.
  if (isExistingFile(resolveImportPath(keypairStr))) {
    return loadKeypairFile(resolveImportPath(keypairStr), keypairStr);
  }
  if (looksLikeInlineKeypairJson(keypairStr)) {
    console.error(
      "Error: Inline keypair JSON via argv is not accepted: secrets passed as arguments are visible to `ps` and shell history. " +
        "Provide the keypair via --file <path> or --stdin instead.",
    );
    process.exit(1);
  }
  console.error(
    `Error: Keypair file '${keypairStr}' does not exist. Provide the keypair via --file <path> or --stdin instead.`,
  );
  process.exit(1);
}

function buildImportKeypair(secretKey: number[]): Keypair {
  try {
    return Keypair.fromSecretKey(Uint8Array.from(secretKey));
  } catch {
    console.error(
      "Error: Invalid keypair. The secret key array may have the wrong length or format.",
    );
    process.exit(1);
  }
}

/** Resolves the effective wallet identity without hiding malformed configured keys. */
export function resolveEffectivePubkey(): {
  pubkey: string;
  source: "env" | "keystore";
  error?: string;
} | null {
  const envKey = process.env.WALLET_PRIVATE_KEY?.trim();
  if (envKey) {
    try {
      return {
        pubkey: LocalKeypairSigner.fromKeypair(Keypair.fromSecretKey(bs58.decode(envKey))).address,
        source: "env",
      };
    } catch {
      return {
        pubkey: "",
        source: "env",
        error: "WALLET_PRIVATE_KEY is set but could not be decoded as a base58 private key.",
      };
    }
  }
  if (fs.existsSync(WALLET_FILE)) {
    try {
      // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
      const walletData = JSON.parse(fs.readFileSync(WALLET_FILE, "utf-8")) as { pubkey?: string };
      if (walletData.pubkey) {
        return { pubkey: walletData.pubkey, source: "keystore" };
      }
    } catch {
      return null;
    }
  }
  return null;
}

type WalletChain = "solana" | "evm";

interface WalletChainOptions {
  readonly chain?: string | undefined;
}

interface GenerateWalletOptions extends WalletChainOptions {
  readonly force?: boolean | undefined;
}

interface ShowWalletOptions extends WalletChainOptions {
  readonly checkRpc?: boolean | undefined;
}

/** Reject an unknown `--chain` value before any wallet file is touched. */
function resolveWalletChain(raw: string | undefined): WalletChain {
  const chain = (raw ?? "solana").trim();
  if (chain === "solana" || chain === "evm") return chain;
  console.error(`Error: Unknown wallet chain '${chain}'. Use 'solana' (default) or 'evm'.`);
  process.exit(1);
}

function generateEvmWallet(force: boolean): void {
  try {
    const { address, keystorePath } = generateEvmWalletFile({ force });
    console.log("✓ New EVM wallet created");
    console.log(`  Address: ${address}`);
    console.log(`  Saved to: ${keystorePath} (mode 0600)`);
    console.log(formatEvmFundingSummary(address));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}

/**
 * Verify every configured EVM RPC endpoint by chain id. Success/failure lines
 * name the env key only — the URL itself is never printed (it may carry an
 * API key). Returns false when any configured endpoint failed.
 */
async function checkEvmRpcEndpoints(): Promise<boolean> {
  console.log("EVM RPC health check:");
  let configured = 0;
  let failed = 0;
  for (const descriptor of Object.values(EVM_BASE_BSC_CHAINS)) {
    const rpcUrl = process.env[descriptor.rpcEnvKey]?.trim() ?? "";
    if (rpcUrl.length === 0) {
      console.log(
        `  ${descriptor.label} (${descriptor.eip155ChainId}): ${descriptor.rpcEnvKey} not configured`,
      );
      continue;
    }
    configured += 1;
    try {
      const context = createBaseBscReadOnlyContext(descriptor.chainId, { rpcUrl });
      const chainId = await context.readChainId();
      if (chainId === descriptor.eip155ChainId) {
        console.log(
          `  ${descriptor.label} (${descriptor.eip155ChainId}): ✓ chain id verified via ${descriptor.rpcEnvKey}`,
        );
      } else {
        failed += 1;
        console.log(
          `  ${descriptor.label} (${descriptor.eip155ChainId}): ✗ unreachable or chain-id mismatch via ${descriptor.rpcEnvKey} (URL redacted)`,
        );
      }
    } catch {
      failed += 1;
      console.log(
        `  ${descriptor.label} (${descriptor.eip155ChainId}): ✗ invalid ${descriptor.rpcEnvKey} value (URL redacted)`,
      );
    }
  }
  if (configured === 0) {
    console.log(
      "  No EVM RPC configured; set BASE_RPC_URL and/or BSC_RPC_URL in .env to enable reads.",
    );
  }
  return failed === 0;
}

async function showEvmWallet(checkRpc: boolean): Promise<void> {
  const effective = resolveEffectiveEvmWallet();
  if (effective?.error) {
    console.error(`Error: ${effective.error}`);
    process.exit(1);
  }
  if (!effective) {
    console.error(
      "Error: No EVM wallet found. Run 'prism wallet generate --chain evm' first, or set EVM_PRIVATE_KEY.",
    );
    process.exit(1);
  }
  console.log(effective.address);
  if (effective.source === "env") {
    console.error("(source: EVM_PRIVATE_KEY environment variable)");
  } else {
    console.error(`(source: keystore ${getEvmWalletKeystorePath()})`);
  }
  if (checkRpc && !(await checkEvmRpcEndpoints())) {
    process.exitCode = 1;
  }
}

interface WalletDustCommandOptions {
  readonly dust?: boolean;
  readonly json?: boolean;
  readonly dustMaxUsd?: string;
}

interface WalletDustAtaReclaim {
  readonly dryRun: true;
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly candidateCount: number;
  readonly estimatedRentReclaimSol: number;
  readonly reclaimableLamports: number;
}

interface WalletDustPayload {
  readonly schemaVersion: 1;
  readonly generatedAtMs: number;
  readonly walletAddress: string | null;
  readonly paperTrading: boolean;
  readonly dustMaxUsd: number;
  readonly rentPerAtaSol: number;
  readonly coreHoldings: WalletDustReport["coreHoldings"];
  readonly leftoverTokens: WalletDustReport["leftoverTokens"];
  readonly dustTokens: WalletDustReport["dustTokens"];
  readonly sweepCandidates: WalletDustReport["sweepCandidates"];
  readonly estimatedRentReclaimSol: number;
  readonly totals: WalletDustReport["totals"];
  readonly ataReclaim: WalletDustAtaReclaim | null;
  readonly warnings: ReadonlyArray<string>;
  readonly truncated: {
    readonly coreHoldings: boolean;
    readonly leftoverTokens: boolean;
    readonly dustTokens: boolean;
    readonly sweepCandidates: boolean;
  };
}

const DUST_OUTPUT_MAX_ITEMS = 200;

function parseDustMaxUsd(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

function dustUsd(value: number | null): string {
  return value === null ? "unpriced" : `$${value.toFixed(2)}`;
}

function shortMint(mint: string): string {
  return mint.length <= 10 ? mint : `${mint.slice(0, 4)}…${mint.slice(-4)}`;
}

function printCoreHoldings(payload: WalletDustPayload): void {
  if (payload.coreHoldings.length === 0) return;
  console.log("  Core holdings:");
  for (const holding of payload.coreHoldings.slice(0, 10)) {
    console.log(
      `    ${holding.symbol ?? shortMint(holding.mint)} ${holding.uiAmount.toFixed(4)} ` +
        `(${dustUsd(holding.usdValue)}) · ${holding.reason}`,
    );
  }
}

function printLeftoverTokens(payload: WalletDustPayload): void {
  if (payload.leftoverTokens.length === 0) return;
  console.log(`  Leftover SPL tokens (dust cutoff $${payload.dustMaxUsd.toFixed(2)}):`);
  for (const token of payload.leftoverTokens.slice(0, 20)) {
    const label = token.symbol ?? shortMint(token.mint);
    const dust = token.dust ? `dust (${token.dustReason})` : "meaningful";
    console.log(`    ${label} ${token.uiAmount.toFixed(4)} (${dustUsd(token.usdValue)}) · ${dust}`);
  }
  if (payload.leftoverTokens.length > 20) {
    console.log(
      `    … ${payload.leftoverTokens.length - 20} more (use --json for the full bounded list)`,
    );
  }
}

function printAtaReclaim(payload: WalletDustPayload): void {
  if (payload.ataReclaim === null) return;
  if (payload.ataReclaim.candidateCount > 0) {
    console.log(
      `  Empty ATAs: ${payload.ataReclaim.candidateCount} closeable · ` +
        `~${payload.estimatedRentReclaimSol.toFixed(8)} SOL reclaimable`,
    );
    return;
  }
  if (payload.ataReclaim.skipped) {
    console.log(`  Empty ATAs: preview skipped (${payload.ataReclaim.reason ?? "unknown"})`);
  }
}

function printDustHints(payload: WalletDustPayload): void {
  const hasLeftovers = payload.leftoverTokens.length > 0;
  const hasCloseableAtas = payload.ataReclaim !== null && payload.ataReclaim.candidateCount > 0;
  if (!hasLeftovers && !hasCloseableAtas) return;
  console.log("  Sweep hints (non-custodial; Prism submits no transaction):");
  if (hasLeftovers) console.log("    Swap leftovers to SOL via Jupiter (https://jup.ag)");
  if (hasCloseableAtas) {
    console.log("    prism reclaim-rent --dry-run   # preview empty-ATA rent reclaim");
    console.log("    prism reclaim-rent             # close empty ATAs (live)");
  }
}

function printWalletDust(payload: WalletDustPayload): void {
  if (payload.walletAddress === null) {
    console.log(
      "No wallet configured — nothing to inspect. Run 'prism wallet generate' or set WALLET_PRIVATE_KEY.",
    );
    return;
  }
  console.log(
    `Wallet dust inspection — ${payload.totals.coreCount} core · ` +
      `${payload.totals.leftoverCount} leftover (${payload.totals.dustCount} dust)`,
  );
  console.log(`  wallet: ${payload.walletAddress}`);
  printCoreHoldings(payload);
  printLeftoverTokens(payload);
  printAtaReclaim(payload);
  printDustHints(payload);
  if (
    payload.leftoverTokens.length === 0 &&
    (payload.ataReclaim === null || payload.ataReclaim.candidateCount === 0)
  ) {
    console.log("  No leftover SPL dust detected.");
  }
  for (const warning of payload.warnings) console.log(`  warning: ${warning}`);
}

type WalletHoldings = ReadonlyMap<
  string,
  { readonly amountAtomic: bigint; readonly decimals: number }
>;

interface OpenLegPosition {
  readonly tokenXMint?: string | null | undefined;
  readonly tokenXSymbol: string;
  readonly tokenYMint?: string | null | undefined;
  readonly tokenYSymbol: string;
}

interface ActiveLegs {
  readonly activeMints: Set<string>;
  readonly symbolsByMint: Map<string, string>;
}

function addActiveLeg(mint: string | null | undefined, symbol: string, legs: ActiveLegs): void {
  if (mint === null || mint === undefined) return;
  legs.activeMints.add(mint);
  if (symbol.length > 0) legs.symbolsByMint.set(mint, symbol);
}

function collectActiveLegs(positions: ReadonlyArray<OpenLegPosition>): ActiveLegs {
  const legs: ActiveLegs = {
    activeMints: new Set<string>(),
    symbolsByMint: new Map<string, string>(),
  };
  for (const position of positions) {
    addActiveLeg(position.tokenXMint, position.tokenXSymbol, legs);
    addActiveLeg(position.tokenYMint, position.tokenYSymbol, legs);
  }
  return legs;
}

function priceLookup(prices: Record<string, number> | null): (mint: string) => number | null {
  const priceMap = prices ?? {};
  return (mint: string): number | null => {
    const price = priceMap[mint];
    return price !== undefined && Number.isFinite(price) && price > 0 ? price : null;
  };
}

function usdValueFor(uiAmount: number, price: number | null): number | null {
  if (price === null) return null;
  const value = uiAmount * price;
  return Number.isFinite(value) ? value : null;
}

function priceMintsFor(holdings: WalletHoldings | null, lamports: bigint | null): string[] {
  const mints = new Set<string>();
  if (lamports !== null) mints.add(SOL_MINT);
  if (holdings !== null) for (const mint of holdings.keys()) mints.add(mint);
  return [...mints];
}

function nativeSolBalances(
  lamports: bigint | null,
  priceFor: (mint: string) => number | null,
): WalletDustBalance[] {
  if (lamports === null) return [];
  const uiAmount = Number(lamports) / 1e9;
  if (!Number.isFinite(uiAmount)) return [];
  return [
    {
      mint: SOL_MINT,
      symbol: "SOL",
      uiAmount,
      usdValue: usdValueFor(uiAmount, priceFor(SOL_MINT)),
      isMajor: true,
      inActivePosition: false,
    },
  ];
}

function holdingUiAmount(
  mint: string,
  holding: { readonly amountAtomic: bigint; readonly decimals: number },
  warnings: string[],
): number | null {
  if (!Number.isFinite(holding.decimals) || holding.decimals < 0 || holding.decimals > 30) {
    warnings.push(`Skipped a token account with malformed decimals (${shortMint(mint)}).`);
    return null;
  }
  const uiAmount = Number(holding.amountAtomic) / 10 ** holding.decimals;
  if (!Number.isFinite(uiAmount) || uiAmount < 0) {
    warnings.push(`Skipped a token account with a non-finite amount (${shortMint(mint)}).`);
    return null;
  }
  return uiAmount;
}

function holdingsBalances(
  holdings: WalletHoldings | null,
  priceFor: (mint: string) => number | null,
  stablecoinMints: ReadonlySet<string>,
  legs: ActiveLegs,
  warnings: string[],
): WalletDustBalance[] {
  if (holdings === null) return [];
  const balances: WalletDustBalance[] = [];
  for (const [mint, holding] of holdings) {
    const uiAmount = holdingUiAmount(mint, holding, warnings);
    if (uiAmount === null) continue;
    balances.push({
      mint,
      symbol: legs.symbolsByMint.get(mint) ?? (mint === SOL_MINT ? "SOL" : null),
      uiAmount,
      usdValue: usdValueFor(uiAmount, priceFor(mint)),
      isMajor: mint === SOL_MINT || stablecoinMints.has(mint),
      inActivePosition: legs.activeMints.has(mint),
    });
  }
  return balances;
}

interface AtaReclaimSummaryInput {
  readonly skipped: boolean;
  readonly reason: string | null;
  readonly candidateCount: number;
  readonly reclaimedLamports: number;
}

function ataReclaimSummary(result: AtaReclaimSummaryInput): WalletDustAtaReclaim {
  return result.skipped
    ? {
        dryRun: true,
        skipped: true,
        reason: result.reason,
        candidateCount: 0,
        estimatedRentReclaimSol: 0,
        reclaimableLamports: 0,
      }
    : {
        dryRun: true,
        skipped: false,
        reason: null,
        candidateCount: result.candidateCount,
        estimatedRentReclaimSol: 0,
        reclaimableLamports: result.reclaimedLamports,
      };
}

function ataReclaimBalances(
  accounts: ReadonlyArray<{ readonly mint: string }>,
  stablecoinMints: ReadonlySet<string>,
  legs: ActiveLegs,
): WalletDustBalance[] {
  return accounts.map((account) => ({
    mint: account.mint,
    symbol: null,
    uiAmount: 0,
    usdValue: 0,
    isMajor: account.mint === SOL_MINT || stablecoinMints.has(account.mint),
    inActivePosition: legs.activeMints.has(account.mint),
  }));
}

async function runWalletDust(options: WalletDustCommandOptions): Promise<void> {
  const [Effect, services, runtime, dust] = await Promise.all([
    import("effect/Effect"),
    import("../engine/services.js"),
    import("./runtime-adapter.js"),
    import("../engine/wallet-dust.js"),
  ]);
  const { classifyWalletDust } = dust;
  const program = runtime.buildCliPortfolioLayer();
  const dustMaxUsd = parseDustMaxUsd(options.dustMaxUsd);
  const snapshot = await Effect.runPromise(
    // oxlint-disable-next-line complexity -- one read-only snapshot: position/RPC reads, one batched price lookup, the ATA dry-run, and classification are a single coherent pass.
    Effect.gen(function* () {
      const config = yield* services.ConfigService;
      const adapter = yield* services.AdapterService;
      const walletAddress = adapter.hasWallet() ? adapter.getWalletAddress() : null;
      const warnings: string[] = [];
      if (walletAddress === null) {
        return {
          walletAddress: null,
          paperTrading: config.paperTrading,
          report: classifyWalletDust({
            balances: [],
            stablecoinMints: config.stablecoinMints,
            dustMaxUsd,
          }),
          ataReclaim: null,
          warnings,
        };
      }

      const db = yield* services.DbService;
      // Active AND pending-close rows protect their legs: a close whose chain
      // outcome is still unresolved must never read as sweepable leftover.
      const snapshotReader = db.readHarnessPositionSnapshot;
      const positions =
        snapshotReader === undefined
          ? yield* db.getAllPositions().pipe(Effect.catch(() => Effect.succeed(null)))
          : yield* snapshotReader().pipe(
              Effect.map((snapshot) => [
                ...snapshot.activePositions,
                ...snapshot.pendingClosePositions,
              ]),
              Effect.catch(() => Effect.succeed(null)),
            );
      if (positions === null) {
        warnings.push("Position read failed; active-position protection is incomplete.");
      }
      const legs = collectActiveLegs(positions ?? []);

      const holdings = yield* adapter
        .getWalletHoldings()
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (holdings === null) {
        warnings.push("SPL holdings read failed; leftover balances are unknown (not empty).");
      }
      const lamports = yield* adapter
        .getNativeSolBalance()
        .pipe(Effect.catch(() => Effect.succeed(null)));
      if (lamports === null) {
        warnings.push("Native SOL balance read failed; SOL is omitted from core holdings.");
      }
      const priceMints = priceMintsFor(holdings, lamports);
      const prices =
        priceMints.length === 0
          ? {}
          : yield* adapter
              .getTokenPrices(priceMints, { useFallback: false })
              .pipe(Effect.catch(() => Effect.succeed(null)));
      if (prices === null) {
        warnings.push(
          "Token pricing failed; USD values are unknown and unpriced leftovers classify as dust.",
        );
      }
      const priceFor = priceLookup(prices);
      const balances: WalletDustBalance[] = [
        ...nativeSolBalances(lamports, priceFor),
        ...holdingsBalances(holdings, priceFor, config.stablecoinMints, legs, warnings),
      ];

      let ataReclaim: WalletDustAtaReclaim | null = null;
      const reclaim = adapter.reclaimAtaRent;
      if (reclaim !== undefined) {
        const result = yield* reclaim({ dryRun: true }).pipe(
          Effect.catch(() => Effect.succeed(null)),
        );
        if (result === null) {
          warnings.push("ATA rent preview failed; closeable-ATA rent is unknown.");
        } else {
          if (result.skipped) {
            warnings.push(`ATA rent preview skipped: ${result.reason ?? "unknown"}.`);
          }
          ataReclaim = ataReclaimSummary(result);
          balances.push(
            ...ataReclaimBalances(result.reclaimedAccounts, config.stablecoinMints, legs),
          );
        }
      }

      const report = classifyWalletDust({
        balances,
        stablecoinMints: config.stablecoinMints,
        dustMaxUsd,
      });
      if (ataReclaim !== null) {
        ataReclaim = { ...ataReclaim, estimatedRentReclaimSol: report.estimatedRentReclaimSol };
      }
      return {
        walletAddress,
        paperTrading: config.paperTrading,
        report,
        ataReclaim,
        warnings,
      };
    }).pipe(Effect.provide(program)),
  );

  const payload: WalletDustPayload = {
    schemaVersion: 1,
    generatedAtMs: Date.now(),
    walletAddress: snapshot.walletAddress,
    paperTrading: snapshot.paperTrading,
    dustMaxUsd: snapshot.report.dustMaxUsd,
    rentPerAtaSol: snapshot.report.rentPerAtaSol,
    coreHoldings: snapshot.report.coreHoldings.slice(0, DUST_OUTPUT_MAX_ITEMS),
    leftoverTokens: snapshot.report.leftoverTokens.slice(0, DUST_OUTPUT_MAX_ITEMS),
    dustTokens: snapshot.report.dustTokens.slice(0, DUST_OUTPUT_MAX_ITEMS),
    sweepCandidates: snapshot.report.sweepCandidates.slice(0, DUST_OUTPUT_MAX_ITEMS),
    estimatedRentReclaimSol: snapshot.report.estimatedRentReclaimSol,
    totals: snapshot.report.totals,
    ataReclaim: snapshot.ataReclaim,
    warnings: snapshot.warnings,
    truncated: {
      coreHoldings: snapshot.report.coreHoldings.length > DUST_OUTPUT_MAX_ITEMS,
      leftoverTokens: snapshot.report.leftoverTokens.length > DUST_OUTPUT_MAX_ITEMS,
      dustTokens: snapshot.report.dustTokens.length > DUST_OUTPUT_MAX_ITEMS,
      sweepCandidates: snapshot.report.sweepCandidates.length > DUST_OUTPUT_MAX_ITEMS,
    },
  };

  if (options.json === true || isJsonCliInvocation()) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  printWalletDust(payload);
}

export const walletCommand = new Command("wallet")
  .description("Manage Solana wallet")
  .option("--dust", "Read-only SPL dust/rent inspection (no transactions; use --json for bots)")
  .option("--json", "JSON output for --dust")
  .option("--dust-max-usd <usd>", "USD cutoff below which a leftover token is dust (default 5)")
  .action(async function (this: Command, options: WalletDustCommandOptions) {
    if (options.dust !== true) {
      this.help({ error: true });
      return;
    }
    try {
      await runWalletDust(options);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`✗ Failed to inspect wallet dust: ${message}`);
      process.exitCode = 1;
    }
  })
  .addCommand(
    new Command("generate")
      .description("Generate a new Solana keypair (EVM wallet with --chain evm)")
      .option("--force", "Overwrite existing wallet")
      .option("--chain <chain>", "Wallet chain: solana (default) or evm", "solana")
      .action((options: GenerateWalletOptions) => {
        if (resolveWalletChain(options.chain) === "evm") {
          generateEvmWallet(options.force === true);
          return;
        }
        ensureWalletDir();
        guardWalletAbsent(options.force === true);
        const pubkey = writeWalletFile(Keypair.generate());
        console.log("✓ New wallet created");
        console.log(`  Pubkey: ${pubkey}`);
        console.log(`  Saved to: ${WALLET_FILE}`);
      }),
  )
  .addCommand(
    new Command("show")
      .description(
        "Show the effective wallet pubkey (WALLET_PRIVATE_KEY env, then the local keystore). Both are usable by the engine for signing.",
      )
      .option("--chain <chain>", "Wallet chain: solana (default) or evm", "solana")
      .option(
        "--check-rpc",
        "Verify configured BASE_RPC_URL / BSC_RPC_URL chain ids (evm only; URLs redacted)",
      )
      .action(async (options: ShowWalletOptions) => {
        if (resolveWalletChain(options.chain) === "evm") {
          await showEvmWallet(options.checkRpc === true);
          return;
        }
        if (options.checkRpc === true) {
          console.error("Error: --check-rpc is only valid with --chain evm.");
          process.exit(1);
        }
        const effective = resolveEffectivePubkey();
        if (effective?.error) {
          console.error(`Error: ${effective.error}`);
          process.exit(1);
        }
        if (!effective) {
          console.error(
            "Error: No wallet found. Run 'prism wallet generate' first, or set WALLET_PRIVATE_KEY.",
          );
          process.exit(1);
        }
        console.log(effective.pubkey);
        if (effective.source === "env") {
          console.error("(source: WALLET_PRIVATE_KEY environment variable)");
        } else {
          console.error(`(source: keystore ${WALLET_FILE})`);
        }
      }),
  )
  .addCommand(
    new Command("import")
      .description("Import an existing keypair")
      .argument(
        "[keypair-file]",
        "Path to a keypair JSON file. Inline keypair JSON is rejected; use --file or --stdin for secrets.",
      )
      .option("--force", "Overwrite existing wallet")
      .option("--file <path>", "Read keypair JSON from file (recommended; secure)")
      .option("--stdin", "Read keypair from stdin (recommended; secure, piped input)")
      .addHelpText(
        "after",
        `
Examples:
  $ prism wallet import --file /path/to/keypair.json   # read from file (recommended)
  $ prism wallet import /path/to/keypair.json          # positional file path
  $ cat keypair.json | prism wallet import --stdin      # read from stdin (recommended)

Inline keypair JSON as an argument is rejected: secrets on argv are visible
to ps and shell history. Use --file or --stdin instead.
`,
      )
      .action(async (keypairStr, options) => {
        ensureWalletDir();
        guardWalletAbsent(options.force);
        // A bare file path passed positionally, e.g. `prism wallet import ./kp.json`
        // (resolved against the caller's directory), is the only accepted
        // positional form; inline JSON is rejected in readImportSecretKey.
        const secretKey = await readImportSecretKey(keypairStr, options.file, options.stdin);
        const pubkey = writeWalletFile(buildImportKeypair(secretKey));
        console.log("✓ Wallet imported");
        console.log(`  Pubkey: ${pubkey}`);
      }),
  );

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) {
    let echoDisabled = false;
    const restoreEcho = (): void => {
      if (!echoDisabled) return;
      echoDisabled = false;
      try {
        Bun.spawnSync(["stty", "echo"], { stdin: "inherit", stdout: "inherit" });
      } catch {
        /* restore best-effort */
      }
    };
    const onSigint = (): void => {
      restoreEcho();
      process.exit(130);
    };
    const onSigterm = (): void => {
      restoreEcho();
      process.exit(143);
    };
    try {
      Bun.spawnSync(["stty", "-echo"], { stdin: "inherit", stdout: "inherit" });
      echoDisabled = true;
    } catch {
      /* non-POSIX shell */
    }
    process.once("SIGINT", onSigint);
    process.once("SIGTERM", onSigterm);
    try {
      return await new Promise<string>((resolve) => {
        const rl = readline.createInterface({
          input: process.stdin,
          output: process.stdout,
          terminal: false,
        });
        rl.on("close", () => restoreEcho());
        rl.question("Paste keypair JSON and press Enter (input hidden): ", (answer) => {
          rl.close();
          process.stdout.write("\n");
          resolve(answer.trim());
        });
      });
    } finally {
      restoreEcho();
      process.off("SIGINT", onSigint);
      process.off("SIGTERM", onSigterm);
    }
  }
  return await new Promise<string>((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf-8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => {
      resolve(data.trim());
    });
    process.stdin.on("error", (err) => {
      reject(err);
    });
    process.stdin.resume();
  });
}
