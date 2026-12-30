import { describe, it, expect } from "vitest";
import {
  AdapterError,
  SwapValidationError,
  errorDetailText,
  isTransientSimulationError,
  programLogTail,
  underlyingErrorMessage,
} from "../engine/errors.js";

describe("errorDetailText", () => {
  it("keeps an Error message", () => {
    expect(errorDetailText(new Error("boom"))).toBe("boom");
  });

  it("renders a Solana instruction error structurally instead of [object Object]", () => {
    const detail = errorDetailText({ InstructionError: [3, { Custom: 6001 }] });
    expect(detail).toBe('{"InstructionError":[3,{"Custom":6001}]}');
    expect(detail).not.toContain("[object Object]");
  });

  it("bound the structural detail length", () => {
    const detail = errorDetailText({ blob: "x".repeat(2_000) });
    expect(detail).not.toBeNull();
    expect(detail?.length).toBeLessThanOrEqual(401);
  });

  it("returns null for an empty message and for nullish values", () => {
    expect(errorDetailText(new Error(""))).toBeNull();
    expect(errorDetailText(null)).toBeNull();
    expect(errorDetailText(undefined)).toBeNull();
  });
});

describe("underlyingErrorMessage", () => {
  it("prefers the deepest Error message in the cause chain", () => {
    const inner = new Error("Gateway 1008: websocket closed");
    const outer = new Error("wrapper", { cause: inner });
    expect(underlyingErrorMessage(outer)).toBe("Gateway 1008: websocket closed");
  });

  it("renders a plain-object cause structurally (the rebalance [object Object] bug)", () => {
    const failure = new AdapterError({
      message: "Failed to atomically rebalance position",
      cause: { InstructionError: [2, { Custom: 6003 }] },
    });
    const message = underlyingErrorMessage(failure);
    expect(message).toContain('{"InstructionError":[2,{"Custom":6003}]}');
    expect(message).not.toContain("[object Object]");
  });

  it("renders a bare plain object", () => {
    expect(underlyingErrorMessage({ RpcError: "blockhash not found" })).toBe(
      '{"RpcError":"blockhash not found"}',
    );
  });

  it("survives a real self-referential cause chain", () => {
    interface CyclicFailure {
      message: string;
      cause?: CyclicFailure;
    }
    const cyclic: CyclicFailure = { message: "cyclic" };
    cyclic.cause = cyclic;
    expect(underlyingErrorMessage(cyclic)).toBe("cyclic");
  });

  it("keeps a finite chain's deepest detail", () => {
    const leaf = { message: "leaf", cause: undefined };
    expect(underlyingErrorMessage({ message: "outer", cause: leaf })).toBe('{"message":"leaf"}');
  });

  it("keeps an enriched message and appends a deeper structural cause", () => {
    const validation = Object.assign(new Error("Swap simulation failed; logs: Program log: boom"), {
      cause: { InstructionError: [3, { Custom: 6001 }] },
    });
    const wrapped = Object.assign(new Error("swapToken failed"), { cause: validation });
    const text = underlyingErrorMessage(wrapped);
    expect(text).toContain("Swap simulation failed; logs: Program log: boom");
    expect(text).toContain('cause: {"InstructionError":[3,{"Custom":6001}]}');
    expect(text).not.toContain("[object Object]");
  });

  it("never lets an empty cause replace a descriptive message", () => {
    expect(underlyingErrorMessage(new Error("could not decode pool account", { cause: {} }))).toBe(
      "could not decode pool account",
    );
  });

  it("carries a primitive cause instead of dropping it", () => {
    expect(underlyingErrorMessage(new Error("outer", { cause: "RPC 429 slow down" }))).toBe(
      "outer; cause: RPC 429 slow down",
    );
  });

  it("serializes bigint-bearing failure objects", () => {
    expect(errorDetailText({ amounts: [1n, 2n] })).toBe('{"amounts":["1","2"]}');
  });
});

