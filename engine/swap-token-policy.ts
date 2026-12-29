import { PublicKey, SystemProgram } from "@solana/web3.js";
import {
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
} from "@solana/spl-token";
import { SOL_MINT } from "./constants.js";

/**
 * Fail-closed policy for the SPL Token / Token-2022, System and associated
 * token instructions a remote swap transaction may carry.
 *
 * Split out of `swap-tx-verify.ts` so the verifier (capped at 2,000 lines)
 * keeps its remote-transaction orchestration separate from this instruction
 * policy. No RPC, no signing, no side effects.
 */

export const SYSTEM_TRANSFER_INSTRUCTION = 2;
export const SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION = 11;

export const TOKEN_INITIALIZE_ACCOUNT = 1;
export const TOKEN_TRANSFER_INSTRUCTION = 3;
export const TOKEN_APPROVE_INSTRUCTION = 4;
export const TOKEN_SET_AUTHORITY_INSTRUCTION = 6;
export const TOKEN_BURN_INSTRUCTION = 8;
export const TOKEN_CLOSE_ACCOUNT_INSTRUCTION = 9;
export const TOKEN_TRANSFER_CHECKED_INSTRUCTION = 12;
export const TOKEN_APPROVE_CHECKED_INSTRUCTION = 13;
export const TOKEN_BURN_CHECKED_INSTRUCTION = 15;
export const TOKEN_INITIALIZE_ACCOUNT_2 = 16;
export const TOKEN_SYNC_NATIVE = 17;
export const TOKEN_INITIALIZE_ACCOUNT_3 = 18;
export const TOKEN_GET_ACCOUNT_DATA_SIZE = 21;
export const TOKEN_INITIALIZE_IMMUTABLE_OWNER = 22;
const TOKEN_TRANSFER_FEE_EXTENSION = 26;
export const TOKEN_WITHDRAW_EXCESS_LAMPORTS = 38;

const ATA_CREATE = 0;
export const ATA_CREATE_IDEMPOTENT = 1;
export const ATA_RECOVER_NESTED = 2;

