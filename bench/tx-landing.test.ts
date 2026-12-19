/**
 * tx-landing: rebroadcast/confirmation races (R29 #1).
 *
 * The core safety property: a transaction that lands AFTER the wait window (or
 * whose send reply says "already processed") must never surface as a failure.
 * Every terminal failure is preceded by a status AND getTransaction check.
 */
import { describe, expect, it } from "vitest";
import {
  blockhashExpiryIsConclusive,
  DEFAULT_REBROADCAST_INTERVAL_MS,
  httpConfirmationVerdict,
  landingErrorText,
  isAlreadyProcessedError,
  sendAndConfirmWithRebroadcast,
  TxSendRefusedError,
  type TxLandingPort,
  type TxLandingSendOptions,
  type TxSignatureStatus,
} from "../engine/tx-landing.js";
import { TxSendAmbiguityError } from "../engine/errors.js";

const SIGNATURE = "5syntheticSignature1111111111111111111111111111111111111111111111111";
const BYTES = Uint8Array.from([1, 2, 3, 4]);

function confirmed(overrides: Partial<TxSignatureStatus> = {}): TxSignatureStatus {
  return {
    slot: 42,
    confirmations: 1,
    err: null,
    confirmationStatus: "confirmed",
    ...overrides,
  };
}

function fakeClock() {
  const state = { now: 0 };
  return {
    now: () => state.now,
    sleep: async (ms: number) => {
      state.now += ms;
    },
    read: () => state.now,
  };
}

function failingSend(message: string): TxLandingPort["send"] {
  return async () => {
    throw new Error(message);
  };
}

