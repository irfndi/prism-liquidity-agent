/**
 * E2E: the local half of the E2EE agent relay (#896 Phase 2B).
 *
 * Covers the real crypto boundary (X25519 + HKDF-SHA256 + AES-256-GCM,
 * Ed25519 remote commands) and the real `prism relay pair|status|unpair`
 * subprocess journey through two isolated config dirs. Verifiable artifact:
 * bench/tmp-e2e/relay-e2ee-journey.json.
 */
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import {
  completeRelayPairing,
  createRelayPairingOffer,
  createRelayPairingResponse,
  decryptRelayEnvelope,
  encryptRelayEnvelope,
  formatPairingBundle,
  loadRelayPairing,
  relayPairingSummary,
  signRemoteCommand,
  verifyRemoteCommand,
  RelayCryptoError,
  type RelayEnvelope,
  type RelayKeyPair,
} from "../engine/relay-crypto.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const ARTIFACT_PATH = path.join(ARTIFACT_DIR, "relay-e2ee-journey.json");
const tempDirs: string[] = [];

function makeTempDir(label: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), `prism-relay-${label}-`));
  tempDirs.push(dir);
  return dir;
}

interface PairingMaterial {
  readonly daemon: RelayKeyPair;
  readonly operator: RelayKeyPair;
  readonly operatorSigning: RelayKeyPair;
}

/**
 * Derive X25519 + Ed25519 key material from a real pairing ceremony, so these
 * tests use the same key-generation path production pairing uses.
 */
async function createPairingMaterial(label: string, agentId: string): Promise<PairingMaterial> {
  const offer = await createRelayPairingOffer({
    configDir: makeTempDir(`${label}-daemon`),
    agentId,
  });
  const response = await createRelayPairingResponse({
    offer: formatPairingBundle(offer.offer),
    configDir: makeTempDir(`${label}-operator`),
  });
  const operatorSigningPubkey = response.record.operatorSigningPubkey;
  const operatorSigningPrivateKey = response.record.operatorSigningPrivateKey;
  if (operatorSigningPubkey === null || operatorSigningPrivateKey === null) {
    throw new Error("pairing response omitted the operator signing key");
  }
  return {
    daemon: {
      publicKey: offer.record.localEncryptionPubkey,
      privateKey: offer.record.localEncryptionPrivateKey,
    },
    operator: {
      publicKey: response.record.localEncryptionPubkey,
      privateKey: response.record.localEncryptionPrivateKey,
    },
    operatorSigning: {
      publicKey: operatorSigningPubkey,
      privateKey: operatorSigningPrivateKey,
    },
  };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function rejectionCode(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof RelayCryptoError) return error.code;
    throw error;
  }
  throw new Error("expected the relay operation to fail closed");
}

function mutateEnvelope(
  envelope: RelayEnvelope,
  mutate: (copy: RelayEnvelope) => RelayEnvelope,
): RelayEnvelope {
  return mutate(structuredClone(envelope));
}

const commandRecordSchema = z.looseObject({});
const storedPairingSchema = z.object({
  role: z.string(),
  state: z.string(),
  sas: z.string(),
});

