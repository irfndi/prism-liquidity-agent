#!/usr/bin/env bun
/**
 * On-demand Blood kernel soak probe: dispatches one representative fixture per
 * wired family through the persistent worker + shadow comparison and reports
 * per-family execution and agreement. Exit 1 unless every requested family
 * executed with zero mismatches and zero fallbacks.
 *
 * Usage:
 *   bun run blood:probe [--json] [--family <name>]...
 */
import { createBloodKernelWorker } from "../../engine/blood-kernels-worker.js";
import {
  PROBED_BLOOD_KERNEL_FAMILIES,
  probeBloodKernelFamilies,
} from "../../engine/blood-kernel-probe.js";

function parseFamilies(argv: readonly string[]): string[] | null {
  const selected: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--family" || arg === "--families") {
      const next = argv[index + 1];
      if (next === undefined) throw new Error(`${arg} requires a family name`);
      selected.push(...next.split(",").filter((name) => name.length > 0));
      index += 1;
      continue;
    }
    if (arg !== undefined && arg.startsWith("--family=")) {
      selected.push(
        ...arg
          .slice("--family=".length)
          .split(",")
          .filter((name) => name.length > 0),
      );
    }
  }
  if (selected.length === 0) return null;
  const known = new Set<string>(PROBED_BLOOD_KERNEL_FAMILIES);
  const unknown = selected.filter((family) => !known.has(family));
  if (unknown.length > 0) throw new Error(`unknown kernel family: ${unknown.join(", ")}`);
  return [...new Set(selected)];
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let families: string[] | null;
  try {
    families = parseFamilies(argv);
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  const worker = createBloodKernelWorker();
  let report;
  try {
    report = await probeBloodKernelFamilies({
      worker,
      families: families ?? undefined,
    });
  } finally {
    worker.close();
  }
  if (argv.includes("--json")) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const executed = report.families.filter((family) => family.executed).length;
    const mismatches = report.families.reduce((sum, family) => sum + family.mismatches, 0);
    const fallbacks = report.families.reduce((sum, family) => sum + family.fallbacks, 0);
    process.stdout.write(
      `Blood kernel probe (worker=${report.workerEnabled} shadow=${report.shadowEnabled}): ` +
        `${executed}/${report.families.length} families executed, ${mismatches} mismatches, ${fallbacks} fallbacks\n`,
    );
    for (const family of report.families) {
      process.stdout.write(
        `  ${family.family}: calls=${family.calls} mismatches=${family.mismatches} ` +
          `fallbacks=${family.fallbacks} p95=${family.p95LatencyMs}ms ` +
          `${family.executed && family.agreed ? "OK" : "FAIL"}\n`,
      );
    }
  }
  if (!report.ok) process.exit(1);
}

await main();