describe("sendAndConfirmWithRebroadcast", () => {
  it("lands on the first status read with the original signed bytes", async () => {
    const sent: Uint8Array[] = [];
    const options: TxLandingSendOptions[] = [];
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async (serialized, sendOptions) => {
        sent.push(serialized);
        options.push(sendOptions);
        return SIGNATURE;
      },
      signatureStatus: async () => confirmed(),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome).toMatchObject({
      status: "landed",
      via: "status",
      signature: SIGNATURE,
      slot: 42,
      sendAttempts: 1,
      elapsedMs: 0,
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toBe(BYTES);
    // The helper owns retries: the RPC must never re-send on its own. The
    // payload is not refused yet, so a port with an internal read-pool fallback
    // may still use it.
    expect(options).toEqual([{ maxRetries: 0, skipPreflight: true, allowReadPoolFallback: true }]);
  });

  it("rebroadcasts every ~2s until a later status read confirms", async () => {
    const sent: Uint8Array[] = [];
    let statusCalls = 0;
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async (serialized) => {
        sent.push(serialized);
        return SIGNATURE;
      },
      signatureStatus: async () => {
        statusCalls += 1;
        return statusCalls >= 3 ? confirmed({ confirmationStatus: "finalized" }) : null;
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 60_000,
      rebroadcastIntervalMs: DEFAULT_REBROADCAST_INTERVAL_MS,
      pollIntervalMs: DEFAULT_REBROADCAST_INTERVAL_MS,
    });
    expect(outcome.status).toBe("landed");
    expect(outcome.status === "landed" ? outcome.confirmations : null).toBe(1);
    // initial send + two rebroadcasts at 2s/4s
    expect(sent).toHaveLength(3);
    expect(statusCalls).toBe(3);
  });

  it("keeps polling past a processed status until it reaches a durable level", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        // First read: executed in a fork-possible bank. Second: rooted.
        return statusCalls === 1
          ? confirmed({ confirmationStatus: "processed", confirmations: 0 })
          : confirmed();
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("landed");
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  it("never books a processed-only status as landed", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        return confirmed({ confirmationStatus: "processed", confirmations: 0 });
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    // A fork can drop the processed block, so the caller must not book state
    // for it; the observed copy still keeps the outcome out of `expired`.
    expect(outcome.status).toBe("unknown");
    if (outcome.status === "unknown") {
      expect(outcome.lastError).toContain("processed level");
    }
    expect(statusCalls).toBeGreaterThan(1);
  });

  it("never reports expired after a processed status disappears", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        // The copy was observed on a fork-possible bank, then the read went
        // blind (fork dropped it or the read pool lags the rooted block).
        return statusCalls === 1
          ? confirmed({ confirmationStatus: "processed", confirmations: 0 })
          : null;
      },
      blockHeight: async () => 101,
      transaction: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    // Expiry is proven, but a blind negative read cannot undo the observed
    // copy: a caller retrying `expired` could duplicate an entry/exit.
    expect(outcome.status).toBe("unknown");
  });

  it("never books a processed-level execution error as failed", async () => {
    // Regression (P2, review 6425956771): the error branch marked every
    // non-null `err` durable, so a fork-possible `processed` error returned
    // `failed` immediately. A skipped block can re-execute the transaction
    // successfully on a surviving fork, so booking the failure lets a caller
    // retry a new signature and duplicate the entry/exit.
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        return confirmed({
          confirmationStatus: "processed",
          confirmations: 0,
          err: { InstructionError: [0, { Custom: 1 }] },
        });
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("unknown");
    if (outcome.status === "unknown") {
      expect(outcome.lastError).toContain("processed level");
    }
    // Still polling for a durable level instead of returning on the first read.
    expect(statusCalls).toBeGreaterThan(1);
  });

  it("keeps polling a processed-level error until a durable status books it failed", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        // First read: executed with an error in a fork-possible bank. Second:
        // the same failure at a rooted level, which IS a terminal outcome.
        if (statusCalls === 1) {
          return confirmed({
            confirmationStatus: "processed",
            confirmations: 0,
            err: { InstructionError: [0, { Custom: 1 }] },
          });
        }
        return confirmed({ err: { InstructionError: [0, { Custom: 1 }] } });
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error).toContain("InstructionError");
      expect(outcome.slot).toBe(42);
    }
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  it("books a processed-level error as failed from authoritative getTransaction evidence", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () =>
        confirmed({
          confirmationStatus: "processed",
          confirmations: 0,
          err: { InstructionError: [0, { Custom: 7 }] },
        }),
      // The execution read is durable evidence even while the status read
      // still only sees the fork-possible level.
      transaction: async () => ({ meta: { err: { InstructionError: [0, { Custom: 7 }] } } }),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error).toContain("Custom");
      // Transaction-derived failures carry no status slot.
      expect(outcome.slot).toBeNull();
    }
  });

  it("never reports expired after a processed-level error goes unreadable", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        return statusCalls === 1
          ? confirmed({
              confirmationStatus: "processed",
              confirmations: 0,
              err: { InstructionError: [0, { Custom: 1 }] },
            })
          : null;
      },
      blockHeight: async () => 101,
      transaction: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    // Expiry is proven, but the fork-possible error observation still means
    // the signature may land: a retry could duplicate an entry/exit.
    expect(outcome.status).toBe("unknown");
  });

  it("keeps polling after a send error and lands via a later status", async () => {
    let sends = 0;
    let statusCalls = 0;
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => {
        sends += 1;
        throw new Error("send rpc unavailable");
      },
      signatureStatus: async () => {
        statusCalls += 1;
        return statusCalls >= 2 ? confirmed() : null;
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 30_000,
    });
    expect(outcome.status).toBe("landed");
    expect(sends).toBeGreaterThanOrEqual(2);
  });

  it("treats 'already processed' as landed, not as a failure", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: failingSend(
        "Transaction simulation failed: This transaction has already been processed",
      ),
      signatureStatus: async () => confirmed(),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("landed");
    expect(outcome.status === "landed" ? outcome.via : null).toBe("status");
  });

  it("recovers a transaction that only appears in the final getTransaction check", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
      transaction: async () => (clock.read() >= 60_000 ? { meta: { err: null } } : null),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 60_000,
      pollIntervalMs: 2_000,
      rebroadcastIntervalMs: 2_000,
    });
    expect(outcome.status).toBe("landed");
    if (outcome.status === "landed") {
      expect(outcome.via).toBe("transaction");
      expect(outcome.elapsedMs).toBeGreaterThanOrEqual(60_000);
    }
  });

  it("never downgrades already-processed evidence to expired after blockhash expiry", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      // A previous copy is on chain, but the read pool has no history access.
      send: failingSend("This transaction has already been processed"),
      signatureStatus: async () => null,
      blockHeight: async () => 101,
      transaction: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    // Expiry is proven, but the send RPC saw the signature processed: a caller
    // retrying `expired` would duplicate an entry/exit, so the outcome must
    // stay unresolved.
    expect(outcome.status).toBe("unknown");
    if (outcome.status === "unknown") {
      expect(outcome.blockHeight).toBe(101);
      expect(outcome.lastError).toContain("already been processed");
    }
  });

  it("keeps already-processed evidence from a rebroadcast attempt", async () => {
    const clock = fakeClock();
    let sends = 0;
    let heights = 0;
    const sendPort: TxLandingPort = {
      send: async () => {
        sends += 1;
        if (sends === 1) return SIGNATURE;
        throw new Error("already processed");
      },
      signatureStatus: async () => null,
      // Still valid on the first loop read so a rebroadcast runs, then expired.
      blockHeight: async () => {
        heights += 1;
        return heights === 1 ? 90 : 101;
      },
      transaction: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(sends).toBeGreaterThanOrEqual(2);
    expect(outcome.status).toBe("unknown");
  });

  it("fails cleanly only after blockhash expiry and the authoritative final checks", async () => {
    const clock = fakeClock();
    let finalChecks = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        finalChecks += 1;
        return null;
      },
      blockHeight: async () => 101,
      transaction: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 60_000,
    });
    expect(outcome.status).toBe("expired");
    if (outcome.status === "expired") {
      expect(outcome.lastError).toBeNull();
      expect(outcome.blockHeight).toBe(101);
    }
    // status was read inside the loop AND once more in the final check
    expect(finalChecks).toBeGreaterThanOrEqual(2);
  });

  it("reports unknown (never landed or expired) when transaction meta is missing", async () => {
    for (const transaction of [{ meta: null }, {}]) {
      const clock = fakeClock();
      const sendPort: TxLandingPort = {
        send: async () => SIGNATURE,
        signatureStatus: async () => null,
        blockHeight: async () => 101,
        transaction: async () => transaction,
      };
      const outcome = await sendAndConfirmWithRebroadcast({
        serialized: BYTES,
        signature: SIGNATURE,
        sendPort,
        lastValidBlockHeight: 100,
        nowMs: clock.now,
        sleep: clock.sleep,
        maxWaitMs: 60_000,
      });
      // Expiry IS proven (height 101 > 100), but a present transaction without
      // execution metadata proves neither execution nor non-execution.
      expect(outcome.status).toBe("unknown");
      if (outcome.status === "unknown") {
        expect(outcome.lastError).toBe("transaction metadata unavailable");
      }
    }
  });

  it("reports an unresolved transaction as unknown when expiry is unproven", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
      transaction: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      // No lastValidBlockHeight and no height probe: expiry can never be proven.
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("unknown");
    if (outcome.status === "unknown") {
      expect(outcome.blockHeight).toBeNull();
      expect(outcome.signature).toBe(SIGNATURE);
    }
  });

  it("treats a failed or in-validity height probe as unknown, never expired", async () => {
    const clock = fakeClock();
    const noHeightPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
    };
    const unknown = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort: noHeightPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 4_000,
    });
    expect(unknown.status).toBe("unknown");

    const throwingPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
      blockHeight: async () => {
        throw new Error("height rpc down");
      },
    };
    const failedProbe = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort: throwingPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 4_000,
    });
    expect(failedProbe.status).toBe("unknown");

    const withinValidity: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
      blockHeight: async () => 90,
    };
    const stillValid = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort: withinValidity,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 4_000,
    });
    expect(stillValid.status).toBe("unknown");
    if (stillValid.status === "unknown") expect(stillValid.blockHeight).toBe(90);
  });

  it("keeps a previously proven expiry expired when the final probe fails", async () => {
    const clock = fakeClock();
    let heightCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
      blockHeight: async () => {
        heightCalls += 1;
        if (heightCalls === 1) return 101;
        throw new Error("height rpc down");
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("expired");
    expect(heightCalls).toBeGreaterThanOrEqual(2);
  });

  it("never fabricates failure from an unavailable final status read", async () => {
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        // The loop reads succeed with "not found"; the final read is unavailable.
        if (statusCalls >= 2) throw new Error("status rpc down");
        return null;
      },
      blockHeight: async () => 101,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("unknown");
  });

  it("never fabricates failure from an unavailable final transaction read", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => null,
      blockHeight: async () => 101,
      transaction: async () => {
        throw new Error("transaction rpc down");
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("unknown");
  });

  it("runs the authoritative reads AFTER the expiry probe, so a late landing wins", async () => {
    const clock = fakeClock();
    let heightCalls = 0;
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        // Still invisible during the loop; visible once the final probe ran.
        return heightCalls >= 2 ? confirmed() : null;
      },
      blockHeight: async () => {
        heightCalls += 1;
        return heightCalls === 1 ? 90 : 101;
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      lastValidBlockHeight: 100,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 4_000,
    });
    expect(outcome.status).toBe("landed");
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  it("marks a non-null empty-string execution error as failed", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => confirmed({ err: "" }),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") expect(outcome.error).toBe("transaction failed");
  });

  it("accepts the legacy finalized status shape (no confirmationStatus, null confirmations)", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () =>
        confirmed({ confirmationStatus: undefined, confirmations: null }),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome.status).toBe("landed");
  });

  it("bounds the post-ceiling probes with one shared budget", async () => {
    // Regression: each post-ceiling read (height, status, transaction) got the
    // full per-read timeout independently, so an outage could keep the helper
    // pending ~3× a read budget past the wait ceiling.
    const clock = fakeClock();
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () => {
        statusCalls += 1;
        return null;
      },
      blockHeight: async () => 90,
      // Never resolves: only the shared budget can end the wait.
      transaction: () => new Promise(() => {}),
    };
    const startedAt = Date.now();
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 4_000,
      lastValidBlockHeight: 100,
      finalCheckBudgetMs: 25,
    });
    const wallMs = Date.now() - startedAt;
    expect(outcome.status).toBe("unknown");
    expect(wallMs).toBeLessThan(1_000);
    // The status read STILL ran (a bounded read is unknown evidence, never
    // skipped proof of non-execution).
    expect(statusCalls).toBeGreaterThanOrEqual(2);
  });

  it("reports an on-chain execution error as failed, with the decoded error", async () => {
    const clock = fakeClock();
    const sendPort: TxLandingPort = {
      send: async () => SIGNATURE,
      signatureStatus: async () =>
        confirmed({
          err: { InstructionError: [0, { Custom: 1 }] },
        }),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      nowMs: clock.now,
      sleep: clock.sleep,
    });
    expect(outcome.status).toBe("failed");
    if (outcome.status === "failed") {
      expect(outcome.error).toContain("InstructionError");
      expect(outcome.slot).toBe(42);
    }
  });

  it("falls back to the read pool when the dedicated send RPC fails", async () => {
    const clock = fakeClock();
    const sentViaRead: Uint8Array[] = [];
    const readPort: TxLandingPort = {
      send: async (serialized) => {
        sentViaRead.push(serialized);
        return SIGNATURE;
      },
      signatureStatus: async () => confirmed(),
    };
    const sendPort: TxLandingPort = {
      send: failingSend("dedicated send rpc refused"),
      signatureStatus: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      readPort,
      nowMs: clock.now,
      sleep: clock.sleep,
    });
    expect(outcome.status).toBe("landed");
    expect(outcome.sendAttempts).toBe(2);
    expect(sentViaRead).toHaveLength(1);
  });

  it("recognizes already-processed variants and error text shapes", () => {
    expect(isAlreadyProcessedError("This transaction has already been processed")).toBe(true);
    expect(isAlreadyProcessedError("already processed")).toBe(true);
    expect(isAlreadyProcessedError("blockhash not found")).toBe(false);
    expect(landingErrorText(null)).toBeNull();
    expect(landingErrorText("boom")).toBe("boom");
    expect(landingErrorText({ Custom: 7 })).toContain("Custom");
  });
});

