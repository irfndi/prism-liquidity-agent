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
 * - a read bound SHORTER than provider rotation: the outer timer interrupts the
 *   attempt before `rpcCall` can fall over to a healthy endpoint, so a hung
 *   primary reports `unknown` while a healthy fallback is available;
 * - a send bound truncated too tightly: the submission failover would be cut
 *   off before a second send leg is tried;
 * - a rejected read mistaken for a negative lookup (a status port must reject,
 *   never resolve null, when the transport fails).
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import {
  buildLandingPorts,
  landingOutcomeToConfirmation,
  landingReadBudgetMs,
  unresolvedOnConfirmFailure,
  type TxLandingRpc,
} from "../engine/tx-landing-ports.js";
import { sendAndConfirmWithRebroadcast, TxSendRefusedError } from "../engine/tx-landing.js";
import { TxConfirmError, TxUnresolvedError } from "../engine/errors.js";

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
    sendOnSendPool: (serialized, options) => {
      calls.push({
        method: "sendOnSendPool",
        detail: `${String(options.skipPreflight)}|${String(options.maxRetries)}|${String(options.allowReadPoolFallback)}`,
      });
      return Effect.succeed(`sig-send-${serialized.length}`);
    },
    sendOnReadPool: (_serialized, options) => {
      calls.push({ method: "sendOnReadPool", detail: String(options.maxRetries) });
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

  it("passes the read-pool-fallback gate into the dedicated send port", async () => {
    // Regression (discussion r4990069352): the adapter's dedicated send pool
    // has its OWN internal read-pool fallback. Once the payload is refused the
    // monitor must tell that port to withhold it, or the same signed bytes
    // reach the read pool through a path the monitor's guard cannot see.
    const { rpc, calls } = scriptedRpc();
    const ports = buildLandingPorts(rpc);
    await ports.sendPort.send(new Uint8Array(), { maxRetries: 0, skipPreflight: true });
    await ports.sendPort.send(new Uint8Array(), {
      maxRetries: 0,
      skipPreflight: true,
      allowReadPoolFallback: false,
    });
    const sends = calls.filter((call) => call.method === "sendOnSendPool");
    // Full TxLandingSendOptions reach the RPC seam (#621): the pinned
    // maxRetries:0 and the fallback gate both survive buildLandingPorts.
    expect(sends.map((call) => call.detail)).toEqual(["true|0|undefined", "true|0|false"]);
  });

  it("pins maxRetries:0 on the read-pool send seam too", async () => {
    const { rpc, calls } = scriptedRpc();
    const ports = buildLandingPorts(rpc);
    await ports.readPort.send(new Uint8Array(), { maxRetries: 0, skipPreflight: true });
    expect(calls.filter((call) => call.method === "sendOnReadPool")).toEqual([
      { method: "sendOnReadPool", detail: "0" },
    ]);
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
  });

  it("covers the whole provider-rotation budget, not one attempt", () => {
    // Two legs (primary + fallback) get both attempts plus pacing headroom, so
    // a hung primary cannot be interrupted before the fallback is tried.
    expect(landingReadBudgetMs(2)).toBeGreaterThan(landingReadBudgetMs(1));
    expect(landingReadBudgetMs(1)).toBeGreaterThan(0);
    expect(landingReadBudgetMs(1)).toBeLessThan(60_000);
    // A huge pool clamps at the ceiling instead of scaling without bound, and
    // the ceiling still stays under the landing loop's own 60s cap.
    const ceiling = landingReadBudgetMs(1_000);
    expect(landingReadBudgetMs(10_000)).toBe(ceiling);
    expect(ceiling).toBeLessThan(60_000);
    expect(ceiling).toBeGreaterThan(landingReadBudgetMs(2));
  });

  it("resolves a read that outlives one attempt but fits the rotation budget", async () => {
    // A stalled primary that rotates to a healthy fallback costs ~2 attempts.
    // The old single-attempt bound preempted that rotation; the scaled budget
    // (per-attempt × legs + pacing) leaves room for it.
    const { rpc } = scriptedRpc({
      signatureStatus: () =>
        Effect.sleep(40).pipe(
          Effect.as({ slot: 7, confirmations: 1, err: null, confirmationStatus: "confirmed" }),
        ),
    });
    const ports = buildLandingPorts(rpc, { readTimeoutMs: landingReadBudgetMs(2) });
    await expect(ports.readPort.signatureStatus("sig-slow-leg")).resolves.toMatchObject({
      slot: 7,
    });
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

describe("landing send failover policy", () => {
  it("does not hand refused bytes to the read pool", async () => {
    // A submission endpoint REFUSAL (policy/preflight) is not an eligible
    // failover: the adapter stops there, so the monitor must not widen the
    // signed payload's exposure to the read provider.
    const { rpc, calls } = scriptedRpc({
      sendOnSendPool: () => Effect.fail(new TxSendRefusedError("block engine refused the payload")),
      signatureStatus: () => Effect.succeed(null),
      transaction: () => Effect.succeed(null),
    });
    const ports = buildLandingPorts(rpc, { readTimeoutMs: 50 });
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: new Uint8Array([7]),
      signature: "sig-refused",
      sendPort: ports.sendPort,
      readPort: ports.readPort,
      rebroadcastIntervalMs: 1_000,
      pollIntervalMs: 10,
      maxWaitMs: 60,
      skipPreflight: true,
    });
    expect(calls.some((call) => call.method === "sendOnReadPool")).toBe(false);
    expect(outcome.status).toBe("unknown");
    expect(outcome.status === "unknown" ? outcome.lastError : null).toContain("refused");
  });

  it("still fails over on a transport error", async () => {
    const { rpc, calls } = scriptedRpc({
      sendOnSendPool: () => Effect.fail(new Error("socket hang up")),
      signatureStatus: () => Effect.succeed(null),
      transaction: () => Effect.succeed(null),
    });
    const ports = buildLandingPorts(rpc, { readTimeoutMs: 50 });
    await sendAndConfirmWithRebroadcast({
      serialized: new Uint8Array([8]),
      signature: "sig-transport",
      sendPort: ports.sendPort,
      readPort: ports.readPort,
      rebroadcastIntervalMs: 1_000,
      pollIntervalMs: 10,
      maxWaitMs: 60,
      skipPreflight: true,
    });
    expect(calls.some((call) => call.method === "sendOnReadPool")).toBe(true);
  });
});

describe("landing outcome classification through the adapter", () => {
  it("keeps proven failures definite so ENTER takes rollback and fee legs fail", async () => {
    // Regression (discussion r4989862948): `failed`/`expired` were plain Errors,
    // so the adapter's post-submission classifier upgraded a PROVEN failure to
    // `TxUnresolvedError` — a proven ENTER failure became pending verification
    // and a proven fee-swap failure became an unresolved leg.
    const failed = await Effect.runPromise(
      Effect.flip(
        landingOutcomeToConfirmation("sig-failed", {
          status: "failed",
          signature: "sig-failed",
          error: "InstructionError: custom program error",
          slot: 42,
          sendAttempts: 1,
          elapsedMs: 10,
        }),
      ),
    );
    expect(failed).toBeInstanceOf(TxConfirmError);
    if (!(failed instanceof TxConfirmError)) throw new Error("expected TxConfirmError");
    expect(failed.reason).toBe("execution_failed");
    expect(unresolvedOnConfirmFailure("sig-failed", failed)).toBe(failed);

    const expired = await Effect.runPromise(
      Effect.flip(
        landingOutcomeToConfirmation("sig-expired", {
          status: "expired",
          signature: "sig-expired",
          lastError: null,
          blockHeight: 101,
          sendAttempts: 1,
          elapsedMs: 10,
        }),
      ),
    );
    expect(expired).toBeInstanceOf(TxConfirmError);
    if (!(expired instanceof TxConfirmError)) throw new Error("expected TxConfirmError");
    expect(expired.reason).toBe("expired");
    expect(unresolvedOnConfirmFailure("sig-expired", expired)).toBe(expired);
  });

  it("keeps an unresolved landing unresolved", async () => {
    const unknown = await Effect.runPromise(
      Effect.flip(
        landingOutcomeToConfirmation("sig-unknown", {
          status: "unknown",
          signature: "sig-unknown",
          lastError: "processed level",
          blockHeight: null,
          sendAttempts: 1,
          elapsedMs: 10,
        }),
      ),
    );
    expect(unknown).toBeInstanceOf(TxUnresolvedError);
    if (!(unknown instanceof TxUnresolvedError)) throw new Error("expected TxUnresolvedError");
    expect(unknown.signature).toBe("sig-unknown");
    expect(unresolvedOnConfirmFailure("sig-unknown", unknown)).toBe(unknown);
  });
});
