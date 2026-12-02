import { describe, expect, it } from "vitest";
import { mapHeliusEnhancedHost, resolveHeliusEnhancedHost } from "../engine/helius-host.js";

describe("Helius enhanced host", () => {
  it("maps RPC hosts to enhanced API hosts per network", () => {
    expect(mapHeliusEnhancedHost("mainnet.helius-rpc.com")).toBe("api-mainnet.helius-rpc.com");
    expect(mapHeliusEnhancedHost("devnet.helius-rpc.com")).toBe("api-devnet.helius-rpc.com");
    expect(mapHeliusEnhancedHost("api-mainnet.helius-rpc.com")).toBe("api-mainnet.helius-rpc.com");
  });

  it("accepts only Helius RPC URLs", () => {
    expect(resolveHeliusEnhancedHost("https://mainnet.helius-rpc.com/?api-key=secret")).toBe(
      "api-mainnet.helius-rpc.com",
    );
    expect(resolveHeliusEnhancedHost("https://api.mainnet-beta.solana.com")).toBeNull();
    expect(resolveHeliusEnhancedHost("not a url")).toBeNull();
  });
});
