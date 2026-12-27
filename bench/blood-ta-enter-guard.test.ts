import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { BLOOD_KERNEL_WORKER_FLAG, BloodKernelWorker } from "../engine/blood-kernels-worker.js";
import { evaluateTaEnterBlocked } from "../engine/cycle/blood-ta-enter-guard.js";
import { isTaEnterBlocked, type TaSignal } from "../engine/ta-signals.js";

function signalOf(extendedTop: boolean, brokenSupport: boolean): TaSignal {
  return {
    percentB: extendedTop ? 1.2 : 0.4,
    supertrendDirection: extendedTop ? "down" : "up",
    supportPrice: brokenSupport ? null : 100,
    brokenSupport,
    atSupport: false,
    athProximity: 0.8,
    extendedTop,
  };
}

interface Fixture {
  readonly name: string;
  readonly enabled: boolean;
  readonly signal: TaSignal | null;
}

const FIXTURES: ReadonlyArray<Fixture> = [
  { name: "disabled-known-extended", enabled: false, signal: signalOf(true, false) },
  { name: "disabled-null", enabled: false, signal: null },
  { name: "calm", enabled: true, signal: signalOf(false, false) },
  { name: "extended-top", enabled: true, signal: signalOf(true, false) },
  { name: "broken-support", enabled: true, signal: signalOf(false, true) },
  { name: "extended-top-and-broken", enabled: true, signal: signalOf(true, true) },
  { name: "unknown-signal", enabled: true, signal: null },
];

class RequestFailingWorker extends BloodKernelWorker {
  override request(): Promise<string> {
    return Promise.reject(new Error("simulated worker failure"));
  }
}

describe("Blood TA enter guard wiring", () => {
  it("matches the TypeScript predicate with the flag off and never touches the worker", async () => {
    const worker = new RequestFailingWorker({ binary: null });
    for (const fixture of FIXTURES) {
      const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
        worker,
        env: {},
      });
      expect(result, fixture.name).toBe(isTaEnterBlocked(fixture.enabled, fixture.signal));
      expect(worker.isRunning, fixture.name).toBe(false);
      expect(worker.activePid, fixture.name).toBeNull();
    }
  });

  it("falls back to the TypeScript predicate when the worker errors", async () => {
    const worker = new RequestFailingWorker({ binary: null });
    const env = { [BLOOD_KERNEL_WORKER_FLAG]: "1" };
    for (const fixture of FIXTURES) {
      const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, {
        worker,
        env,
      });
      expect(result, fixture.name).toBe(isTaEnterBlocked(fixture.enabled, fixture.signal));
    }
  });

  it("falls back when no Blood binary is available", async () => {
    const env = {
      [BLOOD_KERNEL_WORKER_FLAG]: "true",
      PRISM_BLOOD_BIN: join(tmpdir(), "definitely-missing-blind-ta-bin"),
    };
    for (const fixture of FIXTURES) {
      const result = await evaluateTaEnterBlocked(fixture.enabled, fixture.signal, { env });
      expect(result, fixture.name).toBe(isTaEnterBlocked(fixture.enabled, fixture.signal));
    }
  });
});
