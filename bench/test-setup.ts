import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import { bloodBinaryPath } from "../engine/blood-binary-path.js";
import { setGeckoRequestIntervalMsForTest } from "../engine/gecko-pacer.js";

// Phase 4 Blood-primary families use the kernel worker as the sole
// implementation and are evaluated without the opt-in worker flag. Tests run
// without a Blood toolchain, so when no real binary resolves point
// PRISM_BLOOD_BIN at the serve-protocol shim that answers all primary families
// from their frozen fixtures / parity oracles. Explicit env overrides in
// individual tests still take precedence.
if (!process.env.PRISM_BLOOD_BIN && bloodBinaryPath(process.env) === null) {
  const shim = fileURLToPath(new URL("./fixtures/blood-ta-enter-shim.ts", import.meta.url));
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
