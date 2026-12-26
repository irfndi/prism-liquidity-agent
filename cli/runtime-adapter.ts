import * as Layer from "effect/Layer";
import { AdapterLive } from "../engine/adapter-service.js";
import { AuditLive } from "../engine/audit-service.js";
import { ConfigLive, ConfigService } from "../engine/config-service.js";
import { DbLive } from "../engine/db-service.js";
import { AdapterService, AuditService, DbService } from "../engine/services.js";
import { resolveCliDbPath } from "./runtime.js";

/**
 * Adapter-bearing CLI layer plumbing, deliberately kept OUT of `cli/runtime.ts`.
 *
 * `AdapterLive` statically imports the Solana SDK graph (`@coral-xyz/anchor`,
 * `@solana/web3.js`), which costs ~250 ms and ~45 MB RSS to evaluate
 * (`@meteora-ag/dlmm` itself loads on first use via `engine/lazy-dlmm.ts`). `cli/runtime.ts` is imported by every command group, so keeping
 * these builders there charged that graph to commands that never touch a pool
 * (`proposals`, `mcp`, `feedback`, `resume`, `config`, `status --offline`, …).
 *
 * Commands that are live reads by design (`portfolio`, `report`, `close`)
 * import this module statically. `status` awaits it at run time, together with
 * the `cli/portfolio.ts` wallet readers, so registering the status group for
 * `--help` stays off the adapter graph. STATUS IS NOT SDK-FREE: its wallet
 * pubkey display line goes through `cli/wallet.ts`, which statically imports
 * `@solana/web3.js`'s `Keypair` (~70 ms). That exemption is recorded in
 * `SDK_FREE_ROOTS` (`scripts/check-import-boundaries.ts`), which fails on a
 * static chain from any guarded root into its forbidden packages; the negative
 * controls live in `bench/import-boundaries.test.ts`.
 */

/** DB + Config + Adapter layer (portfolio / close / explorer-style reads). */
export function buildCliPortfolioLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<DbService | ConfigService | AdapterService, Error, never> {
  const dbLayer = DbLive(dbPath);
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, dbLayer));
  return Layer.mergeAll(dbLayer, ConfigLive, adapterLayer);
}

/** DB + Config + Audit + Adapter layer (status with live wallet reads). */
export function buildCliStatusCoreLayer(
  dbPath: string = resolveCliDbPath(),
): Layer.Layer<DbService | ConfigService | AuditService | AdapterService, Error, never> {
  const dbLayer = DbLive(dbPath);
  const auditLayer = Layer.provide(AuditLive, dbLayer);
  const adapterLayer = Layer.provide(AdapterLive, Layer.merge(ConfigLive, dbLayer));
  return Layer.mergeAll(dbLayer, auditLayer, ConfigLive, adapterLayer);
}
