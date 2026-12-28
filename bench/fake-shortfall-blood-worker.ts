/**
 * Test harness only: a tiny stand-in for the `prism-blood-kernels serve`
 * worker that answers the `shortfall` family with the frozen integer
 * predicate. Test suites that drive guarded settlement cycles need a deciding
 * worker when the real Blood toolchain is not installed (CI test shards);
 * when a real binary is available it is used unchanged.
 */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";

const FAKE_WORKER_SOURCE = `#!/usr/bin/env bun
const decoder = new TextDecoder();
let buffer = "";
const reply = (line: string) => {
  const req = JSON.parse(line);
  const args = JSON.parse(req.args);
  const cases = Array.isArray(args.cases) ? args.cases : [];
  const rows = cases.map((c) => {
    const spot = BigInt(c.spot_fixed ?? 0);
    const quoted = BigInt(c.quoted_fixed ?? 0);
    const maxBps = BigInt(c.max_bps ?? 0);
    const blocked =
      spot !== 0n && quoted < spot && maxBps * spot < (spot - quoted) * 10000n;
    return { name: c.name, blocked };
  });
  process.stdout.write(
    JSON.stringify({
      id: req.id,
      family: req.family,
      ok: true,
      result: JSON.stringify(rows),
    }) + "\\n",
  );
};
process.stdin.on("data", (chunk) => {
  buffer += decoder.decode(chunk, { stream: true });
  let newline = buffer.indexOf("\\n");
  while (newline >= 0) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (line.length > 0) reply(line);
    newline = buffer.indexOf("\\n");
  }
});
`;

let cachedPath: string | null = null;

/**
 * Point `PRISM_BLOOD_BIN` at a fake shortfall worker unless a real Blood
 * binary already resolves. Safe to call from multiple suites in one process.
 */
export function ensureFakeShortfallBloodBinary(): string | null {
  if (bloodBinaryPath(process.env) !== null) return process.env["PRISM_BLOOD_BIN"] ?? null;
  if (cachedPath === null) {
    const dir = mkdtempSync(join(tmpdir(), "prism-fake-shortfall-blood-"));
    const path = join(dir, "prism-blood-kernels");
    writeFileSync(path, FAKE_WORKER_SOURCE, "utf8");
    chmodSync(path, 0o755);
    cachedPath = path;
  }
  process.env["PRISM_BLOOD_BIN"] = cachedPath;
  return cachedPath;
}
