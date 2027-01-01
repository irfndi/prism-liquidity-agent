// oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-known-value-widening, anti-slop/no-conditional-empty-object-spread -- parity driver parses Blood child stdio JSON and typed decision maps at the boundary.
// Parity check for the Blood-hosted shadow scheduler
// (`native/blood/orchestrate.blood`, orchestrator protocol v1).
//
// Drives the real binary's `orchestrate` subcommand with the committed tick
// fixture, then proves:
//   - readiness/capabilities (`tls: disabled`, mode shadow, stateVersion 1);
//   - start-to-start cadence (`nextStartAtMs === tickStartedAtMs + scanIntervalMs`)
//     and no kernel batch on non-refresh ticks;
//   - the refresh-tick batch decisions are identical to the existing
//     `runBloodEntryBatch` path (the `serve` kernel worker) on the same request
//     shape from `engine/cycle/market-gate-kernel-batch.ts`;
//   - malformed/unknown-family input fails closed with `tick_aborted`;
//   - `shutdown` exits cleanly.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readFileSync } from "node:fs";
import type { Diff } from "./parity-types.js";
import {
  FIXTURE_PATH,
  buildOrchestratorFixture,
  buildOrchestratorMarketGateBatch,
  type OrchestratorFixture,
} from "./gen-orchestrator-fixtures.js";
import { runBloodEntryBatch } from "../../engine/blood-entry-kernels.js";
import { createBloodKernelWorker } from "../../engine/blood-kernels-worker.js";

interface LineQueue {
  push(line: string): void;
  next(timeoutMs: number): Promise<string | null>;
}

