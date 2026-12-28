/**
 * Issue #888 Tier 1 (`docs/config-layers.md` §3, T1-7): `lanes.ladder` derives
 * `MAX_POSITIONS_PER_POOL = 2` when the operator did not pin the key, with the
 * loader's one-slot static fallback and explicit overrides winning.
 */
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import { afterEach, describe, expect, it, vi } from "vitest";
import { reloadConfigSnapshotStrict } from "../engine/config-service.js";
import { deriveLadderSlots } from "../engine/config/derived-policy.js";
import { buildShowRows } from "../cli/lib/config-layers.js";

afterEach(() => {
  vi.unstubAllEnvs();
});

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

describe("T1-7 ladder topology", () => {
  it("derives two ladder slots from the Tier 0 switch with a one-slot fallback", () => {
    expect(deriveLadderSlots(false)).toBe(1);
    expect(deriveLadderSlots(true)).toBe(2);
  });

  it("loads MAX_POSITIONS_PER_POOL=2 when lanes.ladder is on and the key is unset", async () => {
    const cfg = await loadStrictConfig({ LADDER_ENABLED: "true" });
    expect(cfg.maxPositionsPerPool).toBe(2);
    expect(cfg.ladderEnabled).toBe(true);
  });

  it("keeps the loader default when neither the switch nor the key is set", async () => {
    const cfg = await loadStrictConfig({});
    expect(cfg.maxPositionsPerPool).toBe(1);
  });

  it("keeps an explicit MAX_POSITIONS_PER_POOL even when the ladder is on", async () => {
    const explicitOne = await loadStrictConfig({
      LADDER_ENABLED: "true",
      MAX_POSITIONS_PER_POOL: "1",
    });
    expect(explicitOne.maxPositionsPerPool).toBe(1);

    const explicitThree = await loadStrictConfig({
      LADDER_ENABLED: "true",
      MAX_POSITIONS_PER_POOL: "3",
    });
    expect(explicitThree.maxPositionsPerPool).toBe(3);
  });

  it("shows the derived slots with T1-7 provenance", () => {
    const rows = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["LADDER_ENABLED", "true"]]),
      },
      "MAX_POSITIONS_PER_POOL",
      true,
    );
    expect(rows[0]?.source).toBe("derived");
    expect(rows[0]?.display).toBe("2");
    expect(rows[0]?.provenance?.resolved).toBe("derived");
    expect(rows[0]?.provenance?.derived).toMatchObject({
      rule: "T1-7",
      formula: "max(operator_value, lanes.ladder ? 2 : 1)",
      inputs: { lanesLadder: true, operatorValue: 1 },
      fallback: false,
    });
  });

  it("lets an explicit layer override the derived ladder slots", () => {
    const overridden = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["LADDER_ENABLED", "true"]]),
        toml: new Map([["MAX_POSITIONS_PER_POOL", "1"]]),
      },
      "MAX_POSITIONS_PER_POOL",
      true,
    );
    expect(overridden[0]?.source).toBe("config.toml");
    expect(overridden[0]?.display).toBe("1");
    expect(overridden[0]?.provenance?.derived).toBeNull();
  });

  it("reports no derived slots when the ladder switch is off", () => {
    const off = buildShowRows(
      {
        ...showBase(),
        prismToml: new Map([["LADDER_ENABLED", "false"]]),
      },
      "MAX_POSITIONS_PER_POOL",
      true,
    );
    expect(off[0]?.source).toBeNull();
    expect(off[0]?.provenance?.derived).toBeNull();
  });
});

function showBase() {
  return {
    dotEnv: new Map<string, string>(),
    toml: new Map<string, string>(),
    db: new Map<string, string>(),
    preset: new Map<string, string>(),
    presetName: null,
  };
}
