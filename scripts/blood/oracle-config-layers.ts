// TS oracle for the config-layers parity family
// (`native/blood/config_layers.blood`).
//
// The parity family models the loader's layer normalization: flatten
// `config.toml` to ENV-style leaves, parse `.env`, admit the TOML leaves, merge
// env > .env > config.toml, and redact the effective display value. The TS
// implementation is the loader's real fallback path
// (`engine/config-document.ts` `normalizeConfigLayersDocumentTs`), which calls
// the repository's real `engine/config-toml.ts` functions, so the expected
// document cannot drift from the TS loader.
//
// Typed AppConfig folding, defaults, derived policy, DB sidecar and
// prism.toml layers stay outside this prototype (they still live in TS).

import { z } from "zod";
import {
  normalizeConfigLayersDocumentTs,
  type ConfigLayersCaseInput,
  type ConfigLayersDocument,
  type ConfigLayersEnvPair,
} from "../../engine/config-document.js";

const stringMapSchema = z.record(z.string(), z.string());
const shadowedMapSchema = z.record(z.string(), z.array(z.string()));

export type ConfigLayersStringMap = z.infer<typeof stringMapSchema>;
export type ConfigLayersShadowedMap = z.infer<typeof shadowedMapSchema>;

export type ConfigLayersCase = ConfigLayersCaseInput;
export type ConfigLayersDoc = ConfigLayersDocument;

export type { ConfigLayersEnvPair };

export function normalizeConfigLayers(c: ConfigLayersCase): ConfigLayersDoc {
  return normalizeConfigLayersDocumentTs(c);
}

function sortedMapEntries(map: Readonly<ConfigLayersStringMap>): Array<[string, string]> {
  return Object.keys(map)
    .sort()
    .map((key): [string, string] => [key, map[key] ?? ""]);
}

/** Canonical JSON of one normalized document, independent of key insertion order. */
export function canonicalDocument(doc: ConfigLayersDoc): string {
  const shadowed = Object.keys(doc.shadowed)
    .sort()
    .map((key): [string, string[]] => [key, [...(doc.shadowed[key] ?? [])]]);
  return JSON.stringify({
    name: doc.name,
    toml: sortedMapEntries(doc.toml),
    admitted: sortedMapEntries(doc.admitted),
    dotenv: sortedMapEntries(doc.dotenv),
    effective: sortedMapEntries(doc.effective),
    sources: sortedMapEntries(doc.sources),
    shadowed,
    warnings: [...doc.warnings],
    toml_parse_error: doc.toml_parse_error,
  });
}