describe("already-submitted start", () => {
  it("reads status before touching the submission endpoint", async () => {
    // Regression (discussion r4989862881): the adapter called the monitor after
    // its original send returned a signature, so the monitor re-sent first and a
    // stalled submission endpoint delayed a confirmation the read could serve.
    const clock = fakeClock();
    const sends: Uint8Array[] = [];
    const sendPort: TxLandingPort = {
      send: async (serialized) => {
        sends.push(serialized);
        return SIGNATURE;
      },
      signatureStatus: async () => confirmed(),
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      alreadySubmitted: true,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 10_000,
    });
    expect(outcome).toMatchObject({ status: "landed", via: "status", sendAttempts: 0 });
    expect(sends).toHaveLength(0);
  });

  it("re-sends the same bytes only once the interval is due and the outcome is provisional", async () => {
    const clock = fakeClock();
    const sends: Uint8Array[] = [];
    let statusCalls = 0;
    const sendPort: TxLandingPort = {
      send: async (serialized) => {
        sends.push(serialized);
        return SIGNATURE;
      },
      signatureStatus: async () => {
        statusCalls += 1;
        if (statusCalls < 3) {
          return confirmed({ confirmationStatus: "processed", confirmations: 0 });
        }
        return confirmed();
      },
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      alreadySubmitted: true,
      rebroadcastIntervalMs: 2_000,
      pollIntervalMs: 2_000,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 60_000,
    });
    expect(outcome.status).toBe("landed");
    // First loop read happens BEFORE any send; the rebroadcast at 2s follows it.
    expect(statusCalls).toBeGreaterThanOrEqual(3);
    expect(sends.length).toBeGreaterThanOrEqual(1);
    expect(sends.every((bytes) => bytes === BYTES)).toBe(true);
  });
});

