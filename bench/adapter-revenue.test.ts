import { describe, it, expect } from "vitest";
import { calculateRevenueShare } from "../engine/adapter-service.js";

describe("calculateRevenueShare", () => {
  const FEE_WALLET = "FeeWallet1111111111111111111111111111111111";
  const OPERATOR_WALLET = "OperatorWallet111111111111111111111111111111";

  it("returns zero fees when platformFeeRate is undefined", () => {
    const result = calculateRevenueShare(
      1000,
      2000,
      undefined,
      true,
      50,
      FEE_WALLET,
      OPERATOR_WALLET,
    );
    expect(result.platformFeeX).toBe(0);
    expect(result.platformFeeY).toBe(0);
    expect(result.netFeeX).toBe(1000);
    expect(result.netFeeY).toBe(2000);
    expect(result.operatorFeeX).toBe(0);
    expect(result.operatorFeeY).toBe(0);
    expect(result.amountToTransferX).toBe(0);
    expect(result.amountToTransferY).toBe(0);
    expect(result.isCircular).toBe(false);
  });

  it("calculates platform fee correctly at 10% rate", () => {
    const result = calculateRevenueShare(1000, 2000, 0.1, false, 50, FEE_WALLET, OPERATOR_WALLET);
    expect(result.platformFeeX).toBe(100);
    expect(result.platformFeeY).toBe(200);
    expect(result.netFeeX).toBe(900);
    expect(result.netFeeY).toBe(1800);
    expect(result.operatorFeeX).toBe(0);
    expect(result.operatorFeeY).toBe(0);
    expect(result.amountToTransferX).toBe(100);
    expect(result.amountToTransferY).toBe(200);
    expect(result.isCircular).toBe(false);
  });

  it("calculates revenue share at 50% operator split", () => {
    const result = calculateRevenueShare(1000, 2000, 0.1, true, 50, FEE_WALLET, OPERATOR_WALLET);
    expect(result.platformFeeX).toBe(100);
    expect(result.platformFeeY).toBe(200);
    expect(result.operatorFeeX).toBe(50);
    expect(result.operatorFeeY).toBe(100);
    expect(result.netFeeX).toBe(900);
    expect(result.netFeeY).toBe(1800);
    expect(result.amountToTransferX).toBe(50);
    expect(result.amountToTransferY).toBe(100);
  });

  it("handles circular wallet (operator === fee wallet)", () => {
    const result = calculateRevenueShare(
      1000,
      2000,
      0.1,
      true,
      50,
      OPERATOR_WALLET,
      OPERATOR_WALLET,
    );
    expect(result.isCircular).toBe(true);
    expect(result.amountToTransferX).toBe(0);
    expect(result.amountToTransferY).toBe(0);
    expect(result.platformFeeX).toBe(100);
    expect(result.platformFeeY).toBe(200);
  });

  it("handles null fee wallet", () => {
    const result = calculateRevenueShare(1000, 2000, 0.1, true, 50, null, OPERATOR_WALLET);
    expect(result.isCircular).toBe(false);
    expect(result.amountToTransferX).toBe(0);
    expect(result.amountToTransferY).toBe(0);
  });
});
