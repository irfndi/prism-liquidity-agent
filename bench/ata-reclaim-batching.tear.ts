/**
 * ATA rent reclaim: eligibility selection and close-instruction batching.
 *
 * The reclaim path closes token accounts to recover rent, so both halves are
 * destructive when wrong: an account that should have been excluded (a held
 * position's mint, a stablecoin, a funded ATA) gets closed, or a batch drops /
 * duplicates an account while the caller reports "all reclaimed". The batching
 * loop also sizes transactions by serialized bytes, which is where an
 * off-by-one survives review and fails on chain as a size-limit rejection.
 *
 * The model grows a wallet's account list, then plans: selection must be a
 * partition of the input, and the batches must cover the eligible set exactly
 * once, in order, within the wire limit.
 */
import { assert, choice, host, test, type Choice } from "@anomaly/tear/mbt";
import { PublicKey } from "@solana/web3.js";
import {
  ATA_RECLAIM_MAX_TX_BYTES,
  ATA_RECLAIM_MAX_BATCH,
  type AtaReclaimExclusions,
  type WalletTokenAccountForReclaim,
  buildCloseAccountBatches,
  selectReclaimableAtas,
  totalLamports,
} from "../engine/ata-rent-reclaim.js";

const WALLET = new PublicKey(new Uint8Array(32).fill(9)).toBase58();
const OTHER_WALLET = new PublicKey(new Uint8Array(32).fill(8)).toBase58();
const SOL_MINT = "So11111111111111111111111111111111111111112";
const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const POSITION_MINT = keyBase58(21);
const SETTLEMENT_MINT = keyBase58(22);
const ENTRY_MINT = keyBase58(23);
const LAMPORTS = 2_039_280;

function keyBase58(seed: number): string {
  return new PublicKey(new Uint8Array(32).fill(seed)).toBase58();
}

type Kind =
  | "empty"
  | "funded"
  | "frozen"
  | "uninitialized"
  | "wsol-empty"
  | "wsol-funded"
  | "stable-empty"
  | "position-empty"
  | "settlement-empty"
  | "entry-empty"
  | "foreign-owner"
  | "token2022-empty";

type Act = { op: "add"; kind: Kind } | { op: "plan"; batchSize: number } | { op: "clear" };

interface AccountSummary {
  readonly address: string;
  readonly kind: Kind;
  readonly amountAtomic: string;
}

interface PlanSummary {
  readonly requestedBatch: number;
  readonly inputCount: number;
  readonly eligible: ReadonlyArray<AccountSummary>;
  readonly skipped: ReadonlyArray<{ address: string; reason: string }>;
  readonly batchSizes: ReadonlyArray<number>;
  readonly batchWireSizes: ReadonlyArray<number>;
  readonly batchedAddresses: ReadonlyArray<string>;
  readonly eligibleLamports: number;
  readonly batchLamports: number;
}

interface App {
  accounts: { kind: Kind; account: WalletTokenAccountForReclaim }[];
  plan: PlanSummary | null;
}

interface Snap {
  readonly accountCount: number;
  readonly kinds: ReadonlyArray<Kind>;
  readonly plan: PlanSummary | null;
}

const EXCLUSIONS: AtaReclaimExclusions = {
  walletAddress: WALLET,
  stablecoinMints: new Set([USDC_MINT]),
  openPositionMints: new Set([POSITION_MINT]),
  settlementMints: new Set([SETTLEMENT_MINT]),
  activeEntryMints: new Set([ENTRY_MINT]),
  includeWsol: false,
};

/** Per-kind deviations from the default zero-balance, wallet-owned ATA. */
const KIND_OVERRIDES = {
  empty: {},
  funded: { amountAtomic: 12_345n },
  frozen: { state: "frozen" },
  uninitialized: { state: "uninitialized" },
  "wsol-empty": { mint: SOL_MINT },
  "wsol-funded": { mint: SOL_MINT, amountAtomic: 50_000n },
  "stable-empty": { mint: USDC_MINT },
  "position-empty": { mint: POSITION_MINT },
  "settlement-empty": { mint: SETTLEMENT_MINT },
  "entry-empty": { mint: ENTRY_MINT },
  "foreign-owner": { owner: OTHER_WALLET },
  "token2022-empty": { programId: "token-2022" },
} as const satisfies Record<Kind, Partial<WalletTokenAccountForReclaim>>;

