import { Command } from "commander";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { loadFixture, replayCycle, type ReplayArgs } from "../engine/replay/replay.js";
import { seedRowCounts } from "../engine/replay/seed.js";

/**
 * Replay a captured cycle through the production decision path and compare its
 * decisions with the captured ones. Exit 1 on any divergence, so this doubles
 * as a CI gate over a committed fixture.
 */

export interface ReplayCycleOutput {
  readonly fixturePath: string;
  readonly matches: boolean;
  readonly digest: string;
  readonly expectedDigest: string;
  readonly decisions: number;
  readonly expectedDecisions: number;
  readonly summary: unknown;
  readonly expectedSummary: unknown;
  readonly difference: string | null;
  readonly boundaryMisses: ReadonlyArray<{ service: string; method: string }>;
  readonly networkMisses: ReadonlyArray<{ method: string; url: string }>;
  readonly seededRows: Record<string, number>;
}

interface BuildReplayCycleInput {
  readonly fixturePath: string;
  readonly workDir: string;
  readonly timeoutMs?: number;
}

async function buildReplayCycleOutput(input: BuildReplayCycleInput): Promise<ReplayCycleOutput> {
  if (!existsSync(input.fixturePath)) {
    throw new Error(`fixture not found: ${input.fixturePath}`);
  }
  const fixture = loadFixture(input.fixturePath);
  const replayArgs: ReplayArgs = { fixture, workDir: input.workDir };
  const result = await replayCycle(
    input.timeoutMs === undefined ? replayArgs : { ...replayArgs, timeoutMs: input.timeoutMs },
  );
  return {
    fixturePath: resolve(input.fixturePath),
    matches:
      result.completed &&
      result.matches &&
      result.misses.length === 0 &&
      result.networkMisses.length === 0,
    digest: result.digest,
    expectedDigest: result.expectedDigest,
    decisions: result.trace.decisions.length,
    expectedDecisions: result.expected.decisions.length,
    summary: result.trace.summary,
    expectedSummary: result.expected.summary,
    difference: result.difference,
    boundaryMisses: result.misses.map((miss) => ({ service: miss.service, method: miss.method })),
    networkMisses: result.networkMisses,
    seededRows: seedRowCounts(fixture.seed),
  };
}

function formatReplay(output: ReplayCycleOutput): string {
  const seedTables = Object.entries(output.seededRows)
    .map(([table, rows]) => `${table}=${rows}`)
    .join(" ");
  const lines = [
    `Fixture: ${output.fixturePath}`,
    `Seed rows: ${seedTables === "" ? "(empty database)" : seedTables}`,
    `Decisions: replayed ${output.decisions}, captured ${output.expectedDecisions}`,
    `Digest: ${output.digest.slice(0, 16)} (captured ${output.expectedDigest.slice(0, 16)})`,
  ];
  if (output.matches) {
    lines.push("Result: MATCH — the replayed cycle reproduced the captured decisions");
  } else {
    lines.push(`Result: DIVERGED${output.difference === null ? "" : `\n${output.difference}`}`);
  }
  if (output.networkMisses.length > 0) {
    lines.push(
      `Unrecorded HTTP calls: ${output.networkMisses
        .map((miss) => `${miss.method} ${miss.url}`)
        .join(", ")}`,
    );
  }
  if (output.boundaryMisses.length > 0) {
    lines.push(
      `Unrecorded boundary calls: ${output.boundaryMisses
        .map((miss) => `${miss.service}.${miss.method}`)
        .join(", ")}`,
    );
  }
  return lines.join("\n");
}

export const replayCycleCommand = new Command("replay-cycle")
  .description("Replay a captured scan cycle offline and diff its decisions (exit 1 on drift)")
  .requiredOption("-f, --fixture <path>", "Fixture file written by capture-cycle")
  .option("-w, --work <dir>", "Scratch directory for the replay database")
  .option("--timeout <ms>", "Wall-clock budget for the replayed cycle", "120000")
  .option("--json", "Emit the replay report as JSON")
  .action(async (opts: { fixture: string; work?: string; timeout?: string; json?: boolean }) => {
    try {
      const timeoutMs = Number(opts.timeout);
      const input: BuildReplayCycleInput = {
        fixturePath: opts.fixture,
        workDir: opts.work ?? `${opts.fixture}.replay`,
      };
      const output = await buildReplayCycleOutput(
        Number.isFinite(timeoutMs) && timeoutMs > 0 ? { ...input, timeoutMs } : input,
      );
      console.log(opts.json === true ? JSON.stringify(output, null, 2) : formatReplay(output));
      if (!output.matches) process.exitCode = 1;
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });
