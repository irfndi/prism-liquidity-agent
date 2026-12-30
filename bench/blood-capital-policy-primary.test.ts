// Blood-primary AX-CAP derived capital policy integer kernel:
// float-edge projection, refusal/binding code preservation, worker dispatch,
// and the worker-absent fallback to the TypeScript integer oracle.
import { describe, expect, it } from "vitest";
import {
  BloodKernelWorker,
  type BloodKernelWorkerOptions,
} from "../engine/blood-kernels-worker.js";
import {
  capitalPolicyFromInteger,
  capitalPolicyIntegerInput,
  deriveCapitalPolicy,
  type CapitalPolicyInput,
} from "../engine/capital-policy.js";
import { deriveCapitalPolicyKernel } from "../engine/capital-policy-kernels.js";
import {
  deriveCapitalPolicyInteger,
  type CapitalPolicyIntegerResult,
} from "../engine/capital-policy-integer.js";
import type { JsonValue } from "../engine/types.js";

const OVERHEAD = {
  rentUsd: 9,
  entryTxUsd: 10,
  wrapUsd: 10,
  prepSlippagePct: 0.005,
};

function basePolicy(overrides: Partial<CapitalPolicyInput> = {}): CapitalPolicyInput {
  return {
    enabled: true,
    equityUsd: 5_000,
    perPositionPct: 0.25,
    deployedPct: 0.8,
    overhead: OVERHEAD,
    overheadMultiple: 2,
    staticMinTicketUsd: 10,
    staticTicketCeilingUsd: 500,
    staticMaxPositions: 12,
    ...overrides,
  };
}

type KernelRowValues = {
  readonly name?: string;
  readonly status?: 0 | 1 | 2;
  readonly binding?: 0 | 1 | 2 | 3;
  readonly refusal?: number;
  readonly min_ticket_floor_micro?: number;
  readonly ticket_micro?: number;
  readonly deployed_ceiling_micro?: number;
  readonly max_positions?: number;
};

function kernelRow(overrides: KernelRowValues = {}): string {
  return JSON.stringify([
    {
      name: "policy",
      status: 1,
      binding: 2,
      refusal: 0,
      min_ticket_floor_micro: 58_291_458,
      ticket_micro: 58_291_458,
      deployed_ceiling_micro: 4_000_000_000,
      max_positions: 12,
      ...overrides,
    },
  ]);
}

class StubWorker extends BloodKernelWorker {
  readonly seenFamilies: string[] = [];

  constructor(
    private readonly responder: (family: string, args: JsonValue) => string,
    options: BloodKernelWorkerOptions = { binary: null },
  ) {
    super(options);
  }

  override request(family: string, args: JsonValue): Promise<string> {
    this.seenFamilies.push(family);
    return Promise.resolve(this.responder(family, args));
  }
}

describe("capital-policy float-edge projection", () => {
  it("projects a derived policy onto the integer micro-USD / bps grid", () => {
    const policy = deriveCapitalPolicy(basePolicy());
    expect(policy.status).toBe("derived");
    const input = capitalPolicyIntegerInput(basePolicy(), policy);
    expect(input).not.toBeNull();
    expect(input?.equityMicro).toBe(5_000_000_000n);
    expect(input?.perPositionBps).toBe(2_500n);
    expect(input?.deployedBps).toBe(8_000n);
    expect(input?.fixedOverheadMicro).toBe(29_000_000n);
    expect(input?.overheadMultipleBps).toBe(20_000n);
    expect(input?.prepSlippageBps).toBe(50n);
    const integer = deriveCapitalPolicyInteger(input!);
    expect(integer.status).toBe("derived");
    expect(integer.minTicketFloorMicro).toBe(58_291_458n);
  });

  it("returns null for off and refused policies", () => {
    const off = deriveCapitalPolicy(basePolicy({ enabled: false }));
    expect(capitalPolicyIntegerInput(basePolicy({ enabled: false }), off)).toBeNull();
    const refused = deriveCapitalPolicy(basePolicy({ equityUsd: 0 }));
    expect(refused.status).toBe("refused");
    expect(capitalPolicyIntegerInput(basePolicy({ equityUsd: 0 }), refused)).toBeNull();
  });

  it("returns null when a percentage is off the basis-point grid", () => {
    const input = basePolicy({ perPositionPct: 0.12345 });
    const policy = deriveCapitalPolicy(input);
    expect(policy.status).toBe("derived");
    expect(capitalPolicyIntegerInput(input, policy)).toBeNull();
  });

  it("keeps the synchronous float derivation byte-identical", () => {
    // Legacy profiles keep the exact float arithmetic: the derived floor is
    // still (29 x 2) / 0.995, not the integer-quantized micro-USD value.
    const policy = deriveCapitalPolicy(basePolicy({ equityUsd: 100 }));
    expect(policy.status).toBe("derived");
    expect(policy.minTicketUsd).toBeCloseTo((29 * 2) / 0.995, 9);
  });
});

describe("capitalPolicyFromInteger — contract preservation", () => {
  const derived = deriveCapitalPolicy(basePolicy());

  it("preserves derived status, binding name and kernel outputs", () => {
    const result: CapitalPolicyIntegerResult = {
      status: "derived",
      statusCode: 1,
      binding: "min-ticket-floor",
      bindingCode: 2,
      refusalCode: null,
      minTicketFloorMicro: 58_291_458n,
      ticketMicro: 58_291_458n,
      deployedCeilingMicro: 4_000_000_000n,
      maxPositions: 12n,
    };
    const policy = capitalPolicyFromInteger(derived, result);
    expect(policy.status).toBe("derived");
    expect(policy.binding).toBe("min-ticket-floor");
    expect(policy.refusalCode).toBeNull();
    expect(policy.minTicketUsd).toBeCloseTo(58.291458, 9);
    expect(policy.deployedCeilingUsd).toBe(4_000);
    expect(policy.maxPositions).toBe(12);
  });

  it("maps integer refusal codes back to the exact float refusal codes", () => {
    const ceiling = capitalPolicyFromInteger(derived, {
      status: "refused",
      statusCode: 2,
      binding: "none",
      bindingCode: 0,
      refusalCode: "ceiling-below-floor",
      minTicketFloorMicro: 0n,
      ticketMicro: 0n,
      deployedCeilingMicro: 0n,
      maxPositions: 0n,
    });
    expect(ceiling.status).toBe("refused");
    expect(ceiling.refusalCode).toBe("ticket-below-overhead-floor");
    expect(ceiling.binding).toBeNull();
    expect(ceiling.ticketUsd).toBeNull();

    const deployed = capitalPolicyFromInteger(derived, {
      status: "refused",
      statusCode: 2,
      binding: "none",
      bindingCode: 0,
      refusalCode: "deployed-below-ticket",
      minTicketFloorMicro: 0n,
      ticketMicro: 0n,
      deployedCeilingMicro: 0n,
      maxPositions: 0n,
    });
    expect(deployed.refusalCode).toBe("deployed-below-ticket");
    expect(deployed.status).toBe("refused");
  });
});

describe("deriveCapitalPolicyKernel — Blood primary dispatch", () => {
  it("dispatches the capital-policy family and maps the kernel result", async () => {
    const worker = new StubWorker(() => kernelRow());
    const policy = await deriveCapitalPolicyKernel(basePolicy(), { worker });
    expect(worker.seenFamilies).toEqual(["capital-policy"]);
    expect(policy.status).toBe("derived");
    expect(policy.binding).toBe("min-ticket-floor");
    expect(policy.ticketUsd).toBeCloseTo(58.291458, 9);
    expect(policy.maxPositions).toBe(12);
  });

  it("falls back to the TypeScript integer oracle when the worker fails", async () => {
    const worker = new StubWorker(() => {
      throw new Error("worker down");
    });
    const policy = await deriveCapitalPolicyKernel(basePolicy(), { worker });
    const expected = deriveCapitalPolicyInteger(
      capitalPolicyIntegerInput(basePolicy(), deriveCapitalPolicy(basePolicy()))!,
    );
    expect(policy.status).toBe("derived");
    expect(policy.binding).toBe("static-ticket-ceiling");
    expect(policy.minTicketUsd).toBe(Number(expected.minTicketFloorMicro) / 1_000_000);
  });

  it("falls back to the TypeScript integer oracle on a malformed response", async () => {
    const worker = new StubWorker(() => "not-json");
    const policy = await deriveCapitalPolicyKernel(basePolicy(), { worker });
    expect(policy.status).toBe("derived");
    expect(policy.minTicketUsd).toBeCloseTo(58.291458, 9);
  });

  it("returns off/refused policies unchanged without calling the worker", async () => {
    const worker = new StubWorker(() => kernelRow());
    const off = await deriveCapitalPolicyKernel(basePolicy({ enabled: false }), { worker });
    expect(off.status).toBe("off");
    const refused = await deriveCapitalPolicyKernel(basePolicy({ equityUsd: 0 }), { worker });
    expect(refused.status).toBe("refused");
    expect(refused.refusalCode).toBe("equity-unmeasured");
    expect(worker.seenFamilies).toEqual([]);
  });

  it("keeps the float result for off-grid operands", async () => {
    const worker = new StubWorker(() => kernelRow());
    const input = basePolicy({ perPositionPct: 0.12345 });
    const policy = await deriveCapitalPolicyKernel(input, { worker });
    expect(policy).toEqual(deriveCapitalPolicy(input));
    expect(worker.seenFamilies).toEqual([]);
  });
});