export function readU32LE(data: Uint8Array, offset = 0): number | null {
  if (data.length < offset + 4) return null;
  return (
    ((data[offset] ?? 0) |
      ((data[offset + 1] ?? 0) << 8) |
      ((data[offset + 2] ?? 0) << 16) |
      ((data[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

export interface TokenTransferPolicy {
  readonly wallet: PublicKey;
  readonly walletAtas: ReadonlySet<string>;
  /** Wallet ATA (base58) → mint (base58), for every quoted mint including
   *  route intermediate mints. */
  readonly walletAtaMints: ReadonlyMap<string, string>;
  readonly recipient: PublicKey | null;
  readonly recipientAtas: ReadonlySet<string>;
  readonly allowedDestinations: ReadonlySet<string>;
  readonly expectedOutputDestinations: ReadonlySet<string>;
  readonly extraDestinations: ReadonlySet<string>;
  readonly outputMint: PublicKey | null;
  /** The mints a swap transaction may set up ATAs for: quoted input/output +
   *  SOL + the quote's declared route intermediate mints. */
  readonly allowedMints: ReadonlySet<string>;
  /** Route intermediate mints that are NOT the input/output/SOL mints. They
   *  may only back wallet-owned ATA setup — never a recipient/third-party
   *  ATA. */
  readonly intermediateOnlyMints: ReadonlySet<string>;
}

export function safeAta(mint: PublicKey, owner: PublicKey, programId: PublicKey): PublicKey | null {
  try {
    return getAssociatedTokenAddressSync(mint, owner, false, programId);
  } catch {
    return null;
  }
}

/**
 * Cumulative route-intermediate spend authorization (`engine/swap-tx-verify.ts`
 * inner-transfer accounting): a positive quoted budget authorizes a spend only
 * while the cumulative amount stays within it. A missing quote budget is
 * projected to 0 by the caller, so an unquoted or zero budget always rejects
 * (fail-closed). Mirrors the Lean `intermediate_spend_allowed` kernel.
 */
export function intermediateSpendAllowed(budget: bigint, spent: bigint, amount: bigint): boolean {
  return budget > 0n && spent + amount <= budget;
}

// oxlint-disable-next-line complexity -- wallet ATA + expected output + fee-account policy set construction.
export function buildTokenTransferPolicy(args: {
  readonly wallet: PublicKey;
  readonly extraTransferDestinations: ReadonlySet<string>;
  readonly inputMint: PublicKey | null;
  readonly outputMint: PublicKey | null;
  readonly recipient: PublicKey | null;
  readonly routeIntermediateMints: ReadonlyArray<PublicKey>;
}): TokenTransferPolicy {
  const { wallet, extraTransferDestinations, inputMint, outputMint, recipient } = args;
  const solMint = new PublicKey(SOL_MINT);
  const tokenPrograms = [TOKEN_PROGRAM_ID, TOKEN_2022_PROGRAM_ID];
  const quotedMints = [inputMint, outputMint, solMint].filter(
    (mint): mint is PublicKey => mint !== null,
  );
  const quotedKeys = new Set(quotedMints.map((mint) => mint.toBase58()));
  const allMints: PublicKey[] = [...quotedMints];
  for (const mint of args.routeIntermediateMints) {
    if (!quotedKeys.has(mint.toBase58())) allMints.push(mint);
  }
  const intermediateOnlyMints = new Set(
    args.routeIntermediateMints
      .map((mint) => mint.toBase58())
      .filter((mint) => !quotedKeys.has(mint)),
  );
  const allowedMints = new Set(allMints.map((mint) => mint.toBase58()));
  const walletAtas = new Set<string>();
  const walletAtaMints = new Map<string, string>();
  for (const mint of allMints) {
    for (const programId of tokenPrograms) {
      const ata = safeAta(mint, wallet, programId);
      if (ata !== null) {
        walletAtas.add(ata.toBase58());
        walletAtaMints.set(ata.toBase58(), mint.toBase58());
      }
    }
  }
  // Recipient setup stays limited to the quoted swap mints: a route-only
  // intermediate ATA may never be owned by a third party.
  const recipientAtas = new Set<string>();
  const expectedOutputDestinations = new Set<string>();
  if (outputMint !== null) {
    if (outputMint.equals(solMint)) expectedOutputDestinations.add(wallet.toBase58());
    for (const programId of tokenPrograms) {
      const ata = safeAta(outputMint, wallet, programId);
      if (ata !== null) expectedOutputDestinations.add(ata.toBase58());
    }
  }
  const allowedDestinations = new Set<string>([
    wallet.toBase58(),
    ...walletAtas,
    ...extraTransferDestinations,
  ]);
  if (recipient !== null) {
    allowedDestinations.add(recipient.toBase58());
    if (outputMint !== null && outputMint.equals(solMint)) {
      expectedOutputDestinations.add(recipient.toBase58());
    }
    for (const mint of quotedMints) {
      for (const programId of tokenPrograms) {
        const ata = safeAta(mint, recipient, programId);
        if (ata === null) continue;
        recipientAtas.add(ata.toBase58());
        allowedDestinations.add(ata.toBase58());
        if (outputMint !== null && mint.equals(outputMint)) {
          expectedOutputDestinations.add(ata.toBase58());
        }
      }
    }
  }
  return {
    wallet,
    walletAtas,
    walletAtaMints,
    recipient,
    recipientAtas,
    allowedDestinations,
    expectedOutputDestinations,
    extraDestinations: extraTransferDestinations,
    outputMint,
    allowedMints,
    intermediateOnlyMints,
  };
}

function isAllowedAtaOwner(owner: PublicKey, policy: TokenTransferPolicy): boolean {
  return (
    owner.equals(policy.wallet) ||
    (policy.recipient !== null && owner.equals(policy.recipient)) ||
    policy.extraDestinations.has(owner.toBase58())
  );
}

/**
 * An ATA of a route-only intermediate mint is only ever the wallet's own: the
 * wallet may reclaim its rent, but a third-party recipient/fee account can
 * never be granted one.
 */
function isAllowedAtaOwnerForMint(
  mint: string,
  owner: PublicKey,
  policy: TokenTransferPolicy,
): boolean {
  if (policy.intermediateOnlyMints.has(mint)) return owner.equals(policy.wallet);
  return isAllowedAtaOwner(owner, policy);
}

// oxlint-disable-next-line complexity -- wallet-originated SPL transfer destination + output recipient checks.
function inspectTokenTransfer(args: {
  readonly index: number;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly checked: boolean;
  readonly data: Uint8Array;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, accounts, checked, data, policy, reasons } = args;
  if (data.length < (checked ? 10 : 9)) {
    reasons.push(`instruction ${index}: malformed SPL transfer data`);
  }
  const source = accounts[0] ?? null;
  const mint = checked ? (accounts[1] ?? null) : null;
  const destination = accounts[checked ? 2 : 1] ?? null;
  const authority = accounts[checked ? 3 : 2] ?? null;
  if (source === null || destination === null || authority === null || (checked && mint === null)) {
    reasons.push(`instruction ${index}: SPL transfer accounts could not be resolved`);
    return;
  }
  const walletOriginated =
    (authority !== null && authority.equals(policy.wallet)) ||
    (source !== null && policy.walletAtas.has(source.toBase58()));
  if (!walletOriginated) return;
  const destinationKey = destination.toBase58();
  const sourceMint = policy.walletAtaMints.get(source.toBase58()) ?? null;
  const checkedMint = checked && mint !== null ? mint.toBase58() : null;
  if (checkedMint !== null && sourceMint !== null && checkedMint !== sourceMint) {
    reasons.push(
      `instruction ${index}: SPL transferChecked mint ${checkedMint} does not match source ATA mint ${sourceMint}`,
    );
    return;
  }
  const intermediateMint =
    sourceMint !== null && policy.intermediateOnlyMints.has(sourceMint) ? sourceMint : null;
  if (intermediateMint !== null) {
    const destinationMint = policy.walletAtaMints.get(destinationKey) ?? null;
    if (!policy.walletAtas.has(destinationKey) || destinationMint !== intermediateMint) {
      reasons.push(
        `instruction ${index}: route intermediate mint ${intermediateMint} may only move between the wallet's own token accounts`,
      );
    }
    return;
  }
  if (!policy.allowedDestinations.has(destinationKey)) {
    reasons.push(
      `instruction ${index}: unauthorized SPL transfer from wallet to ${destinationKey}`,
    );
  }
  if (
    checked &&
    mint !== null &&
    policy.outputMint !== null &&
    mint.equals(policy.outputMint) &&
    !policy.expectedOutputDestinations.has(destinationKey) &&
    !policy.extraDestinations.has(destinationKey)
  ) {
    reasons.push(
      `instruction ${index}: output ${policy.outputMint.toBase58()} sent to ${destinationKey}, expected wallet/recipient ATA`,
    );
  }
}

// oxlint-disable-next-line complexity -- tag-complete fail-closed SPL/Token-2022 instruction guard.
export function inspectTokenInstruction(args: {
  readonly index: number;
  readonly programId: PublicKey;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, programId, data, accounts, policy, reasons } = args;
  const tag = data[0];
  if (tag === undefined) {
    reasons.push(`instruction ${index}: empty SPL token instruction data`);
    return;
  }
  if (tag === TOKEN_APPROVE_INSTRUCTION || tag === TOKEN_APPROVE_CHECKED_INSTRUCTION) {
    reasons.push(
      `instruction ${index}: SPL Approve/ApproveChecked delegate mutation is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_SET_AUTHORITY_INSTRUCTION) {
    reasons.push(`instruction ${index}: SPL SetAuthority mutation is not allowed`);
    return;
  }
  if (tag === TOKEN_TRANSFER_INSTRUCTION) {
    inspectTokenTransfer({ index, accounts, checked: false, data, policy, reasons });
    return;
  }
  if (tag === TOKEN_TRANSFER_CHECKED_INSTRUCTION) {
    inspectTokenTransfer({ index, accounts, checked: true, data, policy, reasons });
    return;
  }
  if (tag === TOKEN_CLOSE_ACCOUNT_INSTRUCTION) {
    const account = accounts[0] ?? null;
    const destination = accounts[1] ?? null;
    const authority = accounts[2] ?? null;
    if (account === null || destination === null || authority === null) {
      reasons.push(
        `instruction ${index}: SPL CloseAccount destination/authority could not be resolved`,
      );
      return;
    }
    if (!destination.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: SPL CloseAccount destination ${destination.toBase58()} must be the wallet ${policy.wallet.toBase58()}`,
      );
      return;
    }
    if (!authority.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: SPL CloseAccount authority ${authority.toBase58()} is not the wallet`,
      );
    }
    return;
  }
  if (tag === TOKEN_BURN_INSTRUCTION || tag === TOKEN_BURN_CHECKED_INSTRUCTION) {
    reasons.push(`instruction ${index}: SPL Burn/BurnChecked is not allowed`);
    return;
  }
  if (tag === TOKEN_GET_ACCOUNT_DATA_SIZE) {
    // Read-only Token/Token-2022 ATA setup probe (no state mutation).
    return;
  }
  if (tag === TOKEN_INITIALIZE_IMMUTABLE_OWNER) {
    const account = accounts[0] ?? null;
    const key = account === null ? null : account.toBase58();
    if (key === null || (!policy.walletAtas.has(key) && !policy.recipientAtas.has(key))) {
      reasons.push(
        `instruction ${index}: Token-2022 InitializeImmutableOwner account ${key ?? "unresolved"} is not a wallet/recipient ATA`,
      );
    }
    return;
  }
  if (tag === TOKEN_TRANSFER_FEE_EXTENSION) {
    reasons.push(
      `instruction ${index}: Token-2022 TransferFeeExtension instruction is not allowed`,
    );
    return;
  }
  if (tag === TOKEN_WITHDRAW_EXCESS_LAMPORTS) {
    const destination = accounts[1] ?? null;
    if (destination === null) {
      reasons.push(
        `instruction ${index}: Token-2022 WithdrawExcessLamports destination could not be resolved`,
      );
      return;
    }
    if (!destination.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: Token-2022 WithdrawExcessLamports destination ${destination.toBase58()} must be the wallet ${policy.wallet.toBase58()}`,
      );
    }
    return;
  }
  if (tag === TOKEN_SYNC_NATIVE) {
    const account = accounts[0] ?? null;
    const expected =
      account === null ? null : safeAta(new PublicKey(SOL_MINT), policy.wallet, programId);
    const recipientExpected =
      policy.recipient === null || account === null
        ? null
        : safeAta(new PublicKey(SOL_MINT), policy.recipient, programId);
    if (
      account === null ||
      ((expected === null || !account.equals(expected)) &&
        (recipientExpected === null || !account.equals(recipientExpected)))
    ) {
      reasons.push(
        `instruction ${index}: SPL SyncNative account ${account?.toBase58() ?? "unresolved"} is not the wallet wSOL ATA`,
      );
    }
    return;
  }
  if (
    tag === TOKEN_INITIALIZE_ACCOUNT ||
    tag === TOKEN_INITIALIZE_ACCOUNT_2 ||
    tag === TOKEN_INITIALIZE_ACCOUNT_3
  ) {
    // Initialization is a setup instruction a swap only ever needs for the
    // wallet's (or quoted-mint recipient's) own ATA. Anything else —
    // initializing an account for a third-party owner, or an account that is
    // not the ATA of its stated mint/owner — is outside the expected setup set.
    // Account layouts: InitializeAccount(1) carries owner as account[2];
    // InitializeAccount2(16) and InitializeAccount3(18) encode the owner in
    // the 32 bytes after the instruction tag and use accounts [account, mint].
    const account = accounts[0] ?? null;
    const mint = accounts[1] ?? null;
    const owner =
      tag === TOKEN_INITIALIZE_ACCOUNT
        ? (accounts[2] ?? null)
        : data.length >= 33
          ? (() => {
              try {
                return new PublicKey(data.subarray(1, 33));
              } catch {
                return null;
              }
            })()
          : null;
    const expected = mint !== null && owner !== null ? safeAta(mint, owner, programId) : null;
    if (
      account === null ||
      mint === null ||
      owner === null ||
      expected === null ||
      !account.equals(expected) ||
      !isAllowedAtaOwnerForMint(mint.toBase58(), owner, policy)
    ) {
      reasons.push(
        `instruction ${index}: SPL InitializeAccount account ${account?.toBase58() ?? "unresolved"} is not the ATA of its mint/owner, or owner is not wallet/recipient`,
      );
    }
    return;
  }
  reasons.push(
    `instruction ${index}: unrecognized SPL/Token-2022 instruction tag ${tag} is not allowed`,
  );
}

// oxlint-disable-next-line complexity -- ATA create/idempotent/recover policy: payer, owner derivation, nested-recovery destination.
export function inspectAssociatedTokenInstruction(args: {
  readonly index: number;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, data, accounts, policy, reasons } = args;
  const tag = data.length === 0 ? ATA_CREATE : data[0];
  if (tag === ATA_CREATE || tag === ATA_CREATE_IDEMPOTENT) {
    if (data.length > 1) {
      reasons.push(`instruction ${index}: malformed associated token instruction data`);
      return;
    }
    const payer = accounts[0] ?? null;
    const associated = accounts[1] ?? null;
    const owner = accounts[2] ?? null;
    const mint = accounts[3] ?? null;
    const systemProgram = accounts[4] ?? null;
    const tokenProgram = accounts[5] ?? null;
    if (
      payer === null ||
      associated === null ||
      owner === null ||
      mint === null ||
      systemProgram === null ||
      tokenProgram === null
    ) {
      reasons.push(`instruction ${index}: associated token accounts could not be resolved`);
      return;
    }
    if (!payer.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: associated token creation payer ${payer.toBase58()} is not the wallet ${policy.wallet.toBase58()}`,
      );
    }
    if (!systemProgram.equals(SystemProgram.programId)) {
      reasons.push(
        `instruction ${index}: associated token creation system program account is not SystemProgram`,
      );
    }
    if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      reasons.push(
        `instruction ${index}: associated token creation token program ${tokenProgram.toBase58()} is not SPL Token/Token-2022`,
      );
      return;
    }
    const mintKey = mint.toBase58();
    if (!policy.allowedMints.has(mintKey)) {
      reasons.push(
        `instruction ${index}: associated token mint ${mintKey} is not a quoted swap mint`,
      );
      return;
    }
    if (!isAllowedAtaOwnerForMint(mintKey, owner, policy)) {
      reasons.push(
        policy.intermediateOnlyMints.has(mintKey)
          ? `instruction ${index}: associated token owner ${owner.toBase58()} must be the wallet for route intermediate mint ${mintKey}`
          : `instruction ${index}: associated token owner ${owner.toBase58()} is not the wallet/recipient`,
      );
      return;
    }
    const expected = safeAta(mint, owner, tokenProgram);
    if (expected === null || !associated.equals(expected)) {
      reasons.push(
        `instruction ${index}: associated token account ${associated.toBase58()} is not the ATA of mint ${mintKey} for owner ${owner.toBase58()}`,
      );
    }
    return;
  }
  if (tag === ATA_RECOVER_NESTED) {
    const nestedMint = accounts[1] ?? null;
    const destination = accounts[2] ?? null;
    const owner = accounts[5] ?? null;
    const tokenProgram = accounts[6] ?? null;
    if (nestedMint === null || destination === null || owner === null || tokenProgram === null) {
      reasons.push(`instruction ${index}: RecoverNested accounts could not be resolved`);
      return;
    }
    if (!owner.equals(policy.wallet)) {
      reasons.push(
        `instruction ${index}: RecoverNested owner ${owner.toBase58()} is not the wallet`,
      );
      return;
    }
    if (!tokenProgram.equals(TOKEN_PROGRAM_ID) && !tokenProgram.equals(TOKEN_2022_PROGRAM_ID)) {
      reasons.push(`instruction ${index}: RecoverNested token program is not SPL Token/Token-2022`);
      return;
    }
    const expected = safeAta(nestedMint, policy.wallet, tokenProgram);
    if (expected === null || !destination.equals(expected)) {
      reasons.push(
        `instruction ${index}: RecoverNested destination ${destination.toBase58()} is not the wallet ATA for its mint`,
      );
    }
    return;
  }
  reasons.push(
    `instruction ${index}: unrecognized associated token instruction tag ${String(tag)} is not allowed`,
  );
}

// oxlint-disable-next-line complexity -- SystemProgram allows ONLY a wallet-sourced transfer to an allowed destination.
export function inspectSystemInstruction(args: {
  readonly index: number;
  readonly data: Uint8Array;
  readonly accounts: ReadonlyArray<PublicKey | null>;
  readonly policy: TokenTransferPolicy;
  readonly reasons: string[];
}): void {
  const { index, data, accounts, policy, reasons } = args;
  const tag = readU32LE(data);
  if (tag === null) {
    reasons.push(`instruction ${index}: malformed SystemProgram instruction data`);
    return;
  }
  if (tag === SYSTEM_TRANSFER_WITH_SEED_INSTRUCTION) {
    reasons.push(`instruction ${index}: unauthorized SystemProgram.transferWithSeed`);
    return;
  }
  if (tag !== SYSTEM_TRANSFER_INSTRUCTION) {
    reasons.push(
      `instruction ${index}: SystemProgram instruction ${tag} is not allowed in a swap transaction (only transfer)`,
    );
    return;
  }
  if (data.length < 12) {
    reasons.push(`instruction ${index}: malformed SystemProgram.transfer data`);
    return;
  }
  const source = accounts[0] ?? null;
  const destination = accounts[1] ?? null;
  if (source === null || destination === null) {
    reasons.push(`instruction ${index}: SystemProgram.transfer uses an unresolved account`);
    return;
  }
  if (!source.equals(policy.wallet)) {
    reasons.push(
      `instruction ${index}: SystemProgram.transfer source ${source.toBase58()} is not the wallet`,
    );
    return;
  }
  if (!policy.allowedDestinations.has(destination.toBase58())) {
    reasons.push(
      `instruction ${index}: unauthorized SystemProgram.transfer from wallet to ${destination.toBase58()}`,
    );
  }
}
