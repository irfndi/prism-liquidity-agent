/**
 * Landing port wiring (adapter → `engine/tx-landing.ts`).
 *
 * Failure modes enumerated before the code:
 * - a read (status/height/transaction) wired to the DEDICATED SEND endpoint:
 *   the documented Jito Block Engine URL accepts `sendTransaction` and cannot
 *   serve reads, so a landed transaction reads as absent and the helper returns
 *   an unresolved confirmation after the wait;
 * - an unbounded read call: the helper checks `maxWaitMs` only between awaits,
 *   so one stalled RPC hangs confirmation past its ceiling instead of resolving
 *   to the safe `unknown` outcome;
 * - a send bound truncated too tightly: the submission failover would be cut
 *   off before a second send leg is tried;
 * - a rejected read mistaken for a negative lookup (a status port must reject,
 *   never resolve null, when the transport fails).
 */
import { describe, expect, it } from "vitest";
import { Effect } from "effect";
import {
  buildLandingPorts,
  TX_LANDING_READ_TIMEOUT_MS,
  type TxLandingRpc,
} from "../engine/tx-landing-ports.js";
import { sendAndConfirmWithRebroadcast } from "../engine/tx-landing.js";

interface Recorded {
  readonly method: string;
  readonly detail: string;
}

interface ScriptedRpc {
  readonly rpc: TxLandingRpc;
  readonly calls: Recorded[];
}

function scriptedRpc(overrides: Partial<TxLandingRpc> = {}): ScriptedRpc {
  const calls: Recorded[] = [];
  const rpc: TxLandingRpc = {
    sendOnSendPool: (serialized, skipPreflight) => {
      calls.push({ method: "sendOnSendPool", detail: String(skipPreflight) });
      return Effect.succeed(`sig-send-${serialized.length}`);
    },
    sendOnReadPool: () => {
      calls.push({ method: "sendOnReadPool", detail: "" });
      return Effect.succeed("sig-read");
    },
    signatureStatus: (signature) => {
      calls.push({ method: "signatureStatus", detail: signature });
      return Effect.succeed({
        slot: 42,
        confirmations: null,
        err: null,
        confirmationStatus: "confirmed" as const,
      });
    },
    blockHeight: () => {
      calls.push({ method: "blockHeight", detail: "" });
      return Effect.succeed(100);
    },
    transaction: (signature) => {
      calls.push({ method: "transaction", detail: signature });
      return Effect.succeed({ meta: { err: null } });
    },
    ...overrides,
  };
  return { rpc, calls };
}

describe("landing port routing", () => {
  it("sends on the submission port and reads on the read port", async () => {
    const { rpc, calls } = scriptedRpc();
    const ports = buildLandingPorts(rpc);
    const serialized = new Uint8Array([1, 2, 3]);

    await expect(
      ports.sendPort.send(serialized, { maxRetries: 0, skipPreflight: true }),
    ).resolves.toBe("sig-send-3");
    await expect(ports.sendPort.signatureStatus("sig-a")).resolves.toMatchObject({ slot: 42 });
    await expect(ports.sendPort.blockHeight()).resolves.toBe(100);
    await expect(ports.sendPort.transaction("sig-a")).resolves.toEqual({ meta: { err: null } });

    // Reads NEVER touch a submission-only endpoint: every read above resolved
    // through a read seam, and no read appeared on the send seam.
    expect(calls.filter((call) => call.method === "sendOnSendPool")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "signatureStatus")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "blockHeight")).toHaveLength(1);
    expect(calls.filter((call) => call.method === "transaction")).toHaveLength(1);
  });

  it("keeps the read pool as the send fallback", async () => {
    const { rpc, calls } = scriptedRpc();
    const ports = buildLandingPorts(rpc);
    await expect(
      ports.readPort.send(new Uint8Array(), { maxRetries: 0, skipPreflight: false }),
    ).resolves.toBe("sig-read");
    expect(calls.filter((call) => call.method === "sendOnReadPool")).toHaveLength(1);
  });

  it("surfaces a send rejection instead of resolving a signature", async () => {
    const { rpc } = scriptedRpc({
      sendOnSendPool: () => Effect.fail(new Error("send-only endpoint unavailable")),
    });
    const ports = buildLandingPorts(rpc);
    await expect(
      ports.sendPort.send(new Uint8Array(), { maxRetries: 0, skipPreflight: true }),
    ).rejects.toThrow("send-only endpoint unavailable");
  });
});

describe("landing port bounds", () => {
  it("rejects a stalled read instead of hanging the confirmation loop", async () => {
    const { rpc } = scriptedRpc({
      signatureStatus: () => Effect.never,
      blockHeight: () => Effect.never,
      transaction: () => Effect.never,
    });
    const ports = buildLandingPorts(rpc, { readTimeoutMs: 20 });
    const startedAt = Date.now();
    await expect(ports.readPort.signatureStatus("sig-stall")).rejects.toThrow(/timed out/);
    await expect(ports.readPort.blockHeight()).rejects.toThrow(/timed out/);
    await expect(ports.readPort.transaction("sig-stall")).rejects.toThrow(/timed out/);
    // Bounded, not merely rejected eventually.
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    // The documented ceiling is the adapter's 15s RPC timeout.
    expect(TX_LANDING_READ_TIMEOUT_MS).toBe(15_000);
  });

  it("resolves the landing ceiling as unknown when reads keep stalling", async () => {
    const { rpc } = scriptedRpc({
      signatureStatus: () => Effect.never,
      blockHeight: () => Effect.never,
      transaction: () => Effect.never,
    });
    const ports = buildLandingPorts(rpc, { readTimeoutMs: 10 });
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: new Uint8Array([9]),
      signature: "sig-stall",
      sendPort: ports.sendPort,
      readPort: ports.readPort,
      rebroadcastIntervalMs: 1_000,
      pollIntervalMs: 10,
      maxWaitMs: 120,
      skipPreflight: true,
    });
    // Without the read bound this await would never settle: the loop can only
    // check its own ceiling between awaits.
    expect(outcome.status).toBe("unknown");
    expect(outcome.elapsedMs).toBeLessThan(5_000);
  });

  it("still reports a durable landing through the read port", async () => {
    const { rpc, calls } = scriptedRpc();
    const ports = buildLandingPorts(rpc, { readTimeoutMs: 50 });
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: new Uint8Array([4]),
      signature: "sig-landed",
      sendPort: ports.sendPort,
      readPort: ports.readPort,
      rebroadcastIntervalMs: 1_000,
      pollIntervalMs: 10,
      maxWaitMs: 200,
      skipPreflight: true,
    });
    expect(outcome.status).toBe("landed");
    expect(calls.some((call) => call.method === "signatureStatus")).toBe(true);
  });
});
