/**
 * `prism relay` — local pairing + status for the E2EE agent relay
 * (#896 Phase 2B). Nothing here deploys Cloudflare or runs in the scan loop;
 * the local engine works identically with the relay unpaired or unconfigured.
 */

import { Command } from "commander";
import { loadAuthSession } from "../engine/siws-auth.js";
import {
  completeRelayPairing,
  createRelayPairingOffer,
  createRelayPairingResponse,
  formatPairingBundle,
  loadRelayPairing,
  clearRelayPairing,
  relayPairingSummary,
  RelayCryptoError,
  type RelayPairingRecord,
  type RelayPairingSummary,
} from "../engine/relay-crypto.js";
import { RelayClientError, relayClientFromPairing } from "../engine/relay-client.js";

interface RelayCliResult {
  readonly ok: boolean;
  readonly command: "pair" | "status" | "unpair";
  readonly code?: string;
  readonly error?: string;
  readonly summary?: RelayPairingSummary;
  readonly offer?: string;
  readonly response?: string;
  readonly offerFingerprint?: string;
  readonly connected?: boolean;
  readonly removed?: boolean;
}

function printSummary(summary: RelayPairingSummary): void {
  const label = summary.state === "paired" ? "paired" : "pending";
  console.log(`Relay: ${label} (${summary.role})`);
  console.log(`Agent: ${summary.agentId}`);
  console.log(`Relay URL: ${summary.relayUrl ?? "not configured"}`);
  console.log(`SAS: ${summary.sas ?? "not established"}`);
  console.log(`Daemon encryption key: ${summary.daemonEncryptionPubkey}`);
  console.log(`Client encryption key: ${summary.clientEncryptionPubkey ?? "not paired"}`);
  console.log(`Operator signing key: ${summary.operatorSigningPubkey ?? "not paired"}`);
}

function printBundles(result: RelayCliResult, summary: RelayPairingSummary): void {
  if (result.offer !== undefined) {
    console.log("");
    console.log("Pairing offer (send this bundle to the operator):");
    console.log(result.offer);
    console.log(`Offer fingerprint: ${result.offerFingerprint ?? "unknown"}`);
  }
  if (result.response !== undefined) {
    console.log("");
    console.log("Operator pairing response (send this bundle back to the daemon):");
    console.log(result.response);
    console.log(`Verify the daemon shows the same SAS: ${summary.sas ?? "unknown"}`);
  }
  if (result.connected === true) {
    console.log("Relay check: reachable (E2EE socket opened and closed).");
  }
}

function printResult(result: RelayCliResult, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(result));
    return;
  }
  if (!result.ok) {
    console.error(
      `relay ${result.command}: ${result.error ?? "failed"}${result.code ? ` (${result.code})` : ""}`,
    );
    return;
  }
  if (result.command === "unpair") {
    console.log(
      result.removed === false
        ? "Relay: not paired (nothing to remove). Local trading is unchanged."
        : "Relay pairing removed. Local trading is unchanged.",
    );
    return;
  }
  const summary = result.summary;
  if (summary === undefined) {
    console.log("Relay: not paired");
    return;
  }
  printSummary(summary);
  printBundles(result, summary);
}

function emitFailure(command: RelayCliResult["command"], error: Error, json: boolean): void {
  const code =
    error instanceof RelayCryptoError || error instanceof RelayClientError
      ? error.code
      : "relay_failed";
  printResult({ ok: false, command, code, error: error.message }, json);
  process.exitCode = 1;
}

function optionString(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
}

