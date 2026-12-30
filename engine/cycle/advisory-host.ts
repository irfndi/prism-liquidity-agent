/**
 * Optional advisory host (`#889`): the single seam the engine runtime calls
 * into for shadow/advisory plugins. The default-off path holds `null` and
 * never imports a plugin implementation — the loader below only reaches a
 * plugin module through a dynamic import taken when the plugin is enabled.
 */
import * as Effect from "effect/Effect";
import type { AppConfig } from "../config-service.js";
import type { AdvisoryHost } from "./live-program-types.js";

/** Default-off configuration check shared by the loader. */
function advisoryPluginsEnabled(config: AppConfig): boolean {
  return config.systemOneEnabled === true;
}

/**
 * Load the advisory host for this engine boot. With the plugin off (the
 * default) this returns `null` synchronously and imports nothing; only an
 * enabled configuration reaches the dynamic import of the plugin module.
 */
export function loadAdvisoryHost(config: AppConfig): Effect.Effect<AdvisoryHost | null, never> {
  if (!advisoryPluginsEnabled(config)) return Effect.succeed(null);
  return Effect.tryPromise(async () => {
    const plugin = await import("./systemone-plugin.js");
    return plugin.createSystemOneAdvisoryHost();
  }).pipe(Effect.catch(() => Effect.succeed(null)));
}