describe("relay pairing", () => {
  it("derives the same SAS on both sides and stores 0600 pairing records", async () => {
    const daemonDir = makeTempDir("daemon-pair");
    const operatorDir = makeTempDir("operator-pair");
    const created = await createRelayPairingOffer({
      configDir: daemonDir,
      agentId: "agent-pair-001",
      relayUrl: "https://relay.example.com",
    });
    expect(created.offer.kind).toBe("offer");
    const offerBundle = formatPairingBundle(created.offer);
    const operator = await createRelayPairingResponse({
      offer: offerBundle,
      configDir: operatorDir,
    });
    const responseBundle = formatPairingBundle(operator.response);
    const daemon = await completeRelayPairing({
      response: responseBundle,
      configDir: daemonDir,
    });

    expect(daemon.state).toBe("paired");
    expect(operator.record.state).toBe("paired");
    expect(daemon.sas).toMatch(/^(?:[A-F0-9]{4}-){3}[A-F0-9]{4}$/);
    expect(daemon.sas).toBe(operator.record.sas);

    const daemonFile = path.join(daemonDir, "relay-pairing.json");
    const operatorFile = path.join(operatorDir, "relay-pairing.json");
    expect(statSync(daemonFile).mode & 0o777).toBe(0o600);
    expect(statSync(operatorFile).mode & 0o777).toBe(0o600);
    const stored = storedPairingSchema.parse(JSON.parse(readFileSync(daemonFile, "utf8")));
    expect(stored).toMatchObject({ role: "daemon", state: "paired", sas: daemon.sas });

    const safe = JSON.stringify(relayPairingSummary(daemon));
    expect(safe).not.toContain("localEncryptionPrivateKey");
    expect(safe).not.toContain(daemon.localEncryptionPrivateKey);
  });

  it("fails closed when the operator SAS does not match the daemon derivation", async () => {
    const daemonDir = makeTempDir("daemon-bad-sas");
    const operatorDir = makeTempDir("operator-bad-sas");
    const created = await createRelayPairingOffer({
      configDir: daemonDir,
      agentId: "agent-sas-001",
    });
    const operator = await createRelayPairingResponse({
      offer: formatPairingBundle(created.offer),
      configDir: operatorDir,
    });
    const tampered = { ...operator.response, sas: "0000-0000-0000-0000" };
    expect(
      await rejectionCode(
        completeRelayPairing({ response: formatPairingBundle(tampered), configDir: daemonDir }),
      ),
    ).toBe("pairing_mismatch");
  });
});

describe("relay envelopes", () => {
  it("round-trips ciphertext with AAD and rejects tampering, wrong keys, and truncation", async () => {
    const { daemon, operator } = await createPairingMaterial("envelope", "agent-envelope-001");
    const attacker = (await createPairingMaterial("attacker", "agent-attacker-001")).daemon;
    const plaintext = JSON.stringify({ type: "intent", proposalId: "proposal-1" });
    const envelope = await encryptRelayEnvelope({
      agentId: "agent-envelope-001",
      senderKeys: daemon,
      recipientPublicKey: operator.publicKey,
      plaintext,
      aad: "topic:intents",
    });
    const opened = await decryptRelayEnvelope({
      agentId: "agent-envelope-001",
      recipientKeys: operator,
      envelope,
      expectedSenderPublicKey: daemon.publicKey,
      aad: "topic:intents",
    });
    expect(new TextDecoder().decode(opened)).toBe(plaintext);

    const tampered = mutateEnvelope(envelope, (copy) => {
      const bytes = Buffer.from(copy.ciphertext, "base64url");
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 0x01;
      return { ...copy, ciphertext: bytes.toString("base64url") };
    });
    expect(
      await rejectionCode(
        decryptRelayEnvelope({
          agentId: "agent-envelope-001",
          recipientKeys: operator,
          envelope: tampered,
        }),
      ),
    ).toBe("decrypt_failed");

    expect(
      await rejectionCode(
        decryptRelayEnvelope({
          agentId: "agent-envelope-001",
          recipientKeys: operator,
          envelope,
          aad: "topic:other",
        }),
      ),
    ).toBe("decrypt_failed");

    expect(
      await rejectionCode(
        decryptRelayEnvelope({
          agentId: "agent-envelope-001",
          recipientKeys: operator,
          envelope,
          expectedSenderPublicKey: attacker.publicKey,
        }),
      ),
    ).toBe("peer_key_mismatch");

    expect(
      await rejectionCode(
        decryptRelayEnvelope({
          agentId: "agent-envelope-001",
          recipientKeys: attacker,
          envelope,
        }),
      ),
    ).toBe("recipient_key_mismatch");

    const truncatedNonce = mutateEnvelope(envelope, (copy) => ({
      ...copy,
      nonce: Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]).toString("base64url"),
    }));
    expect(
      await rejectionCode(
        decryptRelayEnvelope({
          agentId: "agent-envelope-001",
          recipientKeys: operator,
          envelope: truncatedNonce,
        }),
      ),
    ).toBe("invalid_envelope");

    const truncatedTag = mutateEnvelope(envelope, (copy) => ({
      ...copy,
      ciphertext: Buffer.alloc(16).toString("base64url"),
    }));
    expect(
      await rejectionCode(
        decryptRelayEnvelope({
          agentId: "agent-envelope-001",
          recipientKeys: operator,
          envelope: truncatedTag,
        }),
      ),
    ).toBe("invalid_envelope");

    expect(
      await rejectionCode(
        encryptRelayEnvelope({
          agentId: "agent-envelope-001",
          senderKeys: daemon,
          recipientPublicKey: operator.publicKey,
          plaintext: new Uint8Array(64 * 1024 + 1),
        }),
      ),
    ).toBe("envelope_too_large");
  });
});