describe("programLogTail", () => {
  it("returns the last meaningful program log lines", () => {
    const logs = [
      "Program 11111111111111111111111111111111 invoke [1]",
      "Program log: AnchorError: SlippageToleranceExceeded",
      "Program 11111111111111111111111111111111 failed: custom program error: 0x1774",
      "Program 11111111111111111111111111111111 consumed 12000 of 200000 compute units",
    ];
    const tail = programLogTail(logs, 2);
    expect(tail).toBe(
      "Program log: AnchorError: SlippageToleranceExceeded / Program 11111111111111111111111111111111 failed: custom program error: 0x1774",
    );
  });

  it("returns null when there is nothing to show", () => {
    expect(programLogTail([])).toBeNull();
    expect(programLogTail(null)).toBeNull();
    expect(programLogTail(["   "])).toBeNull();
  });

  it("never throws on non-string RPC log entries", () => {
    type MalformedLogEntry = { readonly code: number } | number | null | string;
    const entries: ReadonlyArray<MalformedLogEntry> = [
      { code: 6001 },
      42,
      null,
      "Program log: real",
    ];
    // SAFETY: RPC log arrays are untrusted at the adapter boundary; this fixture
    // feeds non-string entries on purpose and the helper must tolerate them.
    const malformed = entries as ReadonlyArray<string>;
    expect(() => programLogTail(malformed)).not.toThrow();
    expect(programLogTail(malformed)).toContain("real");
  });

  it("bounds one unbounded log line", () => {
    const tail = programLogTail([`Program log: ${"A".repeat(5_000)}`]);
    expect(tail).not.toBeNull();
    expect((tail ?? "").length).toBeLessThanOrEqual(201);
  });
});

describe("isTransientSimulationError", () => {
  const JUPITER_V6 = "JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4";
  const simulationFailure = (message: string, cause?: unknown): SwapValidationError => {
    if (cause === undefined) {
      return new SwapValidationError({ stage: "simulate", reason: "simulation_failed", message });
    }
    return new SwapValidationError({
      stage: "simulate",
      reason: "simulation_failed",
      message,
      cause,
    });
  };

  it("classifies a Jupiter v6 0x1771 slippage simulation failure as transient", () => {
    const receipt = simulationFailure(
      `Swap simulation failed: {"InstructionError":[3,{"Custom":6001}]}; logs: Program ${JUPITER_V6} failed: custom program error: 0x1771`,
      { InstructionError: [3, { Custom: 6001 }] },
    );
    expect(isTransientSimulationError(receipt)).toBe(true);
    expect(
      isTransientSimulationError(
        simulationFailure("Swap simulation failed: SlippageToleranceExceeded (0x1771)"),
      ),
    ).toBe(true);
    expect(
      isTransientSimulationError(
        new Error(
          `Swap simulation failed: ExceededSlippage; Program ${JUPITER_V6} failed: custom program error: 0x1771`,
        ),
      ),
    ).toBe(true);
  });

  it("classifies transient simulation RPC state errors as transient", () => {
    expect(isTransientSimulationError(new Error("BlockhashNotFound"))).toBe(true);
    expect(
      isTransientSimulationError(new Error("Transaction simulation failed: Blockhash not found")),
    ).toBe(true);
    expect(isTransientSimulationError(new Error("Node is behind by 42 slots"))).toBe(true);
    expect(
      isTransientSimulationError(
        new Error("An error occurred in Effect.tryPromise", {
          cause: new Error("BlockhashNotFound"),
        }),
      ),
    ).toBe(true);
  });

  it("keeps deterministic simulation failures terminal (fail-closed)", () => {
    expect(
      isTransientSimulationError(
        simulationFailure(
          `Swap simulation failed: {"InstructionError":[3,{"Custom":6001}]}; logs: Program TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA failed: custom program error: 0x1771`,
        ),
      ),
    ).toBe(false);
    expect(
      isTransientSimulationError(
        simulationFailure(
          `Swap simulation failed: {"InstructionError":[3,{"Custom":6000}]}; logs: Program ${JUPITER_V6} failed: custom program error: 0x1770`,
        ),
      ),
    ).toBe(false);
    expect(
      isTransientSimulationError(
        simulationFailure(
          "Swap simulation failed: InsufficientFunds; logs: Program log: Error: insufficient funds",
        ),
      ),
    ).toBe(false);
    expect(
      isTransientSimulationError(
        simulationFailure(
          "Swap simulation inner instruction check failed: quoted output below minimum",
        ),
      ),
    ).toBe(false);
    expect(isTransientSimulationError(new Error("Swap simulation failed"))).toBe(false);
    expect(isTransientSimulationError(new Error("Jupiter quote failed: 429"))).toBe(false);
    expect(isTransientSimulationError(null)).toBe(false);
  });
});
