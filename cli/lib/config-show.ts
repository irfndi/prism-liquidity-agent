/** `prism config show` rendering and command wiring. */
import { Command } from "commander";
import * as Effect from "effect/Effect";
import {
  buildLayer,
  buildLayerMaps,
  buildShowRows,
  configMeta,
  entryCapShowWarning,
  fallenAngelShowWarning,
  layerMapsOf,
  prismShadowWarnings,
  provenanceLayers,
  type DerivationProvenance,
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

function derivedDetailSuffix(derived: DerivationProvenance | null | undefined): string {
  if (derived === undefined || derived === null) return "";
  const inputs = Object.entries(derived.inputs)
    .map(([name, value]) => `${name}=${String(value)}`)
    .join(", ");
  const fallback = derived.fallback ? " (static fallback)" : "";
  return `  [derived: ${derived.rule} ${derived.formula}; ${inputs}${fallback}]`;
}

function provenanceSuffix(row: ShowRow): string {
  if (row.provenance === undefined) return "";
  const layers = `  [set in: ${provenanceLayers(row.provenance).join(", ") || "default"}]`;
  return `${layers}${derivedDetailSuffix(row.provenance.derived)}`;
}

function showRowSuffix(row: ShowRow): string {
  const alias =
    row.source === "toml" && row.tomlKey != null ? `  [prism.toml: ${row.tomlKey}]` : "";
  const preset =
    row.source === "preset" && row.presetName != null ? `  [preset: ${row.presetName}]` : "";
  const shadow = row.shadowed.length > 0 ? ` [shadows: ${row.shadowed.join(", ")}]` : "";
  const dflt = row.defaultValue !== undefined ? `  (default: ${row.defaultValue})` : "";
  const unknown = row.known ? "" : "  — not read by engine";
  return `${alias}${preset}${dflt}${shadow}${provenanceSuffix(row)}${unknown}`;
}

function printShowHuman(
  rows: ReadonlyArray<ShowRow>,
  meta: ShowMeta,
  warnings: ReadonlyArray<string>,
): void {
  // Raw layer values are shown (not ConfigLive-typed mappings) with their
  // source, shadowed layers, and engine default where known.
  console.log(`Config dir:  ${meta.configDir}`);
  const presetLabel =
    meta.preset !== null
      ? `   (preset: ${meta.preset})`
      : meta.prismTomlPresent
        ? ""
        : "   (not present)";
  console.log(`prism.toml:  ${meta.prismTomlPath}${presetLabel}`);
  console.log(`.env:        ${meta.envPath}`);
  console.log(`config.toml: ${meta.configTomlPath}`);
  console.log(`DB:          ${meta.dbPath}`);
  console.log(
    `Config ver:  v${meta.configVersion.detected} (expected v${meta.configVersion.expected}, ${meta.configVersion.state})`,
  );
  console.log("Precedence:  prism.toml > env > .env > config.toml > db > derived > default");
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
  .description(
    "Show effective config across prism.toml/env/.env/config.toml/DB layers (secrets redacted)",
  )
  .option("--json", "JSON output")
  .option(
    "--sources",
    "include per-layer provenance (prism.toml/preset/env/.env/config.toml/DB/default)",
  )
  .option(
    "--key <KEY>",
    "only this key (env-style key or prism.toml alias, e.g. risk.max_position_size_pct)",
  )
  .action((opts: { json?: boolean; sources?: boolean; key?: string }) => {
    Effect.runPromise(
      Effect.gen(function* () {
        const built = yield* buildLayerMaps();
        for (const w of built.tomlWarnings) console.error(`[config-toml] ${w}`);
        for (const w of built.prismWarnings) console.error(`[prism-toml] ${w}`);
        const includeProvenance = opts.sources === true || opts.json === true;
        const rows = yield* Effect.tryPromise(() =>
          buildShowRows(built, opts.key, includeProvenance),
        ).pipe(
          Effect.catch(() =>
            Effect.sync((): ReadonlyArray<ShowRow> => {
              console.error("[config-show] failed to resolve config rows");
              return [];
            }),
          ),
        );
        const warnings = [
          fallenAngelShowWarning(layerMapsOf(built)),
          entryCapShowWarning(layerMapsOf(built)),
          ...prismShadowWarnings(layerMapsOf(built)),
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