describe("operator-signed remote commands", () => {
  async function commandFixture() {
    const operatorMaterial = await createPairingMaterial("cmd-operator", "agent-cmd-001");
    const otherOperatorMaterial = await createPairingMaterial(
      "cmd-other-operator",
      "agent-cmd-002",
    );
    const otherDaemonMaterial = await createPairingMaterial("cmd-other-daemon", "agent-cmd-003");
    return {
      operator: operatorMaterial.operatorSigning,
      otherOperator: otherOperatorMaterial.operatorSigning,
      daemon: operatorMaterial.daemon,
      otherDaemon: otherDaemonMaterial.daemon,
    };
  }

  it("verifies a valid command and rejects replay, expiry, TTL, and key mismatches", async () => {
    const { operator, otherOperator, daemon, otherDaemon } = await commandFixture();
    const signed = await signRemoteCommand({
      action: "approve",
      target: "proposal-001",
      daemonPubkey: daemon.publicKey,
      operatorKeys: operator,
    });
    const verified = await verifyRemoteCommand({
      command: JSON.stringify(signed),
      operatorSigningPubkey: operator.publicKey,
      daemonPubkey: daemon.publicKey,
      seenNonces: new Set<string>(),
    });
    expect(verified).toMatchObject({
      action: "approve",
      target: "proposal-001",
      daemonPubkey: daemon.publicKey,
      operatorPubkey: operator.publicKey,
    });
    expect(verified.expiresAtMs - verified.issuedAtMs).toBeLessThanOrEqual(5 * 60 * 1000);

    const replayGuard = new Set<string>();
    await verifyRemoteCommand({
      command: JSON.stringify(signed),
      operatorSigningPubkey: operator.publicKey,
      daemonPubkey: daemon.publicKey,
      seenNonces: replayGuard,
    });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: JSON.stringify(signed),
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: replayGuard,
        }),
      ),
    ).toBe("replay_detected");

    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: JSON.stringify(signed),
          operatorSigningPubkey: otherOperator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: new Set<string>(),
        }),
      ),
    ).toBe("operator_key_mismatch");

    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: JSON.stringify(signed),
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: otherDaemon.publicKey,
          seenNonces: new Set<string>(),
        }),
      ),
    ).toBe("daemon_key_mismatch");

    const now = Date.now();
    const expired = await signRemoteCommand({
      action: "close",
      target: "position-001",
      daemonPubkey: daemon.publicKey,
      operatorKeys: operator,
      issuedAtMs: now - 10 * 60 * 1000,
      ttlMs: 5 * 60 * 1000,
    });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: JSON.stringify(expired),
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: new Set<string>(),
        }),
      ),
    ).toBe("command_expired");

    const future = await signRemoteCommand({
      action: "resume",
      target: "daemon",
      daemonPubkey: daemon.publicKey,
      operatorKeys: operator,
      issuedAtMs: now + 2 * 60 * 1000,
      ttlMs: 60 * 1000,
    });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: JSON.stringify(future),
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: new Set<string>(),
          nowMs: now,
        }),
      ),
    ).toBe("command_not_yet_valid");

    expect(
      await rejectionCode(
        signRemoteCommand({
          action: "pause-enter",
          target: "daemon",
          daemonPubkey: daemon.publicKey,
          operatorKeys: operator,
          ttlMs: 6 * 60 * 1000,
        }),
      ),
    ).toBe("command_ttl_too_long");
  });

  it("rejects tampered targets, unknown actions, malformed signatures, and a second use without an injected guard", async () => {
    const { operator, daemon } = await commandFixture();
    const unsigned = await signRemoteCommand({
      action: "reject",
      target: "proposal-002",
      daemonPubkey: daemon.publicKey,
      operatorKeys: operator,
    });
    const parsed = commandRecordSchema.parse(JSON.parse(JSON.stringify(unsigned)));

    const tamperedTarget = JSON.stringify({ ...parsed, target: "proposal-003" });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: tamperedTarget,
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: new Set<string>(),
        }),
      ),
    ).toBe("invalid_signature");

    const unknownAction = JSON.stringify({ ...parsed, action: "explode" });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: unknownAction,
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: new Set<string>(),
        }),
      ),
    ).toBe("invalid_command");

    const malformedSignature = JSON.stringify({ ...parsed, signature: "not-base64url" });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: malformedSignature,
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
          seenNonces: new Set<string>(),
        }),
      ),
    ).toBe("invalid_command");

    await verifyRemoteCommand({
      command: JSON.stringify(unsigned),
      operatorSigningPubkey: operator.publicKey,
      daemonPubkey: daemon.publicKey,
    });
    expect(
      await rejectionCode(
        verifyRemoteCommand({
          command: JSON.stringify(unsigned),
          operatorSigningPubkey: operator.publicKey,
          daemonPubkey: daemon.publicKey,
        }),
      ),
    ).toBe("replay_detected");
  });
});

