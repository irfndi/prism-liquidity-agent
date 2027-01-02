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
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Diff } from "./parity-types.js";
import {
  FIXTURE_PATH,
  buildOrchestratorFixture,
  buildOrchestratorMarketGateBatch,
  type OrchestratorFixture,
} from "./gen-orchestrator-fixtures.js";
import {
  parseBloodOrchestratorLine,
  type BloodOrchestratorMessage,
} from "../../engine/blood-orchestrator-protocol.js";
import { createBloodKernelWorker } from "../../engine/blood-kernels-worker.js";
import {
  FIXTURE_PATH as CANDIDATE_GATE_FIXTURE_PATH,
  buildCandidateGateFixture,
} from "./gen-candidate-gate-fixtures.js";
import {
  FIXTURE_PATH as EXIT_LADDER_FIXTURE_PATH,
  buildExitLadderFixture,
} from "./gen-exit-ladder-fixtures.js";
import {
  FIXTURE_PATH as EXIT_ORDERING_FIXTURE_PATH,
  buildExitOrderingFixture,
} from "./gen-exit-ordering-fixtures.js";
import {
  FIXTURE_PATH as ENTER_QUALITY_FIXTURE_PATH,
  buildEnterQualityFixture,
} from "./gen-enter-quality-fixtures.js";
import {
  FIXTURE_PATH as ENTER_SKIP_FIXTURE_PATH,
  buildEnterSkipFixture,
} from "./gen-enter-skip-fixtures.js";
import {
  FIXTURE_PATH as REBALANCE_LANE_FIXTURE_PATH,
  buildRebalanceLaneFixture,
} from "./gen-rebalance-lane-fixtures.js";
import {
  FIXTURE_PATH as LAUNCH_LANE_FIXTURE_PATH,
  buildLaunchLaneFixture,
} from "./gen-launch-lane-fixtures.js";
import {
  FIXTURE_PATH as WEIGHTED_SCORE_FIXTURE_PATH,
  buildWeightedScoreFixture,
} from "./gen-weighted-score-fixtures.js";
import { readOrchestratorLedgerInputs } from "../../engine/blood-orchestrator-ledger.js";
import type { BloodOrchestratorLedgerInputs } from "../../engine/blood-orchestrator-protocol.js";
import {
  resolveBloodOrchestratorCandidateGate,
  resolveBloodOrchestratorEnterQuality,
  resolveBloodOrchestratorEnterSkip,
  resolveBloodOrchestratorExitLadder,
  resolveBloodOrchestratorExitOrdering,
  resolveBloodOrchestratorLaunchLane,
  resolveBloodOrchestratorRebalanceLane,
  resolveBloodOrchestratorSchedule,
  resolveBloodOrchestratorWeightedScore,
  startBloodOrchestratorShadow,
  stopBloodOrchestratorShadow,
} from "../../engine/cycle/blood-orchestrator-shadow.js";
import { emptyExitLadderGates, evaluateExitLadderOracle } from "../../engine/blood-exit-ladder.js";
import {
  emptyDeterministicExitGates,
  evaluateExitOrderingOracle,
} from "../../engine/blood-exit-ordering.js";
import {
  emptyEnterQualityGates,
  evaluateEnterQualityOracle,
} from "../../engine/blood-enter-quality.js";
import { emptyEnterSkipGates, evaluateEnterSkipOracle } from "../../engine/blood-enter-skip.js";
import {
  emptyRebalanceLaneBranches,
  evaluateRebalanceLaneOracle,
} from "../../engine/blood-rebalance-lane.js";
import {
  emptyLaunchLaneBranches,
  evaluateLaunchLaneOracle,
} from "../../engine/blood-launch-lane.js";
import { evaluateWeightedScoreOracle } from "../../engine/blood-weighted-score.js";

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

  async nextMessage(
    timeoutMs = 5_000,
  ): Promise<
    | { readonly ok: true; readonly message: BloodOrchestratorMessage }
    | { readonly ok: false; readonly detail: string }
    | null
  > {
    const line = await this.lines.next(timeoutMs);
    if (line === null || line.trim().length === 0) return null;
    try {
      return { ok: true, message: parseBloodOrchestratorLine(line) };
    } catch (error) {
      return { ok: false, detail: error instanceof Error ? error.message : String(error) };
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
    const outcomes = await worker.requestBatch(
      batch.requests.map((request) => ({ family: request.task.family, args: request.task.args })),
    );
    if (outcomes.length !== batch.requests.length) {
      diffs.push(
        `TS blood batch dispatch returned ${outcomes.length} outcomes for ${batch.requests.length} requests`,
      );
    } else {
      const resultMap: Record<string, unknown> = {};
      let decodedOk = true;
      for (let index = 0; index < outcomes.length; index += 1) {
        const request = batch.requests[index];
        const outcome = outcomes[index];
        if (request === undefined || outcome === undefined) {
          diffs.push(`TS blood batch outcome ${index} is missing`);
          decodedOk = false;
          continue;
        }
        if (!outcome.ok) {
          diffs.push(
            `TS blood batch item ${request.key} failed: ${outcome.error.code} ${outcome.error.message}`,
          );
          decodedOk = false;
          continue;
        }
        try {
          resultMap[request.key] = request.task.schema.parse(JSON.parse(outcome.result));
        } catch {
          diffs.push(`TS blood batch item ${request.key} result did not parse`);
          decodedOk = false;
        }
      }
      if (decodedOk) expectedDecoded = batch.decode(resultMap);
    }
  } catch (error) {
    diffs.push(
      `TS blood batch dispatch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok) {
      diffs.push(`orchestrator ready failed v1 validation: ${readyResponse.detail}`);
      return diffs;
    }
    const ready = readyResponse.message;
    if (
      ready.type !== "orchestrator_ready" ||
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
        scheduler: tick.scheduler,
        ...(tick.batch === undefined ? {} : { batch: tick.batch }),
      });
      const decisionResponse = await child.nextMessage();
      if (decisionResponse === null) {
        diffs.push(`tick ${tick.seq}: no tick_decisions response`);
        break;
      }
      if (!decisionResponse.ok) {
        diffs.push(
          `tick ${tick.seq}: tick_decisions failed v1 validation: ${decisionResponse.detail}`,
        );
        break;
      }
      const decision = decisionResponse.message;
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
      const decisions = decision.decisions;
      if (
        decisions.kind !== "shadow" ||
        decisions.tickStartedAtMs !== tick.tickStartedAtMs ||
        decisions.kernelBatch !== tick.expectBatch
      ) {
        diffs.push(`tick ${tick.seq}: decisions mismatch ${canonical(decision.decisions)}`);
      }
      if (canonical(decisions.schedule) !== canonical(tick.expectedSchedule)) {
        diffs.push(
          `tick ${tick.seq}: schedule plan ${canonical(decisions.schedule)} !== ${canonical(tick.expectedSchedule)}`,
        );
      }
      if (
        tick.reason !== "risk_subtick" &&
        decision.nextStartAtMs - tick.tickStartedAtMs !== fixture.scanIntervalMs
      ) {
        diffs.push(
          `tick ${tick.seq}: start-to-start cadence ${decision.nextStartAtMs - tick.tickStartedAtMs} !== ${fixture.scanIntervalMs}`,
        );
      }
      if (tick.expectBatch) {
        const results = decision.batch?.results ?? [];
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
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed tick_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(`malformed tick_inputs reply failed v1 validation: ${malformedResponse.detail}`);
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed tick_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({
      type: "tick_inputs",
      v: 1,
      seq: 8,
      reason: "risk_subtick",
      tickStartedAtMs: fixture.firstTickAtMs + fixture.riskSubTickMs,
      configDigest: "orchestrator-fixture",
      state: { fixture: true },
    });
    const missingSchedulerResponse = await child.nextMessage();
    if (missingSchedulerResponse === null) {
      diffs.push("risk_subtick without scheduler got no response");
    } else if (!missingSchedulerResponse.ok) {
      diffs.push(
        `risk_subtick without scheduler reply failed v1 validation: ${missingSchedulerResponse.detail}`,
      );
    } else if (
      missingSchedulerResponse.message.type !== "tick_aborted" ||
      missingSchedulerResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `risk_subtick without scheduler did not fail closed: ${canonical(missingSchedulerResponse.message)}`,
      );
    }

    child.sendRaw("not-json\n");
    const malformedJsonResponse = await child.nextMessage();
    if (malformedJsonResponse === null) {
      diffs.push("malformed JSON line got no response");
    } else if (!malformedJsonResponse.ok) {
      diffs.push(`malformed JSON reply failed v1 validation: ${malformedJsonResponse.detail}`);
    } else if (
      malformedJsonResponse.message.type !== "tick_aborted" ||
      malformedJsonResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed JSON line did not fail closed: ${canonical(malformedJsonResponse.message)}`,
      );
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
    const ready = await child.nextMessage();
    if (ready === null || !ready.ok || ready.message.type !== "orchestrator_ready") {
      diffs.push(`unknown-family child did not emit valid ready: ${canonical(ready)}`);
    }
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
    const abortedResponse = await child.nextMessage();
    if (abortedResponse === null) {
      diffs.push("unknown family got no response");
    } else if (!abortedResponse.ok) {
      diffs.push(`unknown family reply failed v1 validation: ${abortedResponse.detail}`);
    } else if (
      abortedResponse.message.type !== "tick_aborted" ||
      abortedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(`unknown family did not fail closed: ${canonical(abortedResponse.message)}`);
    }
    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    await child.exited(3_000);
  } finally {
    child.kill();
  }
  return diffs;
}

