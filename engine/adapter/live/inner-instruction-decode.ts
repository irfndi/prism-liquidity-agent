/**
 * Inner-instruction decoding for simulated swaps.
 *
 * A base64 simulation — which the SDK forces for versioned transactions — reports
 * inner instructions as compiled data: `programIdIndex`, message-index accounts,
 * and base58 `data`. A parsed simulation reports resolved keys plus `parsed`.
 * Both shapes are normalized here into the verifier's structural form; a slot
 * that cannot be resolved stays empty so the verifier fails closed instead of
 * checking a guessed account.
 */
import { PublicKey, type ParsedInnerInstruction } from "@solana/web3.js";
import { isNumberValue, isObject, isStringValue, type JsonValue } from "../types-and-constants.js";
import type { SimulatedInnerGroupLike, SimulatedParsedInfoLike } from "../../swap-tx-verify.js";

function sdkPubkeyToString(value: PublicKey | string): string | null {
  if (value instanceof PublicKey) return value.toBase58();
  if (Object.prototype.toString.call(value) === "[object String]") {
    // SAFETY: the String tag guard establishes the string branch of the union.
    return value as string;
  }
  return null;
}

// oxlint-disable-next-line complexity -- per-field parsed-info projection from the RPC JSON payload.
function parsedInfoFromJson(value: JsonValue | undefined): SimulatedParsedInfoLike | undefined {
  if (!isObject(value)) return undefined;
  const tokenAmountRaw = value.tokenAmount;
  const lamportsRaw = value.lamports;
  const spaceRaw = value.space;
  return {
    source: isStringValue(value.source) ? value.source : undefined,
    destination: isStringValue(value.destination) ? value.destination : undefined,
    mint: isStringValue(value.mint) ? value.mint : undefined,
    authority: isStringValue(value.authority) ? value.authority : undefined,
    account: isStringValue(value.account)
      ? value.account
      : isStringValue(value.newAccount)
        ? value.newAccount
        : undefined,
    newAccount: isStringValue(value.newAccount) ? value.newAccount : undefined,
    delegate: isStringValue(value.delegate) ? value.delegate : undefined,
    owner: isStringValue(value.owner) ? value.owner : undefined,
    base: isStringValue(value.base) ? value.base : undefined,
    seed: isStringValue(value.seed) ? value.seed : undefined,
    amount: isStringValue(value.amount) ? value.amount : undefined,
    lamports: isNumberValue(lamportsRaw) || isStringValue(lamportsRaw) ? lamportsRaw : undefined,
    space: isNumberValue(spaceRaw) || isStringValue(spaceRaw) ? spaceRaw : undefined,
    tokenAmount:
      isObject(tokenAmountRaw) && isStringValue(tokenAmountRaw.amount)
        ? { amount: tokenAmountRaw.amount }
        : undefined,
  };
}

// oxlint-disable-next-line complexity -- per-type parsed account-order synthesis (SDK drops parsed accounts).
function accountsFromParsedInfo(
  type: string | undefined,
  info: SimulatedParsedInfoLike | undefined,
): ReadonlyArray<string> {
  if (info === undefined) return [];
  const one = (
    ...keys: ReadonlyArray<
      | "source"
      | "destination"
      | "mint"
      | "authority"
      | "account"
      | "newAccount"
      | "delegate"
      | "owner"
      | "base"
    >
  ): string[] => {
    for (const key of keys) {
      const value = info[key];
      if (isStringValue(value)) return [value];
    }
    return [];
  };
  switch (type) {
    case "transfer":
      return [...one("source"), ...one("destination"), ...one("authority", "owner")];
    case "transferChecked":
      return [
        ...one("source"),
        ...one("mint"),
        ...one("destination"),
        ...one("authority", "owner"),
      ];
    case "closeAccount":
      return [...one("account"), ...one("destination"), ...one("owner", "authority")];
    case "initializeAccount":
      return [...one("account"), ...one("mint"), ...one("owner")];
    case "initializeAccount2":
    case "initializeAccount3":
      return [...one("account"), ...one("mint")];
    case "syncNative":
      return one("account");
    case "approve":
      return [...one("source"), ...one("delegate"), ...one("owner", "authority")];
    case "approveChecked":
      return [...one("source"), ...one("mint"), ...one("delegate"), ...one("owner", "authority")];
    case "burn":
    case "burnChecked":
      return [...one("account"), ...one("mint"), ...one("owner", "authority")];
    case "createAccount":
      return [...one("source"), ...one("account", "newAccount")];
    case "createAccountWithSeed":
      return [...one("source"), ...one("account", "newAccount"), ...one("base")];
    default:
      return [
        ...one("account"),
        ...one("source"),
        ...one("destination"),
        ...one("authority"),
        ...one("owner"),
      ];
  }
}

