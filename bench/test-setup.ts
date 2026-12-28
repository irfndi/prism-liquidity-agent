import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";

// Phase 4 primary Blood families (market-gate, downtrend-guard) fail closed
// when no kernel worker/binary can serve. Tests run without a Blood toolchain,
// so point the default resolver at a test-only NDJSON stand-in that answers
// those two families from the frozen parity oracle. Explicit env overrides in
// individual tests still take precedence.
if (!process.env.PRISM_BLOOD_BIN) {
  const shim = path.join(os.tmpdir(), `prism-test-blood-kernels-${process.pid}.sh`);
  const script = path.resolve(import.meta.dirname, "../scripts/blood/fake-kernels-serve.ts");
  fs.writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, {
    mode: 0o755,
  });
  fs.chmodSync(shim, 0o755);
  process.env.PRISM_BLOOD_BIN = shim;
}

// Program-cycle tests do not stub GeckoTerminal OHLCV (they rely on the live
// request failing fast and the caller failing open). The shared keyless pacer
// would otherwise sleep 2.1s between those test requests and push a scan cycle
// past runProgramCycle's fallback timeout. Pacing tests set their own interval.
setGeckoRequestIntervalMsForTest(0);

// AX-PERF: tests previously appended every log line to the LIVE
// logs/audit-trail.jsonl (the polluted 41 MB trail in the dev checkout is
// mostly test fixtures) and paid live-path IO on every emit. Redirect the
// log sink to a per-process tmp dir for the whole suite. The logger
// resolves its path lazily on first emit, so this applies regardless of
// import order. Subprocess CLI tests inherit the env (harmless: their
// sandboxed HOME/assertions do not depend on the log location).
if (!process.env.PRISM_LOGS_DIR) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `prism-test-logs-${process.pid}-`));
  process.env.PRISM_LOGS_DIR = dir;
}

// The `[ta-gate]` ENTER damper is Blood-primary; test shards run without the
// Blood toolchain, so point PRISM_BLOOD_BIN at a serve-protocol shim that
// answers the frozen `ta_enter_blocked` kernel when no real binary resolves.
// Tests that exercise worker failure paths pass their own env/worker.
if (!process.env.PRISM_BLOOD_BIN && bloodBinaryPath(process.env) === null) {
  const shim = fileURLToPath(new URL("./fixtures/blood-ta-enter-shim.ts", import.meta.url));
  fs.chmodSync(shim, 0o755);
  process.env.PRISM_BLOOD_BIN = shim;
}
