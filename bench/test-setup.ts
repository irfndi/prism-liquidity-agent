import fs from "fs";
import os from "os";
import path from "path";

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
