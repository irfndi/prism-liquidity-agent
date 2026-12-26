import "./load-env.js";
import fs from "fs";
import path from "path";
import { gzipSync } from "node:zlib";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { program, buildLayer } from "./program.js";
import { ConfigService, ConfigLive, type AppConfig } from "./config-service.js";
import { requestConfigReload } from "./config/hot-reload.js";
import { diagnoseEntryCapConflicts, formatEntryCapConflict } from "./config-conflicts.js";
import {
  AUDIT_LOG_MAX_FILES,
  AUDIT_TRAIL_MAX_BYTES,
  createLogger,
  installOutputRedaction,
  isSanitizedOutputWrite,
  redactSecrets,
} from "./logger.js";
import { installWireMeter, setWireMeterEnabled } from "./wire-meter.js";
import { errorReporter } from "./error-reporter.js";
import { getCurrentVersion } from "./version.js";
import {
  getPrismConfigDir,
  getPrismDataDir,
  getPrismDbPath,
  getPrismEnvPath,
  getPrismLogsDir,
} from "./paths.js";

function rotateEngineLog(logPath: string): void {
  // Bounded startup rotation, gzip-compressed and count-capped like the
  // audit trail so engine.log can never accumulate unbounded disk space.
  try {
    if (fs.statSync(logPath).size < AUDIT_TRAIL_MAX_BYTES) return;
  } catch {
    return; // Absent on first run.
  }
  try {
    if (AUDIT_LOG_MAX_FILES === 0) {
      fs.rmSync(logPath, { force: true });
      return;
    }
    const compressed = gzipSync(fs.readFileSync(logPath));
    fs.rmSync(`${logPath}.${AUDIT_LOG_MAX_FILES}.gz`, { force: true });
    for (let index = AUDIT_LOG_MAX_FILES - 1; index >= 1; index -= 1) {
      const source = `${logPath}.${index}.gz`;
      const destination = `${logPath}.${index + 1}.gz`;
      if (!fs.existsSync(source)) continue;
      fs.renameSync(source, destination);
      try {
        fs.chmodSync(destination, 0o600);
      } catch {
        // Best-effort permission hardening.
      }
    }
    const archived = `${logPath}.1.gz`;
    const staging = `${archived}.tmp`;
    fs.writeFileSync(staging, compressed, { mode: 0o600 });
    try {
      fs.chmodSync(staging, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
    fs.renameSync(staging, archived);
    try {
      fs.chmodSync(archived, 0o600);
    } catch {
      // Best-effort permission hardening.
    }
    fs.rmSync(logPath, { force: true });
  } catch {
    // Rotation unavailable — append proceeds.
  }
}

function isStringStreamChunk(chunk: string | Uint8Array): chunk is string {
  return Object.prototype.toString.call(chunk) === "[object String]";
}

function redactStreamChunk(chunk: string | Uint8Array, encoding?: BufferEncoding): string {
  try {
    if (isStringStreamChunk(chunk)) return isSanitizedOutputWrite() ? chunk : redactSecrets(chunk);
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const text = buffer.toString(encoding ?? "utf8");
    return isSanitizedOutputWrite() ? text : redactSecrets(text);
  } catch {
    return isStringStreamChunk(chunk) ? chunk : Buffer.from(chunk).toString("utf8");
  }
}

function redirectStdoutStderrToFile(): void {
  const logsDir = getPrismLogsDir();
  fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
  const logPath = path.join(logsDir, "engine.log");
  rotateEngineLog(logPath);
  try {
    const fd = fs.openSync(logPath, "a", 0o600);
    fs.closeSync(fd);
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Best-effort: stream creation below reports real failures.
  }
  const stream = fs.createWriteStream(logPath, { flags: "a", mode: 0o600 });
  try {
    fs.chmodSync(logPath, 0o600);
  } catch {
    // Best-effort permission hardening.
  }

  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const originalStdoutWrite = process.stdout.write.bind(process.stdout) as (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding,
    cb?: (error?: Error | null) => void,
  ) => boolean;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const originalStderrWrite = process.stderr.write.bind(process.stderr) as (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding,
    cb?: (error?: Error | null) => void,
  ) => boolean;
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  const streamWrite = stream.write.bind(stream) as (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding,
    cb?: (error?: Error | null) => void,
  ) => boolean;

  let streamBroken = false;

  stream.on("error", (err) => {
    if (streamBroken) return;
    streamBroken = true;
    // Restore original writers so a broken stream doesn't keep swallowing output.
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    process.stdout.write = originalStdoutWrite as typeof process.stdout.write;
    // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
    process.stderr.write = originalStderrWrite as typeof process.stderr.write;
    process.stderr.write(`[run-engine] log stream error: ${err.message}\n`);
  });

  function safeStreamWrite(chunk: string, encoding?: BufferEncoding): void {
    if (streamBroken) return;
    try {
      // Never forward the caller's callback to the mirror stream: the
      // callback belongs to the original stdout/stderr write and must fire
      // exactly once.
      streamWrite(chunk, encoding);
    } catch {
      // A broken log stream must never break the engine's own output path.
    }
  }

  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  process.stdout.write = function (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding,
    cb?: (error?: Error | null) => void,
  ): boolean {
    const redacted = redactStreamChunk(chunk, encoding);
    safeStreamWrite(redacted, encoding);
    return originalStdoutWrite(redacted, encoding, cb);
  } as typeof process.stdout.write;

  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  process.stderr.write = function (
    chunk: string | Uint8Array,
    encoding?: BufferEncoding,
    cb?: (error?: Error | null) => void,
  ): boolean {
    const redacted = redactStreamChunk(chunk, encoding);
    safeStreamWrite(redacted, encoding);
    return originalStderrWrite(redacted, encoding, cb);
  } as typeof process.stdout.write;
}

installOutputRedaction();
redirectStdoutStderrToFile();

function ensureError(cause: unknown): Error {
  // SAFETY: The surrounding runtime boundary establishes the asserted contract before this value is consumed.
  if ((cause as object) instanceof Error) {
    // SAFETY: This branch normalizes the caught cause to the Error contract before propagation.
    return cause as Error;
  }
  return new Error(String(cause));
}

export function runEngine(): Promise<void> {
  errorReporter.setAppVersion(getCurrentVersion());

  const logger = createLogger("run-engine");
  logger.info(`Prism engine starting — version ${getCurrentVersion()}`);
  logger.info(
    `Resolved paths: installDir=${process.env.PRISM_INSTALL_DIR ?? "(not set)"} configDir=${getPrismConfigDir()} dataDir=${getPrismDataDir()} envPath=${getPrismEnvPath()} dbPath=${getPrismDbPath()} logsDir=${getPrismLogsDir()}`,
  );

  let fatalExitScheduled = false;
  const flushAndExit = (exitCode: number): void => {
    if (fatalExitScheduled) return;
    fatalExitScheduled = true;
    setImmediate(() =>
      Effect.runFork(
        errorReporter
          .flushEffect(2_000)
          .pipe(Effect.ensuring(Effect.sync(() => process.exit(exitCode)))),
      ),
    );
  };

  process.on("uncaughtException", (err) => {
    errorReporter.report(ensureError(err), { severity: "critical" });
    logger.error("Uncaught exception:", err);
    flushAndExit(1);
  });

  process.on("unhandledRejection", (reason) => {
    const err = ensureError(reason);
    errorReporter.report(err, { severity: "critical" });
    logger.error("Unhandled promise rejection:", err);
    flushAndExit(1);
  });

  let config: AppConfig;
  try {
    config = Effect.runSync(
      Effect.gen(function* () {
        return yield* ConfigService;
      }).pipe(Effect.provide(ConfigLive)),
    );
  } catch (err) {
    // Config defects (e.g. malformed WATCHLIST_POOLS) die here as raw
    // Effect stacks; name the value, the file to fix, and the checker.
    const detail = err instanceof Error ? err.message : String(err);
    logger.error(
      `Configuration error: ${detail}\n` +
        `Fix the offending value in ${getPrismEnvPath()} (or your environment), then run 'prism doctor'.`,
    );
    process.exit(1);
  }

  // SIGHUP is a reload REQUEST, never an in-place mutation: the program swaps
  // only hot-reloadable fields at the next cycle boundary. Installing the
  // handler even when disabled keeps SIGHUP from terminating the daemon.
  process.on("SIGHUP", () => {
    if (config.configHotReloadEnabled === true) {
      logger.info("SIGHUP received — config reload queued for the next cycle boundary");
      requestConfigReload();
    } else {
      logger.warn("SIGHUP received — CONFIG_HOT_RELOAD_ENABLED is false; restart to apply config");
    }
  });

  // Startup entry-cap diagnostic (config-only/paper-basis; live equity is
  // checked once per process from the reconciled wallet inside program.ts).
  for (const conflict of diagnoseEntryCapConflicts({
    entrySizeFloorUsd: config.entrySizeFloorUsd,
    minEntrySizeUsd: config.minEntrySizeUsd,
    minEntrySizePct: config.minEntrySizePct,
    maxOpenPositions: config.maxOpenPositions,
    maxEntrySizeUsd: config.maxEntrySizeUsd,
    maxEntrySizePct: config.maxEntrySizePct,
    maxPerPoolAllocationPct: config.maxPerPoolAllocationPct,
    equityUsd: config.paperTrading ? config.paperPortfolioUsd : undefined,
    hotWindowEnabled: config.hotWindowEnabled,
    hotWindowEntrySizeUsd: config.hotWindowEntrySizeUsd,
    hotWindowMinSharePct: config.hotWindowMinSharePct,
    hotWindowMaxSharePct: config.hotWindowMaxSharePct,
    hotWindowMinPoolTvlUsd: config.hotWindowMinPoolTvlUsd,
    hotWindowMaxPoolTvlUsd: config.hotWindowMaxPoolTvlUsd,
    launchScanEnabled: config.launchScanEnabled,
    launchExecutionEnabled: config.launchExecutionEnabled,
    launchPositionMaxSizeUsd: config.launchPositionMaxSizeUsd,
    mintAuthorityRunnerEnabled: config.marketScanAllowMintAuthorityRunner,
    mintAuthorityRunnerMaxSizeUsd: config.marketScanMintAuthorityRunnerMaxSizeUsd,
    minRangeHalfWidthPct: config.minRangeHalfWidthPct,
  })) {
    logger.warn(`[entry-cap] ${formatEntryCapConflict(conflict)}`);
  }

  // Wire-byte meter (BR0): config controls the global fetch wrapper and the
  // adapter's injected RPC fetch through the same enable flag.
  setWireMeterEnabled(config.wireMeterEnabled ?? true);
  if (config.wireMeterEnabled !== false) installWireMeter();

  return Effect.runPromise(
    program.pipe(
      Effect.provide(buildLayer(config)),
      // catchCause (not catch) also handles Fiber.join interruption when
      // graceful SIGTERM interrupts the scheduler: exit cleanly instead of
      // rejecting runEngine and racing process.exit(1) via unhandledRejection.
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          if (Cause.hasInterruptsOnly(cause)) {
            logger.info("Engine interrupted — exiting cleanly");
            return;
          }
          const err = ensureError(Cause.squash(cause));
          errorReporter.report(err, { severity: "critical" });
          logger.error("Fatal error:", err);
          flushAndExit(1);
        }),
      ),
    ),
  );
}