// Slice S3: the reader-only bsqlite ledger input path
// (`native/blood/orchestrator_ledger.blood`). Drives the real binary with a
// `scheduler_config.ledgerPath` pointing at the generated ledger fixture and
// diffs `tick_decisions.decisions.ledgerInputs` against the TypeScript oracle
// (`engine/blood-orchestrator-ledger.ts`), proves the ledger file is byte
// identical before and after the run (no write handle), and proves a missing
// ledger fails open (tick decisions still answer, no `ledgerInputs`).
const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "../..");
const ORCHESTRATOR_LEDGER_FIXTURE_PATH = join(
  ROOT,
  "native/blood/fixtures/orchestrator-ledger.json",
);

interface OrchestratorLedgerEntry {
  readonly ledgerFixture: string;
  readonly expectedLedgerInputs: BloodOrchestratorLedgerInputs | null;
}

interface OrchestratorLedgerFixture {
  readonly scanIntervalMs: number;
  readonly firstTickAtMs: number;
  readonly resumeSeq: number;
  readonly riskSubTickMs: number;
  readonly ledgers: readonly OrchestratorLedgerEntry[];
}

function fileDigest(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// oxlint-disable-next-line complexity -- one parity driver covers the ledger read, the write-proof and the fail-open leg per ledger.
async function orchestratorLedgerRunDiffs(
  bin: string,
  fixture: OrchestratorLedgerFixture,
  entry: OrchestratorLedgerEntry,
): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const ledgerPath = join(ROOT, entry.ledgerFixture);
  if (!existsSync(ledgerPath)) {
    diffs.push(
      `orchestrator ledger fixture ${entry.ledgerFixture} is missing — run bun run scripts/blood/gen-orchestrator-ledger-fixture.ts`,
    );
    return diffs;
  }
  const oracle = readOrchestratorLedgerInputs(ledgerPath);
  if (canonical(oracle) !== canonical(entry.expectedLedgerInputs)) {
    diffs.push(
      `orchestrator ledger fixture ${entry.ledgerFixture} is stale — run bun run scripts/blood/gen-orchestrator-ledger-fixture.ts (oracle ${canonical(oracle)} !== fixture ${canonical(entry.expectedLedgerInputs)})`,
    );
  }
  const digestBefore = fileDigest(ledgerPath);

  const child = new OrchestratorChild(bin);
  try {
    const ready = await child.nextMessage();
    if (ready === null || !ready.ok || ready.message.type !== "orchestrator_ready") {
      diffs.push(`ledger child did not emit valid ready: ${canonical(ready)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: fixture.scanIntervalMs,
      firstTickAtMs: fixture.firstTickAtMs,
      resumeSeq: fixture.resumeSeq,
      riskSubTickMs: fixture.riskSubTickMs,
      ledgerPath,
    });
    child.send({
      type: "tick_inputs",
      v: 1,
      seq: fixture.resumeSeq + 1,
      reason: "interval",
      tickStartedAtMs: fixture.firstTickAtMs,
      configDigest: "orchestrator-ledger-fixture",
      state: { fixture: true },
    });
    const response = await child.nextMessage();
    if (response === null) {
      diffs.push("ledger tick got no response");
    } else if (!response.ok) {
      diffs.push(`ledger tick reply failed v1 validation: ${response.detail}`);
    } else if (response.message.type !== "tick_decisions") {
      diffs.push(`ledger tick expected tick_decisions, got ${canonical(response.message)}`);
    } else {
      const decisions = response.message.decisions;
      if (oracle === null) {
        if (decisions.ledgerInputs !== undefined) {
          diffs.push("an unavailable ledger still returned ledgerInputs");
        }
      } else if (decisions.ledgerInputs === undefined) {
        diffs.push("ledger tick returned no ledgerInputs for the configured ledger");
      } else if (canonical(decisions.ledgerInputs) !== canonical(oracle)) {
        diffs.push(
          `ledger inputs ${canonical(decisions.ledgerInputs)} !== TS oracle ${canonical(oracle)}`,
        );
      }
      if (response.message.nextStartAtMs !== fixture.firstTickAtMs + fixture.scanIntervalMs) {
        diffs.push("ledger tick lost start-to-start cadence");
      }
      child.send({
        type: "tick_applied",
        v: 1,
        seq: fixture.resumeSeq + 1,
        applied: true,
      });
    }
    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`ledger child shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  if (fileDigest(ledgerPath) !== digestBefore) {
    diffs.push("the orchestrator child modified the ledger fixture (write handle opened)");
  }

  const missing = new OrchestratorChild(bin);
  try {
    const ready = await missing.nextMessage();
    if (ready === null || !ready.ok) {
      diffs.push("missing-ledger child did not emit valid ready");
    }
    missing.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: fixture.scanIntervalMs,
      firstTickAtMs: fixture.firstTickAtMs,
      resumeSeq: fixture.resumeSeq,
      riskSubTickMs: fixture.riskSubTickMs,
      ledgerPath: join(ROOT, "bench/fixtures/orchestrator-ledger-missing.sqlite"),
    });
    missing.send({
      type: "tick_inputs",
      v: 1,
      seq: fixture.resumeSeq + 1,
      reason: "interval",
      tickStartedAtMs: fixture.firstTickAtMs,
      configDigest: "orchestrator-ledger-missing",
      state: { fixture: true },
    });
    const response = await missing.nextMessage();
    if (response === null) {
      diffs.push("missing-ledger tick got no response");
    } else if (!response.ok) {
      diffs.push(`missing-ledger tick reply failed v1 validation: ${response.detail}`);
    } else if (response.message.type !== "tick_decisions") {
      diffs.push(`missing-ledger tick expected tick_decisions, got ${canonical(response.message)}`);
    } else if (response.message.decisions.ledgerInputs !== undefined) {
      diffs.push("missing ledger still returned ledgerInputs");
    }
    missing.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    await missing.exited(3_000);
  } finally {
    missing.kill();
  }
  return diffs;
}

// oxlint-disable-next-line complexity -- one driver covers every generated ledger (complete + degraded heartbeat) plus the fail-open leg.
async function orchestratorLedgerDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const fixture = JSON.parse(
    readFileSync(ORCHESTRATOR_LEDGER_FIXTURE_PATH, "utf8"),
  ) as OrchestratorLedgerFixture;
  for (const entry of fixture.ledgers) {
    diffs.push(...(await orchestratorLedgerRunDiffs(bin, fixture, entry)));
  }
  return diffs;
}

