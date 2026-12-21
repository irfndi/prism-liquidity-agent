/** `prism config show` rendering and command wiring. */
import { Command } from "commander";
import { Effect } from "effect";
import {
  buildLayer,
  buildLayerMaps,
  buildShowRows,
  configMeta,
  entryCapShowWarning,
  fallenAngelShowWarning,
  layerMapsOf,
  provenanceLayers,
  type ShowRow,
} from "./config-layers.js";

type ShowMeta = ReturnType<typeof configMeta> & {
  readonly warnings: ReadonlyArray<string>;
};

function printShowJson(rows: ReadonlyArray<ShowRow>, meta: ShowMeta): void {
  const entries = rows.map((r) => {
    const entry = {
      value: r.display,
      source: r.source,
      shadowed: r.shadowed,
      known: r.known,
      default: r.defaultValue ?? null,
    };
    const withProvenance =
      r.provenance !== undefined ? Object.assign(entry, { provenance: r.provenance }) : entry;
    const pair: readonly [string, typeof withProvenance] = [r.key, withProvenance];
    return pair;
  });
  console.log(JSON.stringify({ _meta: meta, ...Object.fromEntries(entries) }, null, 2));
}

function showRowSuffix(row: ShowRow): string {
  const shadow = row.shadowed.length > 0 ? ` [shadows: ${row.shadowed.join(", ")}]` : "";
  const dflt = row.defaultValue !== undefined ? `  (default: ${row.defaultValue})` : "";
  const unknown = row.known ? "" : "  — not read by engine";
  const layers =
    row.provenance !== undefined
      ? `  [set in: ${provenanceLayers(row.provenance).join(", ") || "default"}]`
      : "";
  return `${dflt}${shadow}${layers}${unknown}`;
}

function printShowHuman(
  rows: ReadonlyArray<ShowRow>,
  meta: ShowMeta,
  warnings: ReadonlyArray<string>,
): void {
  // Raw layer values are shown (not ConfigLive-typed mappings) with their
  // source, shadowed layers, and engine default where known.
  console.log(`Config dir:  ${meta.configDir}`);
  console.log(`.env:        ${meta.envPath}`);
  console.log(`config.toml: ${meta.configTomlPath}`);
  console.log(`DB:          ${meta.dbPath}`);
  console.log(
    `Config ver:  v${meta.configVersion.detected} (expected v${meta.configVersion.expected}, ${meta.configVersion.state})`,
  );
  console.log("Precedence:  env > .env > config.toml > DB > defaults");
  if (meta.configVersion.warning !== null) console.log(`⚠️  ${meta.configVersion.warning}`);
  for (const warning of warnings) console.log(`⚠️  ${warning}`);
  if (rows.length === 0) {
    console.log("No config keys set in any layer (env/.env/config.toml/DB all empty).");
    return;
  }
  for (const r of rows) {
    const sourceLabel = r.source ?? "default";
    const shown = r.display ?? r.defaultValue ?? "<default>";
    console.log(`${r.key} = ${shown}  (from ${sourceLabel})${showRowSuffix(r)}`);
  }
}

export const showCommand = new Command("show")
  .description("Show effective config across env/.env/config.toml/DB layers (secrets redacted)")
  .option("--json", "JSON output")
  .option("--sources", "include per-layer provenance (env/.env/config.toml/DB/default)")
  .option("--key <KEY>", "only this key")
  .action((opts: { json?: boolean; sources?: boolean; key?: string }) => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
        const rows = buildShowRows(built, opts.key, opts.sources === true);
        const warnings = [
          fallenAngelShowWarning(layerMapsOf(built)),
          entryCapShowWarning(layerMapsOf(built)),
        ].filter((warning): warning is string => warning !== null);
        const meta: ShowMeta = {
          ...configMeta(),
          warnings,
        };
        if (opts.json === true) printShowJson(rows, meta);
        else printShowHuman(rows, meta, warnings);
      }).pipe(Effect.provide(buildLayer())),
    ).catch((err) => {
      console.error(`Failed to show config: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    });
  });
