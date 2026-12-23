import { describe, it, expect } from "vitest";
import {
  AdapterError,
  errorDetailText,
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

  it("survives a self-referential cause chain", () => {
    const selfReferential = {
      cause: { message: "cyclic", cause: undefined },
      message: "outer",
    };
    expect(underlyingErrorMessage(selfReferential)).toBe('{"message":"cyclic"}');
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
});