interface CliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly envelope: unknown;
}

const cliEnvelopeSchema = z.looseObject({
  offer: z.string().optional(),
  response: z.string().optional(),
  offerFingerprint: z.string().optional(),
  summary: z
    .object({
      agentId: z.string(),
      state: z.string(),
      sas: z.string().nullable(),
    })
    .optional(),
});

function runCli(env: Record<string, string>, args: string[]): CliResult {
  const result = Bun.spawnSync([process.execPath, CLI, ...args], {
    env,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 60_000,
  });
  const stdout = new TextDecoder().decode(result.stdout);
  const stderr = new TextDecoder().decode(result.stderr);
  const lines = stdout.split("\n").filter((line) => line.trim().startsWith("{"));
  const last = lines[lines.length - 1];
  const envelope = last === undefined ? null : JSON.parse(last);
  return { exitCode: result.exitCode ?? -1, stdout, stderr, envelope };
}

function makeCliEnv(home: string, configDir: string) {
  const env: Record<string, string> = {};
  const base = {
    ...process.env,
    NO_COLOR: "1",
    HOME: home,
    PRISM_INSTALL_DIR: path.join(home, "install"),
    PRISM_CONFIG_DIR: configDir,
    PRISM_DATA_DIR: path.join(home, ".local", "share", "prism"),
    SQLITE_DB_PATH: path.join(home, "prism.db"),
  };
  for (const [key, value] of Object.entries(base)) {
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const pairingSummarySchema = z.object({
  agentId: z.string(),
  state: z.string(),
  sas: z.string(),
});

function pairOverCli(daemonEnv: Record<string, string>, operatorEnv: Record<string, string>) {
  const offerResult = runCli(daemonEnv, [
    "relay",
    "pair",
    "--json",
    "--agent-id",
    "agent-cli-001",
    "--relay-url",
    "https://relay.example.com",
  ]);
  expect(offerResult.exitCode).toBe(0);
  const offer = cliEnvelopeSchema.parse(offerResult.envelope).offer;
  if (offer === undefined) throw new Error("daemon pair emitted no offer bundle");

  const responseResult = runCli(operatorEnv, ["relay", "pair", "--json", "--offer", offer]);
  expect(responseResult.exitCode).toBe(0);
  const response = cliEnvelopeSchema.parse(responseResult.envelope).response;
  if (response === undefined) throw new Error("operator pair emitted no response bundle");

  const completeResult = runCli(daemonEnv, ["relay", "pair", "--json", "--response", response]);
  expect(completeResult.exitCode).toBe(0);
  return { offerResult, responseResult, completeResult };
}

function readCliSummary(env: Record<string, string>): z.infer<typeof pairingSummarySchema> {
  const statusResult = runCli(env, ["relay", "status", "--json"]);
  expect(statusResult.exitCode).toBe(0);
  const summary = cliEnvelopeSchema.parse(statusResult.envelope).summary;
  if (summary === undefined) throw new Error("relay status omitted its pairing summary");
  return pairingSummarySchema.parse(summary);
}

describe("prism relay CLI (E2E)", () => {
  it("pairs two isolated configs, shows status, never prints private keys, and unpairs", () => {
    const daemonHome = makeTempDir("cli-daemon-home");
    const operatorHome = makeTempDir("cli-operator-home");
    const daemonConfig = path.join(daemonHome, ".config", "prism");
    const operatorConfig = path.join(operatorHome, ".config", "prism");
    const daemonEnv = makeCliEnv(daemonHome, daemonConfig);
    const operatorEnv = makeCliEnv(operatorHome, operatorConfig);

    const { offerResult, responseResult } = pairOverCli(daemonEnv, operatorEnv);
    const daemonSummary = readCliSummary(daemonEnv);
    const operatorSummary = readCliSummary(operatorEnv);
    expect(daemonSummary.state).toBe("paired");
    expect(operatorSummary.state).toBe("paired");
    expect(daemonSummary.sas).toBe(operatorSummary.sas);

    const daemonPairing = loadRelayPairing({ configDir: daemonConfig });
    if (daemonPairing === null) throw new Error("daemon pairing file is missing");
    const statusResult = runCli(daemonEnv, ["relay", "status", "--json"]);
    expect(statusResult.stdout).not.toContain(daemonPairing.localEncryptionPrivateKey);
    expect(statusResult.stdout).not.toContain("localEncryptionPrivateKey");
    expect(responseResult.stdout).not.toContain(daemonPairing.localEncryptionPrivateKey);

    const daemonFile = path.join(daemonConfig, "relay-pairing.json");
    expect(statSync(daemonFile).mode & 0o777).toBe(0o600);

    const unpairResult = runCli(daemonEnv, ["relay", "unpair", "--json"]);
    expect(unpairResult.exitCode).toBe(0);
    expect(loadRelayPairing({ configDir: daemonConfig })).toBeNull();

    mkdirSync(ARTIFACT_DIR, { recursive: true });
    const artifact = {
      agentId: daemonSummary.agentId,
      sas: daemonSummary.sas,
      offerFingerprint: cliEnvelopeSchema.parse(offerResult.envelope).offerFingerprint,
      pairingState: "paired",
      daemonFileMode: "0600",
      statusLeakedPrivateKey: false,
      unpairRemovedFile: true,
    };
    writeFileSync(ARTIFACT_PATH, `${JSON.stringify(artifact, null, 2)}\n`);
    const verified = z
      .object({ sas: z.string() })
      .parse(JSON.parse(readFileSync(ARTIFACT_PATH, "utf8")));
    expect(verified.sas).toBe(daemonSummary.sas);
  });
});
