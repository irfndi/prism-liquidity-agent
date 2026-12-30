// oxlint-disable anti-slop/no-chained-type-assertions, anti-slop/require-safety-comment-for-type-assertion -- synthetic fixture stubs for default-off runtime/frame shapes.
/**
 * `#889` boundary proof: the default-off engine path imports no System One
 * module, and every System One runtime hook lives behind the optional
 * `AdvisoryHost` that only `loadAdvisoryHost` (enabled) dynamically imports.
 */
import { describe, expect, it } from "vitest";
import * as Effect from "effect/Effect";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadAdvisoryHost } from "../engine/cycle/advisory-host.js";
import { resolveBaselineNormalEnterSize } from "../engine/cycle/proposal-dispatch.js";
import { createPoolSignalsHelpers } from "../engine/cycle/live-pool-signals.js";
import type { AppConfig } from "../engine/config-service.js";
import type { LivePoolFrame } from "../engine/cycle/live-pool-types.js";
import type { LiveProgramRuntime } from "../engine/cycle/live-program-types.js";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function moduleEdges(filePath: string): string[] {
  const source = readFileSync(filePath, "utf8");
  const targets: string[] = [];
  const staticRe = /(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[\s\S]*?from\s+["'](\.[^"']+)["']/g;
  const resolve = (spec: string): string | null => {
    const base = path.resolve(path.dirname(filePath), spec);
    if (base.endsWith(".ts") && existsSync(base)) return base;
    const ts = `${base.replace(/\.js$/, "")}.ts`;
    return existsSync(ts) ? ts : null;
  };
  let match: RegExpExecArray | null;
  while ((match = staticRe.exec(source))) {
    const spec = match[1];
    if (spec === undefined) continue;
    const resolved = resolve(spec);
    if (resolved !== null) targets.push(resolved);
  }
  return targets;
}

function reachableModules(entry: string): string[] {
  const seen = new Set<string>();
  const queue = [path.resolve(REPO_ROOT, entry)];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined || seen.has(current) || !existsSync(current)) continue;
    seen.add(current);
    for (const target of moduleEdges(current)) {
      if (!seen.has(target)) queue.push(target);
    }
  }
  return [...seen];
}

describe("advisory plugin boundary (#889)", () => {
  it("the default engine path imports no System One module", () => {
    const modules = reachableModules("engine/index.ts");
    expect(modules.length).toBeGreaterThan(100);
    const systemOneModules = modules
      .map((file) => path.relative(REPO_ROOT, file))
      .filter((rel) => /systemone/i.test(path.basename(rel)));
    expect(systemOneModules).toEqual([]);
  });

  it("advisory-host only reaches the plugin through the guarded dynamic import", () => {
    const source = readFileSync(path.join(REPO_ROOT, "engine/cycle/advisory-host.ts"), "utf8");
    expect(source).not.toMatch(/^\s*import[\s\S]*?from\s+["'][^"']*systemone/m);
    expect(source).not.toMatch(/^\s*export[\s\S]*?from\s+["'][^"']*systemone/m);
    const dynamicImports = [...source.matchAll(/await import\(([^)]+)\)/g)].map((m) => m[1]);
    expect(dynamicImports).toEqual(['"./systemone-plugin.js"']);
  });

  it("loadAdvisoryHost is null when the plugin is off and loads the host when enabled", async () => {
    const off = await Effect.runPromise(
      loadAdvisoryHost({ systemOneEnabled: false } as unknown as AppConfig),
    );
    expect(off).toBeNull();
    const on = await Effect.runPromise(
      loadAdvisoryHost({ systemOneEnabled: true } as unknown as AppConfig),
    );
    expect(on?.id).toBe("systemone");
  });

  it("default-off pool signals keep the idle shadow log with no host", async () => {
    // SAFETY: createPoolSignalsHelpers only captures rt/frame members; the
    // default-off shadow log closure reads the advisory frame.
    const frame = {
      advisory: {
        idleConsult: { judgments: null, fromCache: false, cacheAgeMs: null, verdictId: null },
      },
    } as unknown as LivePoolFrame;
    const rt = { advisoryHost: null } as unknown as LiveProgramRuntime;
    const helpers = createPoolSignalsHelpers(rt, frame);
    expect(Object.keys(helpers)).toContain("loadTaSignal");
    const consult = await Effect.runPromise(frame.advisory.runShadowLog());
    expect(consult).toEqual(frame.advisory.idleConsult);
  });

  it("baseline normal-lane sizing gates on expected profit and never halving", async () => {
    const blocked = await Effect.runPromise(
      resolveBaselineNormalEnterSize({
        fullSizeUsd: 100,
        checkExpectedProfit: () => Effect.succeed(true),
      }),
    );
    expect(blocked).toBeNull();
    const pass = await Effect.runPromise(
      resolveBaselineNormalEnterSize({
        fullSizeUsd: 100,
        checkExpectedProfit: () => Effect.succeed(false),
      }),
    );
    expect(pass).toEqual({ positionSizeUsd: 100, halved: false, stress: 0 });
  });
});
