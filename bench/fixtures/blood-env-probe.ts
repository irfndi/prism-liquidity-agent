#!/usr/bin/env bun
/**
 * Test-only Blood `serve` stand-in that echoes its own process environment.
 * Used by `bench/blood-custody.test.ts` to prove the spawn scrubber works on a
 * real child process (not just a pure function).
 */
import { createInterface } from "node:readline";

interface ServeRequest {
  id?: string | null;
  family?: string;
  batch?: unknown[];
}

const processEnv: Record<string, string> = {};
for (const [key, value] of Object.entries(process.env)) {
  if (value !== undefined) processEnv[key] = value;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (line.trim().length === 0) return;
  // SAFETY: the probe reads only the optional NDJSON fields defaulted below.
  const request = JSON.parse(line) as ServeRequest;
  const family = request.family ?? "env";
  const doc = {
    env: processEnv,
    argv: process.argv.slice(2),
    pid: process.pid,
  };
  const result = JSON.stringify(doc);
  const id = request.id ?? null;
  if (Array.isArray(request.batch)) {
    const results = request.batch.map(() => ({ family, ok: true, result }));
    process.stdout.write(`${JSON.stringify({ id, ok: true, count: results.length, results })}\n`);
    return;
  }
  process.stdout.write(`${JSON.stringify({ id, family, ok: true, result })}\n`);
});