/**
 * Normalize simulated inner instructions into the verifier's structural
 * shape. The SDK coerces program/account fields to `PublicKey` and drops
 * the raw `accounts` array on parsed instructions (superstruct shape), so
 * parsed accounts are synthesized from the parsed info fields instead.
 * Returns null when the payload is absent so the caller fails closed
 * instead of skipping inner-instruction checks.
 */
/**
 * One account slot on a compiled inner instruction: the RPC reports a message
 * INDEX when the simulation runs on base64 (which the SDK forces for versioned
 * transactions, `@solana/web3.js` `simulateTransaction`), and a key when it
 * reports the parsed shape. A number only becomes a key through the message's
 * account list, so an unresolvable index stays unknown instead of a guess.
 */
/** A message index becomes a key only inside the resolved account list. */
function indexToKey(index: number, accountKeys: ReadonlyArray<string>): string | null {
  return Number.isInteger(index) && index >= 0 && index < accountKeys.length
    ? (accountKeys[index] ?? null)
    : null;
}

function innerAccountKey(
  entry: PublicKey | string | number,
  accountKeys: ReadonlyArray<string>,
): string | null {
  if (entry instanceof PublicKey) return entry.toBase58();
  if (Number.isInteger(entry)) return indexToKey(Number(entry), accountKeys);
  return String(entry);
}

/** One inner instruction as a base64 (compiled) simulation reports it. */
interface SimulatedInnerIndexInstruction {
  readonly programIdIndex: number;
  readonly accounts?: ReadonlyArray<number | string> | undefined;
  readonly data?: string | undefined;
}

/** One simulated inner group in either RPC shape. */
export interface SimulatedInnerGroupInput {
  readonly index: number;
  readonly instructions: ReadonlyArray<
    ParsedInnerInstruction["instructions"][number] | SimulatedInnerIndexInstruction
  >;
}

function innerProgramId(
  instruction: SimulatedInnerGroupInput["instructions"][number],
  accountKeys: ReadonlyArray<string>,
): string | null {
  if ("programIdIndex" in instruction) return indexToKey(instruction.programIdIndex, accountKeys);
  return sdkPubkeyToString(instruction.programId);
}

// oxlint-disable-next-line complexity -- group/instruction payload normalization branches.
export function normalizeSimulatedInnerGroups(
  groups: ReadonlyArray<SimulatedInnerGroupInput> | null | undefined,
  accountKeys: ReadonlyArray<string> = [],
): SimulatedInnerGroupLike[] | null {
  if (groups === null || groups === undefined) return null;
  const normalized: SimulatedInnerGroupLike[] = [];
  for (const group of groups) {
    const instructions: SimulatedInnerGroupLike["instructions"][number][] = [];
    for (const instruction of group.instructions) {
      const programId = innerProgramId(instruction, accountKeys);
      if (programId === null) return null;
      if ("parsed" in instruction) {
        const type = isStringValue(instruction.parsed?.type) ? instruction.parsed.type : undefined;
        const info = parsedInfoFromJson(instruction.parsed?.info);
        instructions.push({
          programId,
          accounts: accountsFromParsedInfo(type, info),
          parsed: { type, info },
        });
        continue;
      }
      const accounts = (instruction.accounts ?? []).map(
        (account) => innerAccountKey(account, accountKeys) ?? "",
      );
      instructions.push({ programId, accounts, data: instruction.data });
    }
    normalized.push({ index: group.index, instructions });
  }
  return normalized;
}
