/**
 * Issue #888 Phase 3 / T1-11: the four overlapping loss-stop knobs derive from
 * one operator envelope `risk.max_loss_pct`, with backwards-compatible explicit
 * per-knob overrides and legacy-config equivalence.
 */
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { deriveLossStops } from "../engine/config/derived-policy.js";
import {
  expandTier0Preset,
  parseTier0TomlText,
  resolveTier0EnvKey,
} from "../engine/config/tier0.js";
import { reloadConfigSnapshotStrict } from "../engine/config-service.js";
import { buildShowRows, type ShowRow } from "../cli/lib/config-layers.js";

function rowFor(rows: ReadonlyArray<ShowRow>, key: string): ShowRow {
  const row = rows.find((r) => r.key === key);
  if (row === undefined) throw new Error(`missing show row ${key}`);
  return row;
}

async function showRows(input: {
  readonly prismToml?: ReadonlyMap<string, string>;
  readonly dotEnv?: ReadonlyMap<string, string>;
}): Promise<ReadonlyArray<ShowRow>> {
  return buildShowRows(
    {
      dotEnv: input.dotEnv ?? new Map(),
      toml: new Map(),
      db: new Map(),
      prismToml: input.prismToml ?? new Map(),
    },
    undefined,
    true,
  );
}

async function loadStrictConfig(env: Record<string, string | undefined>) {
  return Effect.runPromise(
    reloadConfigSnapshotStrict(env).pipe(
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromEnvRecord(env, { preserveEmptyStrings: true }),
      ),
    ),
  );
}

describe("deriveLossStops — T1-11 loss-stop envelope", () => {
  it("reproduces the legacy defaults exactly at the default envelope 0.15", () => {
    expect(deriveLossStops(0.15)).toEqual({
      stopLossPct: 0.15,
      trailingStopPct: 0.1,
      maxPositionLossPct: 0.35,
      rugExitLossPct: 0.5,
    });
  });

  it("keeps the ordering trailing <= stop <= hard cap <= rug for a wider envelope", () => {
    const derived = deriveLossStops(0.24);
    expect(derived).toEqual({
      stopLossPct: 0.24,
      trailingStopPct: 0.16,
      maxPositionLossPct: 0.56,
      rugExitLossPct: 0.8,
    });
    expect(derived.trailingStopPct).toBeLessThanOrEqual(derived.stopLossPct);
    expect(derived.stopLossPct).toBeLessThanOrEqual(derived.maxPositionLossPct);
    expect(derived.maxPositionLossPct).toBeLessThanOrEqual(derived.rugExitLossPct);
  });

  it("clamps the hard cap and rug classifier at 100%", () => {
    const derived = deriveLossStops(1);
    expect(derived.stopLossPct).toBe(1);
    expect(derived.trailingStopPct).toBe(0.666667);
    expect(derived.maxPositionLossPct).toBe(1);
    expect(derived.rugExitLossPct).toBe(1);
  });
});

