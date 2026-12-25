import { Database } from "bun:sqlite";
import { randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { Command } from "commander";
import { getPrismDbPath } from "../engine/paths.js";
import {
  buildTaxExport,
  renderTaxExport,
  type CostBasisMethod,
  type TaxCsvPreset,
  type TaxExportArtifact,
  type TaxExportFormat,
  type TaxExportOptions,
  type TaxExportReport,
  type TaxMode,
} from "../engine/tax-export.js";

interface ExportCliOptions {
  readonly tax?: boolean;
  readonly db?: string;
  readonly year?: string;
  readonly from?: string;
  readonly to?: string;
  readonly method?: string;
  readonly format?: string;
  readonly preset?: string;
  readonly mode?: string;
  readonly out?: string;
  readonly manifest?: boolean;
}

function parseChoice<T extends string>(
  value: string | undefined,
  fallback: T,
  allowed: readonly T[],
  flag: string,
): T {
  if (value === undefined) return fallback;
  const candidate = value.trim();
  for (const option of allowed) {
    if (option === candidate) return option;
  }
  throw new Error(`invalid ${flag} value "${candidate}" (expected one of: ${allowed.join(", ")})`);
}

function parseYear(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!/^\d{4}$/.test(trimmed)) {
    throw new Error(`invalid --year value "${value}" (expected a 4-digit UTC year)`);
  }
  return Number(trimmed);
}

function parseEngineOptions(options: ExportCliOptions): TaxExportOptions {
  const mode = parseChoice<TaxMode>(options.mode, "live", ["live", "paper", "all"], "--mode");
  const method = parseChoice<CostBasisMethod>(
    options.method,
    "fifo",
    ["fifo", "lifo", "hifo"],
    "--method",
  );
  const format = parseChoice<TaxExportFormat>(options.format, "csv", ["csv", "json"], "--format");
  const preset = parseChoice<TaxCsvPreset>(
    options.preset,
    "generic",
    ["generic", "koinly", "cointracker"],
    "--preset",
  );
  const year = parseYear(options.year);
  return {
    mode,
    method,
    format,
    preset,
    year: year ?? null,
    from: options.from ?? null,
    to: options.to ?? null,
  };
}

function writePrivateAtomic(filePath: string, content: string): void {
  const target = resolve(filePath);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true });
  const tmp = join(dir, `.${basename(target)}.${process.pid}.${randomUUID()}.tmp`);
  let fd: number | null = null;
  try {
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    chmodSync(tmp, 0o600);
    renameSync(tmp, target);
    chmodSync(target, 0o600);
  } catch (error) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Best-effort descriptor cleanup; the original error is rethrown below.
      }
    }
    try {
      unlinkSync(tmp);
    } catch {
      // Temp file may not exist yet.
    }
    throw error;
  }
}

function validateExportFlags(options: ExportCliOptions): void {
  if (options.tax !== true) {
    throw new Error("only the tax & accounting ledger export is supported — pass --tax");
  }
  if (options.manifest === true && (options.out === undefined || options.out.trim() === "")) {
    throw new Error("--manifest requires --out <path>");
  }
}

function loadReport(dbPath: string, engineOptions: TaxExportOptions): TaxExportReport {
  const db = new Database(dbPath, { readonly: true });
  try {
    return buildTaxExport(db, engineOptions);
  } finally {
    db.close();
  }
}

function emitArtifact(options: ExportCliOptions, artifact: TaxExportArtifact): void {
  if (options.out !== undefined && options.out.trim() !== "") {
    writePrivateAtomic(options.out, artifact.payload);
    if (options.manifest === true) {
      writePrivateAtomic(
        `${options.out}.manifest.json`,
        `${JSON.stringify(artifact.manifest, null, 2)}\n`,
      );
    }
    process.stderr.write(
      `Tax export written to ${options.out} (sha256 ${artifact.manifest.sha256})\n`,
    );
    return;
  }
  process.stdout.write(artifact.payload);
}

function runTaxExport(options: ExportCliOptions): void {
  validateExportFlags(options);
  const engineOptions = parseEngineOptions(options);
  const dbPath = options.db ?? process.env.SQLITE_DB_PATH ?? getPrismDbPath();
  if (!existsSync(dbPath)) throw new Error(`database not found: ${dbPath}`);
  const report = loadReport(dbPath, engineOptions);
  emitArtifact(options, renderTaxExport(report));
}

export const exportCommand = new Command("export")
  .description("Export audit-grade tax & accounting ledger (CSV/JSON + SHA-256 manifest)")
  .option("--tax", "Export the tax & accounting ledger (required)")
  .option("-d, --db <path>", "SQLite database path")
  .option("--year <YYYY>", "UTC calendar year to export")
  .option("--from <iso>", "UTC start date or timestamp (ISO 8601)")
  .option("--to <iso>", "UTC end date or timestamp (ISO 8601)")
  .option("--method <method>", "Cost-basis lot method: fifo, lifo, hifo", "fifo")
  .option("--format <format>", "Output format: csv or json", "csv")
  .option("--preset <preset>", "CSV preset: generic, koinly, cointracker", "generic")
  .option("--mode <mode>", "Ledger mode: live, paper, all", "live")
  .option("--out <path>", "Write output atomically to path (mode 0600)")
  .option("--manifest", "Write <path>.manifest.json alongside --out")
  .action((options: ExportCliOptions) => {
    try {
      runTaxExport(options);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`export failed: ${message}\n`);
      process.exitCode = 1;
    }
  });
