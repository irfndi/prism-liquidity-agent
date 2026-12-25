import { Command } from "commander";
import {
  sendHeartbeatPing,
  type HeartbeatMode,
  type HeartbeatPingResult,
  type HeartbeatStatus,
} from "../engine/heartbeat.js";

interface HeartbeatCliOptions {
  readonly json?: boolean;
  readonly endpoint?: string;
  readonly mode?: string;
  readonly status?: string;
}

function resolveHeartbeatCliOptions(options: HeartbeatCliOptions) {
  const mode: HeartbeatMode | undefined =
    options.mode === "live" || options.mode === "paper" ? options.mode : undefined;
  const status: HeartbeatStatus = options.status === "stopped" ? "stopped" : "running";
  return { mode, status };
}

function printHeartbeatResult(json: boolean, result: HeartbeatPingResult): void {
  if (json) {
    console.log(JSON.stringify({ command: "heartbeat", ...result }, null, 2));
    return;
  }
  if (result.skipped) {
    console.log(`Heartbeat skipped (${result.reason ?? "not configured"}).`);
    return;
  }
  if (result.ok) {
    console.log("Heartbeat sent.");
    return;
  }
  console.error(`Heartbeat failed: ${result.error ?? "unknown error"}`);
}

export const heartbeatCommand = new Command("heartbeat")
  .description("Send one opt-in dead-man's-switch heartbeat ping (fail-open)")
  .option("--endpoint <url>", "Explicit HTTPS heartbeat endpoint (overrides env)")
  .option("--mode <mode>", "paper | live")
  .option("--status <status>", "running | stopped", "running")
  .option("-j, --json", "Emit JSON")
  .action(async (options: HeartbeatCliOptions) => {
    const resolved = resolveHeartbeatCliOptions(options);
    const result = await sendHeartbeatPing({
      endpoint: options.endpoint,
      mode: resolved.mode,
      status: resolved.status,
      env: process.env,
    });
    printHeartbeatResult(options.json === true, result);
    if (!result.ok && !result.skipped) process.exitCode = 1;
  });