const DEFAULT_MINTS = [keyBase58(1), keyBase58(2), keyBase58(3)] as const;

function makeAccount(kind: Kind, index: number): WalletTokenAccountForReclaim {
  const override = KIND_OVERRIDES[kind];
  return {
    address: keyBase58(100 + index),
    mint: DEFAULT_MINTS[index % DEFAULT_MINTS.length]!,
    owner: WALLET,
    programId: "token",
    amountAtomic: 0n,
    state: "initialized",
    lamports: LAMPORTS,
    ...override,
  };
}

function planFor(app: App, batchSize: number): PlanSummary {
  const accounts = app.accounts.map((entry) => entry.account);
  const { eligible, skipped } = selectReclaimableAtas(accounts, EXCLUSIONS);
  const wallet = new PublicKey(WALLET);
  const batches = buildCloseAccountBatches({ wallet, accounts: eligible, batchSize });
  return {
    requestedBatch: batchSize,
    inputCount: accounts.length,
    eligible: eligible.map((account) => {
      const kind = app.accounts.find((entry) => entry.account.address === account.address)!.kind;
      return { address: account.address, kind, amountAtomic: account.amountAtomic.toString() };
    }),
    skipped,
    batchSizes: batches.map((batch) => batch.accounts.length),
    batchWireSizes: batches.map((batch) => batch.serializedBytes),
    batchedAddresses: batches.flatMap((batch) => batch.accounts.map((account) => account.address)),
    eligibleLamports: totalLamports(eligible),
    batchLamports: batches.reduce((sum, batch) => sum + totalLamports(batch.accounts), 0),
  };
}

const reclaimHost = host<App, Act, { op: string }, Snap>({
  open: () => ({ accounts: [], plan: null }),
  act: (app, action) => {
    if (action.op === "clear") {
      app.accounts = [];
      app.plan = null;
      return { op: "clear" };
    }
    if (action.op === "add") {
      const index = app.accounts.length;
      app.accounts.push({ kind: action.kind, account: makeAccount(action.kind, index) });
      return { op: "add" };
    }
    app.plan = planFor(app, action.batchSize);
    return { op: "plan" };
  },
  observe: (app) => ({
    accountCount: app.accounts.length,
    kinds: app.accounts.map((entry) => entry.kind),
    plan: app.plan,
  }),
});

const MUST_SKIP: ReadonlyArray<{ kind: Kind; reason: string }> = [
  { kind: "frozen", reason: "account-frozen" },
  { kind: "uninitialized", reason: "account-not-initialized" },
  { kind: "wsol-empty", reason: "wsol-excluded" },
  { kind: "wsol-funded", reason: "wsol-excluded" },
  { kind: "stable-empty", reason: "stablecoin-excluded" },
  { kind: "position-empty", reason: "open-position-mint" },
  { kind: "settlement-empty", reason: "settlement-mint" },
  { kind: "entry-empty", reason: "active-entry-mint" },
  { kind: "funded", reason: "non-zero-balance" },
  { kind: "foreign-owner", reason: "wallet-owner-mismatch" },
];

function assertPartition(plan: PlanSummary): void {
  const claimed = [...plan.eligible.map((a) => a.address), ...plan.skipped.map((a) => a.address)];
  assert(
    claimed.length === plan.inputCount,
    "selection-partitions-the-wallet",
    `${plan.inputCount} accounts in, ${plan.eligible.length} eligible + ${plan.skipped.length} skipped`,
  );
  assert(
    new Set(claimed).size === claimed.length,
    "selection-never-duplicates-an-account",
    `${claimed.length} claims for ${new Set(claimed).size} distinct accounts`,
  );
}