function lineQueue(stream: NodeJS.ReadableStream): LineQueue {
  const lines: string[] = [];
  const waiters: Array<(line: string | null) => void> = [];
  let buffer = "";
  let closed = false;
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    buffer += chunk;
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(line);
      else lines.push(line);
      nl = buffer.indexOf("\n");
    }
  });
  stream.on("end", () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()?.(null);
  });
  return {
    push(line: string) {
      const waiter = waiters.shift();
      if (waiter !== undefined) waiter(line);
      else lines.push(line);
    },
    next(timeoutMs: number): Promise<string | null> {
      if (lines.length > 0) return Promise.resolve(lines.shift() ?? null);
      if (closed) return Promise.resolve(null);
      return new Promise((resolve) => {
        const timer = setTimeout(() => {
          const index = waiters.indexOf(onLine);
          if (index >= 0) waiters.splice(index, 1);
          resolve(null);
        }, timeoutMs);
        const onLine = (line: string | null) => {
          clearTimeout(timer);
          resolve(line);
        };
        waiters.push(onLine);
      });
    },
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonical(item)).join(",")}]`;
  if (value instanceof Map) {
    const entries = [...value.entries()].sort((left, right) =>
      String(left[0]).localeCompare(String(right[0])),
    );
    return `{${entries
      .map(([key, item]) => `${JSON.stringify(String(key))}:${canonical(item)}`)
      .join(",")}}`;
  }
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

class OrchestratorChild {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly lines: LineQueue;
  private stderr = "";

  constructor(bin: string) {
    this.child = spawn(bin, ["orchestrate"], { stdio: ["pipe", "pipe", "pipe"] });
    this.lines = lineQueue(this.child.stdout);
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk: string) => {
      this.stderr += chunk;
    });
  }

  get stderrTail(): string {
    return this.stderr.slice(-500);
  }

  send(message: Record<string, unknown>): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }

  sendRaw(text: string): void {
    this.child.stdin.write(text);
  }

  async nextLine(timeoutMs = 5_000): Promise<Record<string, unknown> | null> {
    const line = await this.lines.next(timeoutMs);
    if (line === null || line.trim().length === 0) return null;
    try {
      return JSON.parse(line) as Record<string, unknown>;
    } catch {
      return { type: "__invalid_json__", raw: line };
    }
  }

  exited(timeoutMs = 5_000): Promise<number | null> {
    if (this.child.exitCode !== null) return Promise.resolve(this.child.exitCode);
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), timeoutMs);
      this.child.once("exit", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
  }

  kill(): void {
    try {
      this.child.kill("SIGKILL");
    } catch {
      // already gone.
    }
  }
}

// oxlint-disable-next-line complexity -- one parity driver covers every protocol leg.
async function orchestratorDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(FIXTURE_PATH, "utf8")) as OrchestratorFixture;
  const regenerated = buildOrchestratorFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "orchestrator fixture is stale — run bun run scripts/blood/gen-orchestrator-fixtures.ts",
    );
  }
  const fixture = committed;
  const batch = buildOrchestratorMarketGateBatch();
  const worker = createBloodKernelWorker({ binary: bin });
  let expectedDecoded: unknown = null;
  try {
    const expectedResult = await runBloodEntryBatch(batch.requests, { worker });
    expectedDecoded = batch.decode(expectedResult);
  } catch (error) {
    diffs.push(
      `TS blood batch dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const child = new OrchestratorChild(bin);
  try {
    const ready = await child.nextLine();
    if (ready === null) {
      diffs.push(`orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (
      ready.type !== "orchestrator_ready" ||
      ready.v !== 1 ||
      ready.mode !== "shadow" ||
      ready.stateVersion !== 1 ||
      canonical(ready.capabilities) !== canonical({ tls: "disabled" })
    ) {
      diffs.push(`orchestrator ready mismatch: ${canonical(ready)}`);
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: fixture.scanIntervalMs,
      firstTickAtMs: fixture.firstTickAtMs,
      resumeSeq: fixture.resumeSeq,
      riskSubTickMs: fixture.riskSubTickMs,
    });

    for (const tick of fixture.ticks) {
      child.send({
        type: "tick_inputs",
        v: 1,
        seq: tick.seq,
        reason: tick.reason,
        tickStartedAtMs: tick.tickStartedAtMs,
        configDigest: "orchestrator-fixture",
        state: { fixture: true },
        ...(tick.batch === undefined ? {} : { batch: tick.batch }),
      });
      const decision = await child.nextLine();
      if (decision === null) {
        diffs.push(`tick ${tick.seq}: no tick_decisions response`);
        break;
      }
      if (decision.type !== "tick_decisions") {
        diffs.push(`tick ${tick.seq}: expected tick_decisions, got ${canonical(decision)}`);
        break;
      }
      if (decision.seq !== tick.seq)
        diffs.push(`tick ${tick.seq}: seq echo ${String(decision.seq)}`);
      if (decision.nextStartAtMs !== tick.expectedNextStartAtMs) {
        diffs.push(
          `tick ${tick.seq}: nextStartAtMs ${String(decision.nextStartAtMs)} !== ${tick.expectedNextStartAtMs}`,
        );
      }
      const decisions = decision.decisions as Record<string, unknown> | undefined;
      if (
        decisions === undefined ||
        decisions.kind !== "shadow" ||
        decisions.tickStartedAtMs !== tick.tickStartedAtMs ||
        decisions.kernelBatch !== tick.expectBatch
      ) {
        diffs.push(`tick ${tick.seq}: decisions mismatch ${canonical(decision.decisions)}`);
      }
      if (tick.expectBatch) {
        const decisionBatch = decision.batch as
          | { results?: Array<{ key: string; family: string; ok: boolean; result?: string }> }
          | undefined;
        const results = decisionBatch?.results ?? [];
        if (results.length !== batch.requests.length) {
          diffs.push(
            `tick ${tick.seq}: batch result count ${results.length} !== ${batch.requests.length}`,
          );
        } else if (expectedDecoded !== null) {
          const resultMap: Record<string, unknown> = {};
          let decodedOk = true;
          for (const result of results) {
            if (!result.ok || result.result === undefined) {
              diffs.push(`tick ${tick.seq}: batch item ${result.key} not ok`);
              decodedOk = false;
              continue;
            }
            const request = batch.requests.find((candidate) => candidate.key === result.key);
            if (request === undefined) {
              diffs.push(`tick ${tick.seq}: unknown batch key ${result.key}`);
              decodedOk = false;
              continue;
            }
            try {
              resultMap[result.key] = request.task.schema.parse(JSON.parse(result.result));
            } catch {
              diffs.push(`tick ${tick.seq}: batch item ${result.key} result did not parse`);
              decodedOk = false;
            }
          }
          if (decodedOk) {
            const bloodDecoded = batch.decode(resultMap);
            if (canonical(bloodDecoded) !== canonical(expectedDecoded)) {
              diffs.push(`tick ${tick.seq}: decoded decisions differ from the TS batch path`);
            }
          }
        }
      } else if (decision.batch !== undefined) {
        diffs.push(`tick ${tick.seq}: non-refresh tick carried a kernel batch`);
      }
      child.send({ type: "tick_applied", v: 1, seq: tick.seq, applied: true });
    }

    child.send({ type: "tick_inputs", v: 1, seq: 99 });
    const malformed = await child.nextLine();
    if (
      malformed === null ||
      malformed.type !== "tick_aborted" ||
      malformed.reason !== "invalid_input"
    ) {
      diffs.push(`malformed tick_inputs did not fail closed: ${canonical(malformed)}`);
    }

    child.sendRaw("not-json\n");
    const malformedJson = await child.nextLine();
    if (
      malformedJson === null ||
      malformedJson.type !== "tick_aborted" ||
      malformedJson.reason !== "invalid_input"
    ) {
      diffs.push(`malformed JSON line did not fail closed: ${canonical(malformedJson)}`);
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`orchestrator shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
    worker.close?.();
  }
  return diffs;
}

async function unknownFamilyDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const child = new OrchestratorChild(bin);
  try {
    await child.nextLine();
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "tick_inputs",
      v: 1,
      seq: 1,
      reason: "interval",
      tickStartedAtMs: 1000,
      configDigest: "x",
      state: {},
      batch: { items: [{ key: "bad", family: "not-a-family", args: "{}" }] },
    });
    const aborted = await child.nextLine();
    if (aborted?.type !== "tick_aborted" || aborted.reason !== "invalid_input") {
      diffs.push(`unknown family did not fail closed: ${canonical(aborted)}`);
    }
    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    await child.exited(3_000);
  } finally {
    child.kill();
  }
  return diffs;
}

export interface OrchestratorParityRun {
  readonly label: string;
  readonly diffs: readonly Diff[];
}

export async function orchestratorParityRuns(bin: string): Promise<OrchestratorParityRun[]> {
  const protocol = await orchestratorDiffs(bin);
  const unknownFamily = await unknownFamilyDiffs(bin);
  return [
    { label: "orchestrator blood parity", diffs: protocol },
    { label: "orchestrator unknown-family fail-closed", diffs: unknownFamily },
  ];
}
