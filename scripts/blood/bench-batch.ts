// Batch NDJSON round-trip benchmark (`prism-blood-kernels serve`).
//
// Usage: bun run scripts/blood/bench-batch.ts [--items N] [--rounds N]
// Requires the kernel binary (`bun run verify:blood` builds it, or set PRISM_BLOOD_BIN).
import { bloodBinaryPath } from "../../engine/blood-binary-path.js";
import { createBloodKernelWorker } from "../../engine/blood-kernels-worker.js";

function option(name: string, fallback: number): number {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const parsed = Number.parseInt(process.argv[index + 1] ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function percentile(sorted: readonly number[], pct: number): number {
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * pct) - 1);
  return sorted[Math.max(0, index)] ?? 0;
}

function scoreArgs(name: string) {
  return {
    cases: [
      {
        name,
        depth_known: true,
        depth_usd: 1_000_000,
        turnover_milli: 1_000,
        fee_bps: 50,
        fee_ceiling_bps: 200,
        fees_measured: true,
        age_known: true,
        age_hours: 168,
        snapshots_provided: false,
        valid_snapshots: 0,
        volume24h_usd: 1_000_000,
        weighted_centi: 8_000,
      },
    ],
  };
}

const binary = bloodBinaryPath(process.env);
if (binary === null) {
  process.stderr.write(
    "prism-blood-kernels binary not found; run `bun run verify:blood` or set PRISM_BLOOD_BIN\n",
  );
  process.exit(1);
}

const itemCount = option("--items", 8);
const rounds = option("--rounds", 200);
const items = Array.from({ length: itemCount }, (_, index) => ({
  family: "pool-score",
  args: scoreArgs(`case-${index}`),
}));

const worker = createBloodKernelWorker({ binary });
try {
  await worker.requestBatch(items);
  const batchSamples: number[] = [];
  const singleSamples: number[] = [];
  for (let round = 0; round < rounds; round += 1) {
    const batchStarted = performance.now();
    const outcomes = await worker.requestBatch(items);
    batchSamples.push(performance.now() - batchStarted);
    if (outcomes.some((outcome) => !outcome.ok)) throw new Error("batch item failed");

    const singleStarted = performance.now();
    await worker.request("pool-score", items[0]?.args ?? scoreArgs("single"));
    singleSamples.push(performance.now() - singleStarted);
  }
  batchSamples.sort((a, b) => a - b);
  singleSamples.sort((a, b) => a - b);
  const p50Batch = percentile(batchSamples, 0.5);
  const p95Batch = percentile(batchSamples, 0.95);
  const p50Single = percentile(singleSamples, 0.5);
  const report = {
    binary,
    itemsPerBatch: itemCount,
    rounds,
    batchMs: {
      p50: Number(p50Batch.toFixed(4)),
      p95: Number(p95Batch.toFixed(4)),
      p99: Number(percentile(batchSamples, 0.99).toFixed(4)),
    },
    perItemMsP50: Number((p50Batch / itemCount).toFixed(4)),
    singleRoundTripMsP50: Number(p50Single.toFixed(4)),
    speedupOverSingleRoundTrips: Number(((p50Single * itemCount) / p50Batch).toFixed(2)),
  };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
} finally {
  worker.close();
}
