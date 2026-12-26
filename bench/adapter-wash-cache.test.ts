/**
 * BR5 wash-evidence TTL: getPoolWashEvidence must serve repeat calls from
 * the 30 min cache instead of refetching ~80-200 KB of Helius enhanced
 * transactions per launch-radar refresh.
 */
import { describe, expect, it, vi, afterEach } from "vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { AdapterService } from "../engine/services.js";
import { AdapterLive } from "../engine/adapter-service.js";
import { ConfigService } from "../engine/config-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { DbLive } from "../engine/db-service.js";
import { defaultAppConfig, mockFetch } from "./helpers.js";

function buildAdapterLayer(): Layer.Layer<AdapterService, never, never> {
  const configLayer = Layer.succeed(
    ConfigService,
    defaultAppConfig({
      solanaRpcUrl: "https://mainnet.helius-rpc.com/?api-key=test",
      solanaRpcFallbackUrl: "",
      sqliteDbPath: ":memory:",
      autoUpdate: false,
      launchWashForensicsEnabled: true,
      heliusApiKey: "test-key",
    }),
  );
  const auditLayer = Layer.provide(AuditLive, DbLive(":memory:"));
  const withDeps = Layer.provide(
    AdapterLive,
    Layer.merge(configLayer, Layer.merge(auditLayer, DbLive(":memory:"))),
  );
  // SAFETY: This test fixture is constructed to satisfy the asserted service/domain contract and is exercised by the surrounding test.
  return withDeps as Layer.Layer<AdapterService, never, never>;
}

const TX_ROWS = Array.from({ length: 12 }, (_v, i) => ({
  feePayer: `Wallet${i}1111111111111111111111111111111111`.slice(0, 44),
  timestamp: 1_700_000_000 + i * 60,
  fee: 5000,
  type: "SWAP",
  source: "METEORA",
  err: null,
}));

describe("wash evidence TTL cache (BR5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("second call within TTL serves from cache (one fetch total)", async () => {
    let fetchCount = 0;
    const restore = mockFetch(async () => {
      fetchCount += 1;
      return new Response(JSON.stringify(TX_ROWS), { status: 200 });
    });

    try {
      const layer = buildAdapterLayer();
      const program = Effect.gen(function* () {
        const adapter = yield* AdapterService;
        if (adapter.getPoolWashEvidence === undefined) throw new Error("wash evidence unsupported");
        const first = yield* adapter.getPoolWashEvidence("PoolWashBR5");
        const second = yield* adapter.getPoolWashEvidence("PoolWashBR5");
        return { first, second };
      });
      const { first, second } = await Effect.runPromise(Effect.provide(program, layer));

      expect(first).not.toBeNull();
      expect(second).toBe(first);
      expect(fetchCount).toBe(1);
    } finally {
      restore();
    }
  });
});
