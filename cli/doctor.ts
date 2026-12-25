import { Command } from "commander";
import { getCurrentVersion } from "../engine/version.js";
import { isSourceInstall } from "../engine/install-method.js";
import { getPrismConfigDir } from "../engine/paths.js";
import { redactSecrets } from "../engine/logger.js";
import {
  check,
  type DoctorCheck,
  type DoctorOptions,
  type DoctorReport,
} from "./lib/doctor-core.js";
import {
  checkConfig,
  checkRegistration,
  collectLocalChecks,
  loadEffectiveDoctorConfig,
} from "./lib/doctor-local.js";
import {
  checkHeliusApiKey,
  checkPriceProviders,
  checkPublicDataProviders,
  checkRpcConnectivity,
  checkWallet,
} from "./lib/doctor-rpc.js";
import { checkSystemOne, checkTelemetry } from "./lib/doctor-systemone.js";
import { checkAlertSinks } from "./lib/doctor-alerts.js";
import { checkMinViableBookForConfig } from "./lib/doctor-book.js";

export { isPaperTrading, type DoctorCheck, type DoctorReport } from "./lib/doctor-core.js";
export {
  checkDirectory,
  checkFilePermissions,
  checkMemory,
  checkNativeBindings,
  checkRuntime,
  checkSqliteIntegrity,
  checkStaleLockfile,
  checkTxHistoryRpcConfig,
  type TxHistoryDoctorConfig,
  type LoadedDoctorConfig,
} from "./lib/doctor-local.js";
export {
  checkHeliusApiKey,
  isNonHeliusPrimary,
  probeRpcEndpoint,
  probeTransportError,
} from "./lib/doctor-rpc.js";
export {
  FALLEN_ANGEL_PREREQ_MESSAGE,
  checkCapitalDeploymentConfig,
  checkConfigVersion,
  checkConfigWarnings,
  checkEntryCapConfig,
  checkPrismShadowedConfig,
  checkPrismTomlConfig,
  checkProfileDataDirPairing,
  fallenAngelPrereqCheck,
  findRetiredConfigKeys,
  findUnknownConfigKeys,
  findUnknownProcessEnvKeys,
  type CapitalDeploymentDoctorConfig,
  type EntryCapDoctorConfig,
  type UnknownKeysByLayer,
} from "./lib/doctor-config.js";
export { checkSystemOne, type DoctorSystemOneRuntimeConfig } from "./lib/doctor-systemone.js";

async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const fix = options.fix === true;
  const checks = collectLocalChecks(fix, isSourceInstall(getPrismConfigDir()));
  const loadedConfig = await loadEffectiveDoctorConfig();
  if (options.skipNetwork === true) {
    // Offline/sandbox runs: live probes would FAIL on connectivity alone.
    // Report them as skipped warns so the local verdict stays meaningful.
    checks.push(
      check("rpc-connectivity", "warn", "Skipped (--skip-network)"),
      check("helius-api-key", "warn", "Skipped (--skip-network)"),
      check("public-data", "warn", "Skipped (--skip-network)"),
    );
  } else {
    const [rpcConnectivity, heliusApiKey] = await Promise.all([
      checkRpcConnectivity(),
      checkHeliusApiKey(),
    ]);
    checks.push(rpcConnectivity, heliusApiKey);
    checks.push(await checkPublicDataProviders());
  }
  checks.push(checkPriceProviders());
  checks.push(checkWallet());
  checks.push(checkSystemOne(process.env, loadedConfig.config ?? undefined));
  checks.push(checkAlertSinks(process.env, loadedConfig.config ?? undefined));
  checks.push(...(await checkConfig(loadedConfig)));
  checks.push(checkMinViableBookForConfig(loadedConfig.config));
  checks.push(await checkRegistration());
  checks.push(checkTelemetry());

  const safeChecks = checks.map((item) => ({ ...item, message: redactSecrets(item.message) }));
  const report: DoctorReport = {
    ok: safeChecks.every((item) => item.status !== "fail"),
    version: getCurrentVersion(),
    checks: safeChecks,
  };
  if (fix) {
    return {
      ...report,
      fixRequested: true,
      fixedCount: safeChecks.filter((c) => c.fixed === true).length,
    };
  }
  return report;
}

function formatCheckLine(item: DoctorCheck): string {
  const label = item.status === "pass" ? "PASS" : item.status === "warn" ? "WARN" : "FAIL";
  const suffix = item.fixed === true ? " [fixed]" : item.manual === true ? " [manual]" : "";
  return `${label} ${item.name}: ${item.message}${suffix}`;
}

function printHumanReport(report: DoctorReport): void {
  console.log(`Prism doctor ${report.version}`);
  for (const item of report.checks) console.log(formatCheckLine(item));
  if (report.fixRequested === true) {
    console.log(`Auto-fixed: ${report.fixedCount ?? 0} check(s).`);
    if (report.checks.some((item) => item.manual === true && item.status !== "pass")) {
      console.log("Manual-only issues above were not auto-fixed (see messages).");
    }
  }
  console.log(report.ok ? "Doctor passed." : "Doctor found blocking issues.");
}

export const doctorCommand = new Command("doctor")
  .description("Validate Prism installation, registration, providers, and local state")
  .option("--fix", "Create missing Prism directories and repair permissions")
  .option("--json", "Print machine-readable JSON")
  .option("--skip-network", "Skip live network probes (RPC/Helius/public-data); local checks only")
  .action(async (options: DoctorOptions) => {
    const report = await runDoctor(options);
    if (options.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printHumanReport(report);
    }
    if (!report.ok) process.exitCode = 1;
  });