describe("payload-scoped send refusal", () => {
  it("withholds the read pool when an ambiguous outcome carries a refusal", async () => {
    // Regression (discussion r4990206886): a combined ambiguity+refusal was
    // failover-eligible, so the monitor handed the refused bytes to the read
    // pool. The outcome must stay UNRESOLVED while the read pool is withheld.
    const clock = fakeClock();
    const readSends: Uint8Array[] = [];
    const sendPort: TxLandingPort = {
      send: async () => {
        throw new TxSendAmbiguityError({
          message:
            "an earlier send attempt may have forwarded the bytes (socket hang up); the final error does not prove non-submission",
          cause: new Error("Transaction simulation failed: custom program error 0x1"),
          readPoolWithheld: true,
        });
      },
      signatureStatus: async () => null,
    };
    const readPort: TxLandingPort = {
      send: async (serialized) => {
        readSends.push(serialized);
        return SIGNATURE;
      },
      signatureStatus: async () => null,
    };
    const outcome = await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      readPort,
      rebroadcastIntervalMs: 1_000,
      pollIntervalMs: 1_000,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 5_000,
    });
    expect(readSends).toHaveLength(0);
    expect(outcome.status).toBe("unknown");
  });

  it("keeps the read pool unreachable after an earlier refusal", async () => {
    // Regression (discussion r4989862951): the refusal only guarded the attempt
    // that observed it. A later rebroadcast with a transport-eligible error
    // could hand the SAME signed bytes to the read pool.
    const clock = fakeClock();
    let dedicatedCalls = 0;
    const dedicatedOptions: TxLandingSendOptions[] = [];
    const readSends: Uint8Array[] = [];
    const sendPort: TxLandingPort = {
      send: async (_serialized, sendOptions) => {
        dedicatedCalls += 1;
        dedicatedOptions.push(sendOptions);
        if (dedicatedCalls === 1) throw new TxSendRefusedError("block engine refused the payload");
        throw new Error("socket hang up");
      },
      signatureStatus: async () => null,
      blockHeight: async () => 90,
    };
    const readPort: TxLandingPort = {
      send: async (serialized) => {
        readSends.push(serialized);
        return SIGNATURE;
      },
      signatureStatus: async () => null,
    };
    await sendAndConfirmWithRebroadcast({
      serialized: BYTES,
      signature: SIGNATURE,
      sendPort,
      readPort,
      rebroadcastIntervalMs: 1_000,
      pollIntervalMs: 1_000,
      nowMs: clock.now,
      sleep: clock.sleep,
      maxWaitMs: 8_000,
    });
    expect(dedicatedCalls).toBeGreaterThanOrEqual(2);
    expect(readSends).toHaveLength(0);
    // The refusal is PAYLOAD scope, and it also rides into the dedicated port's
    // send options: a port whose OWN internal failover reaches the read pool
    // (the adapter's dedicated send legs) must withhold it too
    // (r4990069352). Before the refusal the flag is still open.
    expect(dedicatedOptions[0]?.allowReadPoolFallback).toBe(true);
    expect(dedicatedOptions.slice(1).every((opts) => opts.allowReadPoolFallback === false)).toBe(
      true,
    );
  });
});

