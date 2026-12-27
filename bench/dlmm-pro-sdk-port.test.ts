import { describe, expect, it } from "vitest";
import { DlmmProClient, PoolError } from "@meteora-ag/dlmm-pro-sdk";
import { Connection, Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import {
  planDlmmProCloseRanges,
  type DlmmProCloseSlot,
} from "../engine/venues/dlmm-pro-close-plan.js";
import { createLiveDlmmProSdkPort } from "../engine/venues/dlmm-pro-sdk-port.js";

const DPRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";

function slot(
  index: number,
  tickLowerId: number,
  tickUpperId: number,
  liquidityAtomic: string,
): DlmmProCloseSlot {
  return { index, tickLowerId, tickUpperId, liquidityAtomic };
}

function clientWithTickSpacing(tickSpacing: number): DlmmProClient {
  // SAFETY: this test exercises the pinned SDK's tick-range validation only;
  // `closePosition` reads just `tickSpacing` from the pool account and never
  // touches the other fields.
  const client = new DlmmProClient({} as Connection, "confirmed");
  // SAFETY: replacing the RPC-backed pool read keeps the SDK's real
  // `tickArrayRemainingAccounts` validation while building offline.
  client.state.fetchPool = async () =>
    ({ tickSpacing }) as Awaited<ReturnType<typeof client.state.fetchPool>>;
  return client;
}

function fakeConnection(
  owners: ReadonlyArray<PublicKey>,
  reads: { count: number; errors: ReadonlySet<number> },
): Connection {
  // SAFETY: `waitForPositionAccount` only calls `getAccountInfo`; this minimal
  // shape is exactly what the poll consumes.
  // oxlint-disable-next-line anti-slop/no-chained-type-assertions -- test-side minimal RPC stub: the production poll only reads getAccountInfo.
  return {
    async getAccountInfo() {
      const index = reads.count;
      reads.count += 1;
      if (reads.errors.has(index)) throw new Error("rpc transport error");
      return { owner: owners[Math.min(index, owners.length - 1)] ?? SystemProgram.programId };
    },
  } as unknown as Connection;
}

describe("DLMM Pro close-range planning", () => {
  it("keeps every initialized slot range for close when nothing is funded", () => {
    const plan = planDlmmProCloseRanges([slot(0, -2000, -1000, "0"), slot(1, -1000, 0, "0")]);
    expect(plan.fundedSlots).toEqual([]);
    expect(plan.closeRanges).toEqual([
      { tickLowerId: -2000, tickUpperId: -1000 },
      { tickLowerId: -1000, tickUpperId: 0 },
    ]);
  });

  it("keeps removeLiquidity on funded slots while close covers all slots", () => {
    const plan = planDlmmProCloseRanges([slot(0, -2000, -1000, "0"), slot(1, -1000, 0, "5000")]);
    expect(plan.fundedSlots.map((funded) => funded.index)).toEqual([1]);
    expect(plan.closeRanges).toEqual([
      { tickLowerId: -2000, tickUpperId: -1000 },
      { tickLowerId: -1000, tickUpperId: 0 },
    ]);
  });

  it("deduplicates and orders close ranges", () => {
    const plan = planDlmmProCloseRanges([
      slot(1, -1000, 0, "0"),
      slot(0, -2000, -1000, "0"),
      slot(2, -1000, 0, "0"),
    ]);
    expect(plan.closeRanges).toEqual([
      { tickLowerId: -2000, tickUpperId: -1000 },
      { tickLowerId: -1000, tickUpperId: 0 },
    ]);
  });

  it("refuses an empty position instead of handing the SDK empty tickRanges", () => {
    expect(() => planDlmmProCloseRanges([])).toThrow(/position has no initialized slots/);
  });

  it("refuses unreadable or malformed slot liquidity", () => {
    expect(() => planDlmmProCloseRanges([slot(0, -1000, 0, "bad")])).toThrow(
      /slot 0 liquidity is unreadable/,
    );
    expect(() => planDlmmProCloseRanges([slot(0, 0, -1000, "10")])).toThrow(
      /requires lower < upper/,
    );
  });
});

describe("pinned @meteora-ag/dlmm-pro-sdk closePosition contract", () => {
  it("builds a valid closePosition transaction from every slot of a zero-liquidity position", async () => {
    const plan = planDlmmProCloseRanges([slot(0, -2000, -1000, "0"), slot(1, -1000, 0, "0")]);
    const client = clientWithTickSpacing(10);
    const owner = Keypair.generate().publicKey;
    const { tx } = await client.position.closePosition({
      pool: Keypair.generate().publicKey,
      owner,
      nftMint: Keypair.generate().publicKey,
      rentReceiver: owner,
      tickRanges: [...plan.closeRanges],
    });
    expect(tx.instructions).toHaveLength(1);
    // Base accounts + at least one derived tick-array remaining account.
    expect(tx.instructions[0]?.keys.length).toBeGreaterThan(6);
  });

  it("pins the empty-tickRanges PoolError the planner prevents (6037)", async () => {
    const client = clientWithTickSpacing(10);
    const owner = Keypair.generate().publicKey;
    let thrown: unknown;
    try {
      await client.position.closePosition({
        pool: Keypair.generate().publicKey,
        owner,
        nftMint: Keypair.generate().publicKey,
        rentReceiver: owner,
        tickRanges: [],
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(PoolError);
    if (!(thrown instanceof PoolError)) return;
    expect(thrown.message).toMatch(/tickRanges must have 1\.\.=POSITION_MAX_RANGE entries/);
  });
});

describe("DLMM Pro position account visibility", () => {
  it("polls past System-owned reads until the DLMM Pro program owns the account", async () => {
    const dpro = new PublicKey(DPRO_PROGRAM_ID);
    const reads = { count: 0, errors: new Set<number>() };
    const connection = fakeConnection(
      [SystemProgram.programId, SystemProgram.programId, dpro],
      reads,
    );
    const sleeps: number[] = [];
    let nowMs = 0;
    const port = createLiveDlmmProSdkPort({
      connection,
      ownerAddress: Keypair.generate().publicKey.toBase58(),
      positionVisibility: {
        timeoutMs: 5_000,
        intervalMs: 500,
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
      },
    });
    await expect(
      port.waitForPositionAccount(Keypair.generate().publicKey.toBase58()),
    ).resolves.toBe(true);
    expect(reads.count).toBe(3);
    expect(sleeps).toEqual([500, 500]);
  });

  it("returns false after the bounded window while the account stays System-owned", async () => {
    const reads = { count: 0, errors: new Set<number>() };
    const connection = fakeConnection([SystemProgram.programId], reads);
    const sleeps: number[] = [];
    let nowMs = 0;
    const port = createLiveDlmmProSdkPort({
      connection,
      ownerAddress: Keypair.generate().publicKey.toBase58(),
      positionVisibility: {
        timeoutMs: 1_000,
        intervalMs: 500,
        now: () => nowMs,
        sleep: async (ms) => {
          sleeps.push(ms);
          nowMs += ms;
        },
      },
    });
    await expect(
      port.waitForPositionAccount(Keypair.generate().publicKey.toBase58()),
    ).resolves.toBe(false);
    expect(reads.count).toBe(3);
    expect(sleeps).toEqual([500, 500]);
  });

  it("treats a transport failure as not-yet-visible and keeps polling", async () => {
    const dpro = new PublicKey(DPRO_PROGRAM_ID);
    const reads = { count: 0, errors: new Set([0]) };
    const connection = fakeConnection([SystemProgram.programId, dpro], reads);
    let nowMs = 0;
    const port = createLiveDlmmProSdkPort({
      connection,
      ownerAddress: Keypair.generate().publicKey.toBase58(),
      positionVisibility: {
        timeoutMs: 5_000,
        intervalMs: 500,
        now: () => nowMs,
        sleep: async (ms) => {
          nowMs += ms;
        },
      },
    });
    await expect(
      port.waitForPositionAccount(Keypair.generate().publicKey.toBase58()),
    ).resolves.toBe(true);
    expect(reads.count).toBe(2);
  });
});