// S4a: the stateless candidate-gate decision assembly round-trip. Every case
// in the generated candidate-gate fixture is sent as one `candidate_gate_inputs`
// item and the assembled verdict must match the TS oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function candidateGateDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(CANDIDATE_GATE_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildCandidateGateFixture
  >;
  const regenerated = buildCandidateGateFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "candidate-gate fixture is stale — run bun run scripts/blood/gen-candidate-gate-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`candidate-gate orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`candidate-gate orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "candidate_gate_inputs",
      v: 1,
      seq: 1,
      items: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage();
    if (verdictsResponse === null) {
      diffs.push("candidate_gate_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`candidate_gate_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "candidate_gate_verdicts") {
      diffs.push(
        `candidate_gate_inputs expected candidate_gate_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`candidate_gate_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `candidate_gate_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`candidate_gate_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.passed !== c.expected.passed ||
            canonical(result.failures) !== canonical(c.expected.failures) ||
            result.fee_il_passes !== c.expected.fee_il_passes ||
            result.volume_auth_passes !== c.expected.volume_auth_passes ||
            result.bin_utilization_passes !== c.expected.bin_utilization_passes ||
            result.tvl_passes !== c.expected.tvl_passes
          ) {
            diffs.push(
              `candidate_gate_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "candidate_gate_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed candidate_gate_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed candidate_gate_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed candidate_gate_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`candidate-gate shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4b: the stateless exit-ladder decision assembly round-trip. Every case in
// the generated exit-ladder fixture is sent as one `exit_ladder_inputs` item
// and the assembled ladder must match the TS oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function exitLadderDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(EXIT_LADDER_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildExitLadderFixture
  >;
  const regenerated = buildExitLadderFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "exit-ladder fixture is stale — run bun run scripts/blood/gen-exit-ladder-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`exit-ladder orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`exit-ladder orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "exit_ladder_inputs",
      v: 1,
      seq: 1,
      ladderItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage();
    if (verdictsResponse === null) {
      diffs.push("exit_ladder_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`exit_ladder_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "exit_ladder_verdicts") {
      diffs.push(
        `exit_ladder_inputs expected exit_ladder_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`exit_ladder_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `exit_ladder_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`exit_ladder_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            result.confidence_ppm !== c.expected.confidence_ppm ||
            canonical(result.fired) !== canonical(c.expected.fired)
          ) {
            diffs.push(
              `exit_ladder_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "exit_ladder_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed exit_ladder_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed exit_ladder_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed exit_ladder_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`exit-ladder shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4c: the stateless exit-ordering decision assembly round-trip. Every case in
// the generated exit-ordering fixture is sent as one `exit_ordering_inputs`
// item and the assembled decision must match the TS oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function exitOrderingDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(EXIT_ORDERING_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildExitOrderingFixture
  >;
  const regenerated = buildExitOrderingFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "exit-ordering fixture is stale — run bun run scripts/blood/gen-exit-ordering-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`exit-ordering orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`exit-ordering orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "exit_ordering_inputs",
      v: 1,
      seq: 1,
      orderingItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage(10_000);
    if (verdictsResponse === null) {
      diffs.push("exit_ordering_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`exit_ordering_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "exit_ordering_verdicts") {
      diffs.push(
        `exit_ordering_inputs expected exit_ordering_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`exit_ordering_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `exit_ordering_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`exit_ordering_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            result.confidence_ppm !== c.expected.confidence_ppm ||
            canonical(result.deterministic_fired) !== canonical(c.expected.deterministic_fired) ||
            canonical(result.economic_fired) !== canonical(c.expected.economic_fired)
          ) {
            diffs.push(
              `exit_ordering_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "exit_ordering_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed exit_ordering_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed exit_ordering_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed exit_ordering_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`exit-ordering shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4d: the stateless enter-quality decision assembly round-trip. Every case in
// the generated enter-quality fixture is sent as one `enter_quality_inputs`
// item and the assembled decision must match the TS oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function enterQualityDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(ENTER_QUALITY_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildEnterQualityFixture
  >;
  const regenerated = buildEnterQualityFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "enter-quality fixture is stale — run bun run scripts/blood/gen-enter-quality-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`enter-quality orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`enter-quality orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "enter_quality_inputs",
      v: 1,
      seq: 1,
      qualityItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage(10_000);
    if (verdictsResponse === null) {
      diffs.push("enter_quality_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`enter_quality_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "enter_quality_verdicts") {
      diffs.push(
        `enter_quality_inputs expected enter_quality_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`enter_quality_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `enter_quality_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`enter_quality_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            canonical(result.fired) !== canonical(c.expected.fired)
          ) {
            diffs.push(
              `enter_quality_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "enter_quality_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed enter_quality_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed enter_quality_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed enter_quality_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`enter-quality shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4e: the stateless capacity-style ENTER skip ladder decision assembly
// round-trip. Every case in the generated enter-skip fixture is sent as one
// `enter_skip_inputs` item and the assembled decision must match the TS oracle
// exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function enterSkipDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(ENTER_SKIP_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildEnterSkipFixture
  >;
  const regenerated = buildEnterSkipFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "enter-skip fixture is stale — run bun run scripts/blood/gen-enter-skip-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`enter-skip orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`enter-skip orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "enter_skip_inputs",
      v: 1,
      seq: 1,
      skipItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage(10_000);
    if (verdictsResponse === null) {
      diffs.push("enter_skip_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`enter_skip_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "enter_skip_verdicts") {
      diffs.push(
        `enter_skip_inputs expected enter_skip_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`enter_skip_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `enter_skip_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`enter_skip_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            canonical(result.fired) !== canonical(c.expected.fired)
          ) {
            diffs.push(
              `enter_skip_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "enter_skip_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed enter_skip_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed enter_skip_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed enter_skip_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`enter-skip shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4f: the stateless rebalance-lane decision assembly round-trip. Every case
// in the generated rebalance-lane fixture is sent as one
// `rebalance_lane_inputs` item and the assembled decision must match the TS
// oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function rebalanceLaneDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(REBALANCE_LANE_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildRebalanceLaneFixture
  >;
  const regenerated = buildRebalanceLaneFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "rebalance-lane fixture is stale — run bun run scripts/blood/gen-rebalance-lane-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`rebalance-lane orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`rebalance-lane orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "rebalance_lane_inputs",
      v: 1,
      seq: 1,
      laneItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage(10_000);
    if (verdictsResponse === null) {
      diffs.push("rebalance_lane_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`rebalance_lane_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "rebalance_lane_verdicts") {
      diffs.push(
        `rebalance_lane_inputs expected rebalance_lane_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`rebalance_lane_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `rebalance_lane_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`rebalance_lane_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            canonical(result.fired) !== canonical(c.expected.fired)
          ) {
            diffs.push(
              `rebalance_lane_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "rebalance_lane_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed rebalance_lane_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed rebalance_lane_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed rebalance_lane_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`rebalance-lane shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4g: the stateless launch-lane decision assembly round-trip. Every case in
// the generated launch-lane fixture is sent as one `launch_lane_inputs` item
// and the assembled decision must match the TS oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function launchLaneDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(LAUNCH_LANE_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildLaunchLaneFixture
  >;
  const regenerated = buildLaunchLaneFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "launch-lane fixture is stale — run bun run scripts/blood/gen-launch-lane-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`launch-lane orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`launch-lane orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "launch_lane_inputs",
      v: 1,
      seq: 1,
      launchItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage(10_000);
    if (verdictsResponse === null) {
      diffs.push("launch_lane_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`launch_lane_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "launch_lane_verdicts") {
      diffs.push(
        `launch_lane_inputs expected launch_lane_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`launch_lane_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `launch_lane_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`launch_lane_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            canonical(result.fired) !== canonical(c.expected.fired)
          ) {
            diffs.push(
              `launch_lane_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "launch_lane_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed launch_lane_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed launch_lane_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed launch_lane_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`launch-lane shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S4h: the stateless weighted-score ordering decision assembly round-trip.
// Every case in the generated weighted-score fixture is sent as one
// `weighted_score_inputs` item and the assembled decision must match the TS
// oracle exactly.
// oxlint-disable-next-line complexity -- one parity driver covers the fixture, round-trip and fail-closed legs.
async function weightedScoreDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const committed = JSON.parse(readFileSync(WEIGHTED_SCORE_FIXTURE_PATH, "utf8")) as ReturnType<
    typeof buildWeightedScoreFixture
  >;
  const regenerated = buildWeightedScoreFixture();
  if (canonical(committed) !== canonical(regenerated)) {
    diffs.push(
      "weighted-score fixture is stale — run bun run scripts/blood/gen-weighted-score-fixtures.ts",
    );
  }
  const fixture = committed;
  const child = new OrchestratorChild(bin);
  try {
    const readyResponse = await child.nextMessage();
    if (readyResponse === null) {
      diffs.push(`weighted-score orchestrator did not emit ready (stderr: ${child.stderrTail})`);
      return diffs;
    }
    if (!readyResponse.ok || readyResponse.message.type !== "orchestrator_ready") {
      diffs.push(`weighted-score orchestrator ready invalid: ${canonical(readyResponse)}`);
      return diffs;
    }
    child.send({
      type: "scheduler_config",
      v: 1,
      scanIntervalMs: 60_000,
      firstTickAtMs: 1000,
      resumeSeq: 0,
      riskSubTickMs: 0,
    });
    child.send({
      type: "weighted_score_inputs",
      v: 1,
      seq: 1,
      weightedItems: fixture.cases.map((c) => ({ key: c.name, input: c.input })),
    });
    const verdictsResponse = await child.nextMessage(10_000);
    if (verdictsResponse === null) {
      diffs.push("weighted_score_inputs got no response");
    } else if (!verdictsResponse.ok) {
      diffs.push(`weighted_score_inputs reply failed v1 validation: ${verdictsResponse.detail}`);
    } else if (verdictsResponse.message.type !== "weighted_score_verdicts") {
      diffs.push(
        `weighted_score_inputs expected weighted_score_verdicts, got ${canonical(verdictsResponse.message)}`,
      );
    } else {
      const message = verdictsResponse.message;
      if (message.seq !== 1) diffs.push(`weighted_score_inputs seq echo ${String(message.seq)}`);
      const results = message.results;
      if (results.length !== fixture.cases.length) {
        diffs.push(
          `weighted_score_inputs returned ${results.length} verdicts for ${fixture.cases.length} cases`,
        );
      } else {
        for (let index = 0; index < fixture.cases.length; index += 1) {
          const c = fixture.cases[index];
          const result = results[index];
          if (c === undefined || result === undefined) continue;
          if (result.key !== c.name) {
            diffs.push(`weighted_score_inputs row ${index} key ${result.key} !== ${c.name}`);
            continue;
          }
          if (
            result.winner !== c.expected.winner ||
            result.action !== c.expected.action ||
            canonical(result.fired) !== canonical(c.expected.fired)
          ) {
            diffs.push(
              `weighted_score_inputs ${c.name}: blood ${canonical(result)} !== expected ${canonical(c.expected)}`,
            );
          }
        }
      }
    }

    child.send({ type: "weighted_score_inputs", v: 1, seq: 2 });
    const malformedResponse = await child.nextMessage();
    if (malformedResponse === null) {
      diffs.push("malformed weighted_score_inputs got no response");
    } else if (!malformedResponse.ok) {
      diffs.push(
        `malformed weighted_score_inputs reply failed v1 validation: ${malformedResponse.detail}`,
      );
    } else if (
      malformedResponse.message.type !== "tick_aborted" ||
      malformedResponse.message.reason !== "invalid_input"
    ) {
      diffs.push(
        `malformed weighted_score_inputs did not fail closed: ${canonical(malformedResponse.message)}`,
      );
    }

    child.send({ type: "shutdown", v: 1, reason: "parity", drainDeadlineMs: 100 });
    const exitCode = await child.exited(3_000);
    if (exitCode !== 0) diffs.push(`weighted-score shutdown exit code ${String(exitCode)}`);
  } finally {
    child.kill();
  }
  return diffs;
}

// S5: the production primary-mode path (PRISM_BLOOD_ORCHESTRATOR=primary)
// against the real binary — every assembly + the scheduler plan must return
// the TS oracle verdict with zero fallbacks.
// oxlint-disable-next-line complexity -- one parity driver covers all nine primary resolutions.
async function primaryModeDiffs(bin: string): Promise<Diff[]> {
  const diffs: Diff[] = [];
  const shadow = startBloodOrchestratorShadow({
    binary: bin,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      PRISM_BLOOD_ORCHESTRATOR: "primary",
    },
    scanIntervalMs: 60_000,
    riskSubTickMs: 10_000,
    paperTrading: true,
    log: () => {},
  });
  if (shadow === null) return ["primary mode did not start against the real binary"];
  try {
    const candidate = {
      feeIlKnown: true,
      feeIlRatioPpm: 2_000_000,
      minFeeIlRatioPpm: 1_000_000,
      volumeAuthKnown: true,
      volumeAuthMilli: 900,
      minVolumeAuthMilli: 850,
      binUtilKnown: true,
      binUtilActive: 600,
      binUtilTotal: 1_000,
      binUtilThresholdBps: 4_000,
      tvlMicro: 60_000_000_000n,
      candidateTvlFloorMicro: 20_000_000_000n,
    };
    const gate = await resolveBloodOrchestratorCandidateGate({
      input: candidate,
      tsVerdict: { passed: true, failures: [] },
    });
    if (!gate.passed || gate.failures.length !== 0) {
      diffs.push(`primary candidate-gate verdict ${canonical(gate)}`);
    }
    const ladderInput = { gates: { ...emptyExitLadderGates(), "fee-il": true } };
    const ladder = await resolveBloodOrchestratorExitLadder({
      input: ladderInput,
      tsVerdict: evaluateExitLadderOracle(ladderInput),
    });
    if (canonical(ladder) !== canonical(evaluateExitLadderOracle(ladderInput))) {
      diffs.push(`primary exit-ladder verdict ${canonical(ladder)}`);
    }
    const orderingInput = {
      bonusForced: false,
      bonusActive: false,
      makerUnwindActive: false,
      poolStateFresh: true,
      scaleIn: false,
      deterministic: { ...emptyDeterministicExitGates(), "loss-cap": true },
      economic: emptyExitLadderGates(),
    };
    const ordering = await resolveBloodOrchestratorExitOrdering({
      input: orderingInput,
      tsVerdict: evaluateExitOrderingOracle(orderingInput),
    });
    if (canonical(ordering) !== canonical(evaluateExitOrderingOracle(orderingInput))) {
      diffs.push(`primary exit-ordering verdict ${canonical(ordering)}`);
    }
    const qualityInput = { ...emptyEnterQualityGates(), "ta-gate": true };
    const quality = await resolveBloodOrchestratorEnterQuality({
      input: qualityInput,
      tsVerdict: evaluateEnterQualityOracle(qualityInput),
    });
    if (canonical(quality) !== canonical(evaluateEnterQualityOracle(qualityInput))) {
      diffs.push(`primary enter-quality verdict ${canonical(quality)}`);
    }
    const skipInput = { ...emptyEnterSkipGates(), "bin-crowding": true };
    const skip = await resolveBloodOrchestratorEnterSkip({
      input: skipInput,
      tsVerdict: evaluateEnterSkipOracle(skipInput),
    });
    if (canonical(skip) !== canonical(evaluateEnterSkipOracle(skipInput))) {
      diffs.push(`primary enter-skip verdict ${canonical(skip)}`);
    }
    const laneInput = { ...emptyRebalanceLaneBranches(), exit: true };
    const lane = await resolveBloodOrchestratorRebalanceLane({
      input: laneInput,
      tsVerdict: evaluateRebalanceLaneOracle(laneInput),
    });
    if (canonical(lane) !== canonical(evaluateRebalanceLaneOracle(laneInput))) {
      diffs.push(`primary rebalance-lane verdict ${canonical(lane)}`);
    }
    const launchInput = { ...emptyLaunchLaneBranches(), "launch-tp": true };
    const launch = await resolveBloodOrchestratorLaunchLane({
      input: launchInput,
      tsVerdict: evaluateLaunchLaneOracle(launchInput),
    });
    if (canonical(launch) !== canonical(evaluateLaunchLaneOracle(launchInput))) {
      diffs.push(`primary launch-lane verdict ${canonical(launch)}`);
    }
    const scoreInput = {
      candidateGatesPassed: true,
      entryScorePpm: 900_000,
      thresholdPpm: 800_000,
    };
    const score = await resolveBloodOrchestratorWeightedScore({
      input: scoreInput,
      tsVerdict: evaluateWeightedScoreOracle(scoreInput),
    });
    if (canonical(score) !== canonical(evaluateWeightedScoreOracle(scoreInput))) {
      diffs.push(`primary weighted-score verdict ${canonical(score)}`);
    }
    const plan = await resolveBloodOrchestratorSchedule({
      nowMs: 11_000,
      nextStartAtMs: 61_000,
      cycleInFlight: false,
      trackedPositions: 2,
      shuttingDown: false,
      scanIntervalMs: 60_000,
      riskSubTickMs: 10_000,
    });
    if (plan.kind !== "risk_subtick" || plan.wakeAtMs !== 21_000 || !plan.runRiskSubTick) {
      diffs.push(`primary scheduler plan ${canonical(plan)}`);
    }
    if (shadow.primaryDecisions() !== 9) {
      diffs.push(`primary decisions ${shadow.primaryDecisions()} !== 9`);
    }
    if (shadow.primaryFallbacks() !== 0) {
      diffs.push(`primary fallbacks ${shadow.primaryFallbacks()} !== 0`);
    }
    const labelCounts = shadow.primaryByLabelCounters();
    const expectedLabels = [
      "candidate-gate",
      "exit-ladder",
      "exit-ordering",
      "enter-quality",
      "enter-skip",
      "rebalance-lane",
      "launch-lane",
      "weighted-score",
      "schedule",
    ] as const;
    for (const label of expectedLabels) {
      const counters = labelCounts[label];
      if (counters.decisions !== 1 || counters.mismatches !== 0 || counters.fallbacks !== 0) {
        diffs.push(`primary ${label} counters ${canonical(counters)}`);
      }
    }
  } finally {
    await stopBloodOrchestratorShadow();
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
  const ledger = await orchestratorLedgerDiffs(bin);
  const candidateGate = await candidateGateDiffs(bin);
  const exitLadder = await exitLadderDiffs(bin);
  const exitOrdering = await exitOrderingDiffs(bin);
  const enterQuality = await enterQualityDiffs(bin);
  const enterSkip = await enterSkipDiffs(bin);
  const rebalanceLane = await rebalanceLaneDiffs(bin);
  const launchLane = await launchLaneDiffs(bin);
  const weightedScore = await weightedScoreDiffs(bin);
  const primary = await primaryModeDiffs(bin);
  return [
    { label: "orchestrator blood parity", diffs: protocol },
    { label: "orchestrator unknown-family fail-closed", diffs: unknownFamily },
    { label: "orchestrator ledger read-only inputs", diffs: ledger },
    { label: "orchestrator candidate-gate decision assembly", diffs: candidateGate },
    { label: "orchestrator exit-ladder decision assembly", diffs: exitLadder },
    { label: "orchestrator exit-ordering decision assembly", diffs: exitOrdering },
    { label: "orchestrator enter-quality decision assembly", diffs: enterQuality },
    { label: "orchestrator enter-skip decision assembly", diffs: enterSkip },
    { label: "orchestrator rebalance-lane decision assembly", diffs: rebalanceLane },
    { label: "orchestrator launch-lane decision assembly", diffs: launchLane },
    { label: "orchestrator weighted-score decision assembly", diffs: weightedScore },
    { label: "orchestrator primary mode (S5)", diffs: primary },
  ];
}