describe("loss-stop loader precedence", () => {
  it("keeps legacy configs byte-identical when MAX_LOSS_PCT is unset", async () => {
    const cfg = await loadStrictConfig({});
    expect(cfg.stopLossPct).toBe(0.15);
    expect(cfg.trailingStopPct).toBe(0.1);
    expect(cfg.maxPositionLossPct).toBe(0.35);
    expect(cfg.rugExitLossPct).toBe(0.5);
  });

  it("derives all four stops from MAX_LOSS_PCT", async () => {
    const cfg = await loadStrictConfig({ MAX_LOSS_PCT: "0.24" });
    expect(cfg.stopLossPct).toBe(0.24);
    expect(cfg.trailingStopPct).toBe(0.16);
    expect(cfg.maxPositionLossPct).toBe(0.56);
    expect(cfg.rugExitLossPct).toBe(0.8);
  });

  it("lets an explicit per-knob override win over the envelope without disabling the other derivations", async () => {
    const cfg = await loadStrictConfig({
      MAX_LOSS_PCT: "0.24",
      STOP_LOSS_PCT: "0.12",
      RUG_EXIT_LOSS_PCT: "0.9",
    });
    expect(cfg.stopLossPct).toBe(0.12);
    expect(cfg.trailingStopPct).toBe(0.16);
    expect(cfg.maxPositionLossPct).toBe(0.56);
    expect(cfg.rugExitLossPct).toBe(0.9);
  });

  it("derives an invariant default through the Tier 0 alias and preset expansion", async () => {
    expect(resolveTier0EnvKey("risk.max_loss_pct")).toBe("MAX_LOSS_PCT");
    const preset = expandTier0Preset("balanced");
    expect(preset.get("MAX_LOSS_PCT")).toBe("0.15");
    expect(preset.get("STOP_LOSS_PCT")).toBe("0.15");

    const cfg = await loadStrictConfig({ MAX_LOSS_PCT: String(preset.get("MAX_LOSS_PCT")) });
    expect(cfg.stopLossPct).toBe(0.15);
    expect(cfg.trailingStopPct).toBe(0.1);
    expect(cfg.maxPositionLossPct).toBe(0.35);
    expect(cfg.rugExitLossPct).toBe(0.5);
  });

  it("drops the preset stop_loss_pct when prism.toml sets the envelope, while an explicit stop_loss_pct still pins it", () => {
    const envelope = parseTier0TomlText(
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_loss_pct = 0.24\n`,
    );
    expect(envelope.ok).toBe(true);
    if (!envelope.ok) return;
    expect(envelope.values.get("MAX_LOSS_PCT")).toBe("0.24");
    expect(envelope.values.has("STOP_LOSS_PCT")).toBe(false);

    const legacy = parseTier0TomlText(
      `schema_version = 1\npreset = "balanced"\n[risk]\nstop_loss_pct = 0.25\n`,
    );
    expect(legacy.ok).toBe(true);
    if (!legacy.ok) return;
    expect(legacy.values.get("STOP_LOSS_PCT")).toBe("0.25");
    expect(legacy.values.get("MAX_LOSS_PCT")).toBe("0.15");

    const pinned = parseTier0TomlText(
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_loss_pct = 0.24\nstop_loss_pct = 0.12\n`,
    );
    expect(pinned.ok).toBe(true);
    if (!pinned.ok) return;
    expect(pinned.values.get("MAX_LOSS_PCT")).toBe("0.24");
    expect(pinned.values.get("STOP_LOSS_PCT")).toBe("0.12");
  });

  it("reports T1-11 derived provenance when the Tier 0 envelope layer is present", async () => {
    const rows = await showRows({ prismToml: new Map([["MAX_LOSS_PCT", "0.24"]]) });
    const stop = rowFor(rows, "STOP_LOSS_PCT");
    expect(stop.source).toBe("derived");
    expect(stop.display).toBe("0.24");
    expect(stop.provenance?.derived?.rule).toBe("T1-11");
    expect(stop.tomlKey).toBe("risk.stop_loss_pct");
    const trailing = rowFor(rows, "TRAILING_STOP_PCT");
    expect(trailing.display).toBe("0.16");
    expect(trailing.provenance?.derived?.inputs.maxLossPct).toBe(0.24);
  });

  it("resolves a real parsed prism.toml envelope to the same value the engine runs", async () => {
    const parsed = parseTier0TomlText(
      `schema_version = 1\npreset = "balanced"\n[risk]\nmax_loss_pct = 0.24\n`,
    );
    if (!parsed.ok) throw new Error(parsed.message);
    const rows = await buildShowRows(
      {
        dotEnv: new Map(),
        toml: new Map(),
        db: new Map(),
        prismToml: parsed.values,
        preset: parsed.presetValues,
        presetName: parsed.preset,
      },
      undefined,
      true,
    );
    expect(rowFor(rows, "STOP_LOSS_PCT").source).toBe("derived");
    expect(rowFor(rows, "STOP_LOSS_PCT").display).toBe("0.24");
    expect(rowFor(rows, "RUG_EXIT_LOSS_PCT").display).toBe("0.8");

    // A lower-layer explicit stop is not shadowed by the discarded preset default.
    const explicitRows = await buildShowRows(
      {
        dotEnv: new Map([["STOP_LOSS_PCT", "0.12"]]),
        toml: new Map(),
        db: new Map(),
        prismToml: parsed.values,
        preset: parsed.presetValues,
        presetName: parsed.preset,
      },
      undefined,
      true,
    );
    const stop = rowFor(explicitRows, "STOP_LOSS_PCT");
    expect(stop.source).toBe(".env");
    expect(stop.display).toBe("0.12");
    expect(stop.shadowed).not.toContain(".env");
  });

  it("reports an explicit per-knob layer value as that source, never derived", async () => {
    const rows = await showRows({
      prismToml: new Map([["MAX_LOSS_PCT", "0.24"]]),
      dotEnv: new Map([["STOP_LOSS_PCT", "0.12"]]),
    });
    const stop = rowFor(rows, "STOP_LOSS_PCT");
    expect(stop.source).toBe(".env");
    expect(stop.provenance?.derived).toBeNull();
  });
});
