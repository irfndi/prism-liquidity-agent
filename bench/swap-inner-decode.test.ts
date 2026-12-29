/**
 * Inner-instruction decode across the two RPC shapes.
 *
 * A base64 simulation (which the SDK forces for versioned transactions) reports
 * inner instructions as `programIdIndex` + numeric account indexes + base58
 * `data`; a parsed simulation reports `programId` + resolved keys + `parsed`.
 * 2026-12-23: fee-conversion legs failed closed with "createAccount accounts
 * could not be resolved" and "inner SPL token instruction could not be decoded"
 * because the numeric shape was read as if its indexes were keys.
 */
import { TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { PublicKey } from "@solana/web3.js";
import { describe, expect, it } from "vitest";
import {
  normalizeSimulatedInnerGroups,
  type SimulatedInnerGroupInput,
} from "../engine/adapter/live/inner-instruction-decode.js";

const WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const NEW_ATA = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";
const HOLDER = "3xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SYSTEM_PROGRAM = "11111111111111111111111111111111";
const TOKEN_PROGRAM = TOKEN_PROGRAM_ID.toBase58();

// Runtime order: static keys, then lookup-table writable, then readonly.
const ACCOUNT_KEYS = [SYSTEM_PROGRAM, TOKEN_PROGRAM, WALLET, NEW_ATA, HOLDER];

function group(instructions: SimulatedInnerGroupInput["instructions"]): SimulatedInnerGroupInput[] {
  return [{ index: 0, instructions }];
}

describe("normalizeSimulatedInnerGroups", () => {
  it("resolves message indexes to keys on a compiled (base64) simulation", () => {
    const normalized = normalizeSimulatedInnerGroups(
      group([
        // System createAccount: program index 0, accounts [wallet, newAta]
        { programIdIndex: 0, accounts: [2, 3], data: "1111" },
        // SPL transfer: program index 1, accounts [wallet, newAta, holder]
        { programIdIndex: 1, accounts: [2, 3, 4], data: "3Bxs4h24hBtQy9rw" },
      ]),
      ACCOUNT_KEYS,
    );

    const [createAccount, transfer] = normalized?.[0]?.instructions ?? [];
    expect(createAccount?.programId).toBe(SYSTEM_PROGRAM);
    expect(createAccount?.accounts).toEqual([WALLET, NEW_ATA]);
    expect(transfer?.programId).toBe(TOKEN_PROGRAM);
    expect(transfer?.accounts).toEqual([WALLET, NEW_ATA, HOLDER]);
  });

  it("keeps parsed keys as keys on a parsed simulation", () => {
    const normalized = normalizeSimulatedInnerGroups(
      group([
        {
          programId: new PublicKey(TOKEN_PROGRAM),
          accounts: [new PublicKey(WALLET), new PublicKey(NEW_ATA)],
          data: "3Bxs4h24hBtQy9rw",
        },
      ]),
      ACCOUNT_KEYS,
    );

    expect(normalized?.[0]?.instructions[0]?.accounts).toEqual([WALLET, NEW_ATA]);
  });

  it("projects parsed createAccount space and drops the unused seed field", () => {
    const normalized = normalizeSimulatedInnerGroups(
      group([
        {
          program: "system",
          programId: new PublicKey(SYSTEM_PROGRAM),
          parsed: {
            type: "createAccount",
            info: {
              source: WALLET,
              newAccount: NEW_ATA,
              lamports: 682_375,
              space: 137,
              seed: "ignored",
              owner: SYSTEM_PROGRAM,
            },
          },
        },
      ]),
      ACCOUNT_KEYS,
    );

    const info = normalized?.[0]?.instructions[0]?.parsed?.info;
    expect(info?.space).toBe(137);
    expect(info?.lamports).toBe(682_375);
    expect(info).not.toHaveProperty("seed");
  });

  it("fails closed when an index cannot be resolved", () => {
    // No account keys supplied: the program index itself is unresolvable.
    expect(normalizeSimulatedInnerGroups(group([{ programIdIndex: 9, accounts: [2] }]))).toBeNull();

    // Resolvable program, out-of-range account index: the slot stays empty
    // rather than inventing a key, so the verifier rejects it.
    const normalized = normalizeSimulatedInnerGroups(
      group([{ programIdIndex: 0, accounts: [2, 99] }]),
      ACCOUNT_KEYS,
    );
    expect(normalized?.[0]?.instructions[0]?.accounts).toEqual([WALLET, ""]);
  });
});