function assertExclusionsHold(plan: PlanSummary, snap: Snap): void {
  // Addresses are assigned in insertion order (see makeAccount), so the
  // snapshot's kind list reconstructs the address -> kind map exactly.
  const kindByAddress = new Map<string, Kind>();
  snap.kinds.forEach((kind, index) => kindByAddress.set(keyBase58(100 + index), kind));
  for (const account of plan.eligible) {
    const forbidden = MUST_SKIP.find((entry) => entry.kind === account.kind);
    assert(
      forbidden === undefined,
      "never-closes-an-excluded-account",
      `eligible includes a ${account.kind} account (${account.address}) that must be skipped as ${String(forbidden?.reason)}`,
    );
    assert(
      account.amountAtomic === "0",
      "closes-only-empty-accounts",
      `eligible includes ${account.kind} account ${account.address} holding ${account.amountAtomic}`,
    );
  }
  for (const skipped of plan.skipped) {
    const kind = kindByAddress.get(skipped.address);
    const expected = MUST_SKIP.find((entry) => entry.kind === kind);
    if (expected === undefined) continue;
    assert(
      skipped.reason === expected.reason,
      "skip-reason-matches-the-exclusion",
      `${skipped.address} (${String(kind)}) skipped as ${skipped.reason}, expected ${expected.reason}`,
    );
  }
}

function assertBatchesCoverExactlyOnce(plan: PlanSummary): void {
  const eligible = plan.eligible.map((account) => account.address);
  assert(
    plan.batchedAddresses.length === eligible.length,
    "batches-cover-every-eligible-account",
    `${plan.batchedAddresses.length} batched for ${eligible.length} eligible`,
  );
  for (let i = 0; i < eligible.length; i++) {
    assert(
      plan.batchedAddresses[i] === eligible[i],
      "batches-preserve-selection-order",
      `position ${i}: batched ${String(plan.batchedAddresses[i])} vs eligible ${String(eligible[i])}`,
    );
  }
  assert(
    plan.batchLamports === plan.eligibleLamports,
    "batches-carry-every-lamport",
    `batched ${plan.batchLamports} lamports vs eligible ${plan.eligibleLamports}`,
  );
}

function assertBatchesWithinLimits(plan: PlanSummary, requestedBatch: number): void {
  plan.batchSizes.forEach((size, index) => {
    assert(size > 0, "no-empty-batch", `batch ${index} is empty`);
    assert(
      size <= Math.min(requestedBatch, ATA_RECLAIM_MAX_BATCH),
      "batch-respects-requested-size",
      `batch ${index} carries ${size} instructions, cap ${Math.min(requestedBatch, ATA_RECLAIM_MAX_BATCH)}`,
    );
    assert(
      plan.batchWireSizes[index]! <= ATA_RECLAIM_MAX_TX_BYTES,
      "batch-fits-the-transaction-wire-limit",
      `batch ${index} serializes to ${plan.batchWireSizes[index]} bytes > ${ATA_RECLAIM_MAX_TX_BYTES}`,
    );
  });
}

export default test<Act, undefined, { reclaim: typeof reclaimHost }>({
  id: "ata-reclaim-selection-and-batch-coverage",
  description:
    "reclaim selection excludes every guarded account and the close batches cover the eligible set exactly once within the wire limit",
  maxSteps: 16,
  hosts: { reclaim: reclaimHost },
  choices(): Choice<Act>[] {
    const kinds: Kind[] = [
      "empty",
      "funded",
      "frozen",
      "uninitialized",
      "wsol-empty",
      "wsol-funded",
      "stable-empty",
      "position-empty",
      "settlement-empty",
      "entry-empty",
      "foreign-owner",
      "token2022-empty",
    ];
    const actions: Choice<Act>[] = kinds.map((kind) => choice<Act>({ op: "add", kind }, 1));
    actions.push(choice<Act>({ op: "plan", batchSize: 12 }, 3));
    actions.push(choice<Act>({ op: "plan", batchSize: 8 }, 1));
    actions.push(choice<Act>({ op: "clear" }, 1));
    return actions;
  },
  act(w, action) {
    w.hosts.reclaim.send(action);
  },
  check(w) {
    const snap = w.snapshots.reclaim;
    const plan = snap.plan;
    if (plan === null) return;
    assertPartition(plan);
    assertExclusionsHold(plan, snap);
    assertBatchesCoverExactlyOnce(plan);
    assertBatchesWithinLimits(plan, plan.requestedBatch);
  },
});