describe("HTTP confirmation verdicts", () => {
  it("settles only durable statuses", () => {
    expect(httpConfirmationVerdict(confirmed())).toEqual({ kind: "landed" });
    expect(httpConfirmationVerdict(confirmed({ confirmationStatus: "finalized" }))).toEqual({
      kind: "landed",
    });
    expect(
      httpConfirmationVerdict(confirmed({ confirmationStatus: undefined, confirmations: null })),
    ).toEqual({ kind: "landed" });
    expect(httpConfirmationVerdict(null)).toEqual({ kind: "not_found" });
    expect(httpConfirmationVerdict(undefined)).toEqual({ kind: "not_found" });
  });

  it("keeps processed-level outcomes provisional, including errors", () => {
    // Regression (discussions r4989862884/r4989862887): the non-rebroadcast
    // poller returned a processed-level err as a definite failure and treated
    // an error-free processed status as safely expirable. A fork can skip that
    // bank, so both are provisional.
    expect(
      httpConfirmationVerdict(confirmed({ confirmationStatus: "processed", confirmations: 0 })),
    ).toEqual({ kind: "provisional" });
    expect(
      httpConfirmationVerdict(
        confirmed({
          confirmationStatus: "processed",
          confirmations: 0,
          err: { InstructionError: [0, { Custom: 1 }] },
        }),
      ),
    ).toEqual({ kind: "provisional" });
  });

  it("reports a durable execution error as definite", () => {
    expect(
      httpConfirmationVerdict(confirmed({ err: { InstructionError: [0, { Custom: 7 }] } })),
    ).toEqual({ kind: "failed", error: { InstructionError: [0, { Custom: 7 }] } });
  });

  it("only treats blockhash expiry as conclusive without provisional evidence", () => {
    expect(blockhashExpiryIsConclusive(false)).toBe(true);
    expect(blockhashExpiryIsConclusive(true)).toBe(false);
  });
});