async function runPair(options: {
  readonly offer?: string | undefined;
  readonly response?: string | undefined;
  readonly agentId?: string | undefined;
  readonly relayUrl?: string | undefined;
  readonly json: boolean;
}): Promise<void> {
  try {
    if (options.offer !== undefined && options.response !== undefined) {
      throw new RelayCryptoError(
        "invalid_pairing_bundle",
        "pass either --offer or --response, not both",
      );
    }
    const existing = loadRelayPairing();
    if (options.offer !== undefined) {
      const created = await createRelayPairingResponse({ offer: options.offer });
      printResult(
        {
          ok: true,
          command: "pair",
          summary: relayPairingSummary(created.record),
          response: formatPairingBundle(created.response),
        },
        options.json,
      );
      return;
    }
    if (options.response !== undefined) {
      const paired = await completeRelayPairing({ response: options.response });
      printResult(
        { ok: true, command: "pair", summary: relayPairingSummary(paired) },
        options.json,
      );
      return;
    }
    if (existing !== null) {
      printResult(
        { ok: true, command: "pair", summary: relayPairingSummary(existing) },
        options.json,
      );
      if (!options.json && existing.state === "pending") {
        console.error(
          "Pairing is pending: run `prism relay pair --offer <operator-response>` once you have the response bundle, or `prism relay unpair` to start over.",
        );
      }
      return;
    }
    const created = await createRelayPairingOffer({
      agentId: optionString(options.agentId),
      relayUrl: optionString(options.relayUrl),
    });
    printResult(
      {
        ok: true,
        command: "pair",
        summary: relayPairingSummary(created.record),
        offer: formatPairingBundle(created.offer),
        offerFingerprint: created.offer.offerFingerprint,
      },
      options.json,
    );
  } catch (error) {
    emitFailure("pair", error instanceof Error ? error : new Error(String(error)), options.json);
  }
}

function resolveSessionToken(): string | null {
  const fromEnv = process.env.PRISM_RELAY_SESSION_TOKEN;
  if (fromEnv !== undefined && fromEnv.trim().length > 0) return fromEnv.trim();
  return loadAuthSession()?.token ?? null;
}

async function checkRelay(record: RelayPairingRecord): Promise<boolean> {
  if (record.state !== "paired") {
    throw new RelayClientError("not_paired", "relay pairing is incomplete");
  }
  const token = resolveSessionToken();
  if (token === null) {
    throw new RelayClientError(
      "session_token_missing",
      "no edge session token: run `prism login --siws` or set PRISM_RELAY_SESSION_TOKEN",
    );
  }
  const client = relayClientFromPairing(record, {
    sessionToken: token,
    connectTimeoutMs: 10_000,
  });
  try {
    await client.connect();
    return true;
  } finally {
    client.close();
  }
}

async function runStatus(options: {
  readonly json: boolean;
  readonly check: boolean;
}): Promise<void> {
  const record = loadRelayPairing();
  if (record === null) {
    printResult({ ok: true, command: "status" }, options.json);
    return;
  }
  try {
    const connected = options.check ? await checkRelay(record) : undefined;
    let result: RelayCliResult = {
      ok: true,
      command: "status",
      summary: relayPairingSummary(record),
    };
    if (connected !== undefined) result = { ...result, connected };
    printResult(result, options.json);
  } catch (error) {
    emitFailure("status", error instanceof Error ? error : new Error(String(error)), options.json);
  }
}

function runUnpair(options: { readonly json: boolean }): void {
  try {
    const removed = clearRelayPairing();
    printResult({ ok: true, command: "unpair", removed }, options.json);
  } catch (error) {
    emitFailure("unpair", error instanceof Error ? error : new Error(String(error)), options.json);
  }
}

export const relayCommand = new Command("relay")
  .description(
    "Pair and manage the opt-in E2EE agent relay (local-first; never deploys Cloudflare)",
  )
  .addCommand(
    new Command("pair")
      .description("Create or complete an E2EE relay pairing bundle")
      .option("--offer <bundle>", "operator: accept a daemon pairing offer")
      .option("--response <bundle>", "daemon: complete pairing with an operator response")
      .option("--agent-id <id>", "agent id for a new daemon offer")
      .option("--relay-url <url>", "relay HTTPS base URL (stored locally)")
      .option("--json", "emit one JSON envelope on stdout")
      .action(
        async (options: {
          offer?: string;
          response?: string;
          agentId?: string;
          relayUrl?: string;
          json?: boolean;
        }) => {
          await runPair({
            offer: optionString(options.offer),
            response: optionString(options.response),
            agentId: optionString(options.agentId),
            relayUrl: optionString(options.relayUrl),
            json: options.json === true,
          });
        },
      ),
  )
  .addCommand(
    new Command("status")
      .description("Show local relay pairing status (never prints private keys)")
      .option("--check", "open and close an authenticated E2EE relay socket")
      .option("--json", "emit one JSON envelope on stdout")
      .action(async (options: { check?: boolean; json?: boolean }) => {
        await runStatus({ check: options.check === true, json: options.json === true });
      }),
  )
  .addCommand(
    new Command("unpair")
      .description("Remove the local relay pairing record")
      .option("--json", "emit one JSON envelope on stdout")
      .action((options: { json?: boolean }) => {
        runUnpair({ json: options.json === true });
      }),
  );
