/**
 * Local E2EE relay client for the Prism agent relay (#896 Phase 2B).
 *
 * Transport only: one WebSocket to the edge `AgentRelayDO`, every outbound
 * frame sealed with the paired X25519/AES-256-GCM envelope, every inbound
 * frame opened locally. The relay is untrusted by construction; it sees
 * ciphertext and the session bearer used to authorize the socket.
 *
 * Local-first invariant: this module is imported only by `prism relay`
 * commands. The engine's scan loop, exits, claims and alerts never depend on
 * a relay connection.
 */

import { z } from "zod";
import { isSecureEndpointUrl } from "./endpoint-url.js";
import {
  RELAY_MAX_FRAME_BYTES,
  decryptRelayEnvelope,
  encryptRelayEnvelope,
  parseRelayEnvelope,
  signRemoteCommand,
  verifyRemoteCommand,
  type RelayEnvelope,
  type RelayKeyPair,
  type RelayPairingRecord,
  type RelayPairingRole,
  type RelayRemoteAction,
  type VerifiedRemoteCommand,
} from "./relay-crypto.js";

const RELAY_WS_PROTOCOL = "prism-relay-v1";
const RELAY_AUTH_PROTOCOL_PREFIX = "bearer.";
const RELAY_CONNECT_PATH = "/v1/relay/connect";
const REMOTE_COMMAND_FRAME_TYPE = "prism_relay_command";
const MAX_SESSION_TOKEN_LENGTH = 512;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9._-]+$/;

export class RelayClientError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RelayClientError";
    this.code = code;
  }
}

interface RelayClientOptions {
  readonly relayUrl: string;
  readonly agentId: string;
  readonly role: RelayPairingRole;
  readonly sessionToken: string;
  readonly localKeys: RelayKeyPair;
  readonly peerEncryptionPublicKey: string;
  readonly daemonPubkey: string;
  readonly operatorSigningPubkey: string;
  readonly operatorSigningPrivateKey?: string | undefined;
  readonly connectTimeoutMs?: number | undefined;
  readonly onPlaintext?: ((plaintext: Uint8Array) => void) | undefined;
  readonly onRemoteCommand?: ((command: VerifiedRemoteCommand) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

/** Build the authenticated relay WebSocket URL for one paired agent. */
function relaySocketUrl(relayUrl: string, agentId: string, role: RelayPairingRole): string {
  const base = relayUrl.trim().replace(/\/+$/, "");
  if (!isSecureEndpointUrl(base)) {
    throw new RelayClientError("invalid_relay_url", "relay URL must use https (or localhost http)");
  }
  const url = new URL(`${base}${RELAY_CONNECT_PATH}`);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  url.searchParams.set("agentId", agentId);
  url.searchParams.set("role", role);
  return url.toString();
}

/**
 * WebSocket subprotocols carry the scoped bearer token: the browser-compatible
 * client API cannot attach an Authorization header, and a query string would
 * leak the token into access logs. The edge route reads the same protocols.
 */
function relayAuthProtocols(sessionToken: string): readonly string[] {
  const token = sessionToken.trim();
  if (
    token.length === 0 ||
    token.length > MAX_SESSION_TOKEN_LENGTH ||
    !SESSION_TOKEN_PATTERN.test(token)
  ) {
    throw new RelayClientError(
      "invalid_session_token",
      "relay session token is missing or contains unsupported characters",
    );
  }
  return [RELAY_WS_PROTOCOL, `${RELAY_AUTH_PROTOCOL_PREFIX}${token}`];
}

function bytesOfText(value: string): Uint8Array {
  return new TextEncoder().encode(value);
}

const frameTypeSchema = z.object({ type: z.string() });
const commandFrameSchema = z.object({ command: z.string().min(1) });

function parseCommandFrame(plaintext: Uint8Array): string | null {
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(new TextDecoder().decode(plaintext));
  } catch {
    return null;
  }
  const frameType = frameTypeSchema.safeParse(parsedJson);
  if (!frameType.success || frameType.data.type !== REMOTE_COMMAND_FRAME_TYPE) return null;
  const command = commandFrameSchema.safeParse(parsedJson);
  if (!command.success) {
    throw new RelayClientError("invalid_command", "remote command frame lacks a command body");
  }
  return command.data.command;
}

function frameText(data: string | ArrayBuffer | Blob): Promise<string> | string {
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data));
  if (data instanceof Blob) return data.text();
  return data;
}

/**
 * One paired relay connection. `connect()` resolves on OPEN; `send()` seals
 * and writes one frame; inbound frames are decrypted before callbacks run.
 */
class RelayE2eeClient {
  private readonly options: RelayClientOptions;
  private readonly url: string;
  private readonly protocols: readonly string[];
  private socket: WebSocket | null = null;
  private openPromise: Promise<void> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RelayClientOptions) {
    this.options = options;
    this.url = relaySocketUrl(options.relayUrl, options.agentId, options.role);
    this.protocols = relayAuthProtocols(options.sessionToken);
  }

  get connected(): boolean {
    return this.socket !== null && this.socket.readyState === WebSocket.OPEN;
  }

  connect(): Promise<void> {
    if (this.openPromise !== null) return this.openPromise;
    const socket = new WebSocket(this.url, [...this.protocols]);
    socket.binaryType = "arraybuffer";
    this.socket = socket;
    this.openPromise = new Promise<void>((resolve, reject) => {
      const timeoutMs = this.options.connectTimeoutMs ?? 10_000;
      this.connectTimer = setTimeout(() => {
        this.fail(new RelayClientError("connect_timeout", "relay connection timed out"));
        try {
          socket.close(1000, "connect timeout");
        } catch {
          // Already closed.
        }
        reject(new RelayClientError("connect_timeout", "relay connection timed out"));
      }, timeoutMs);
      socket.onopen = () => {
        this.clearConnectTimer();
        resolve();
      };
      socket.onerror = () => {
        const error = new RelayClientError("connect_failed", "relay WebSocket failed");
        this.fail(error);
        this.clearConnectTimer();
        reject(error);
      };
      socket.onclose = () => {
        this.clearConnectTimer();
        this.socket = null;
        this.openPromise = null;
      };
      socket.onmessage = (event: MessageEvent) => {
        void this.handleInbound(event.data).catch((error: Error) => {
          this.fail(error);
        });
      };
    });
    return this.openPromise;
  }

  /** Seal and send one opaque plaintext frame to the paired peer. */
  async send(plaintext: string | Uint8Array): Promise<void> {
    const body = plaintext instanceof Uint8Array ? plaintext : bytesOfText(plaintext);
    if (body.length > RELAY_MAX_FRAME_BYTES) {
      throw new RelayClientError("frame_too_large", "frame exceeds the relay cap");
    }
    await this.connect();
    const socket = this.socket;
    if (socket === null || socket.readyState !== WebSocket.OPEN) {
      throw new RelayClientError("not_connected", "relay socket is not open");
    }
    const envelope = await encryptRelayEnvelope({
      agentId: this.options.agentId,
      senderKeys: this.options.localKeys,
      recipientPublicKey: this.options.peerEncryptionPublicKey,
      plaintext: body,
    });
    socket.send(JSON.stringify(envelope));
  }

  /**
   * Operator-side helper: sign `(action, target, nonce, window, daemonPubkey)`
   * locally, wrap it in a command frame, and seal it to the daemon.
   */
  async sendRemoteCommand(action: RelayRemoteAction, target: string): Promise<void> {
    if (this.options.role !== "operator") {
      throw new RelayClientError("not_operator", "only the operator client signs remote commands");
    }
    const privateKey = this.options.operatorSigningPrivateKey;
    if (privateKey === undefined) {
      throw new RelayClientError("missing_signing_key", "operator signing key is not paired");
    }
    const signed = await signRemoteCommand({
      action,
      target,
      daemonPubkey: this.options.daemonPubkey,
      operatorKeys: {
        publicKey: this.options.operatorSigningPubkey,
        privateKey,
      },
    });
    await this.send(
      JSON.stringify({ type: REMOTE_COMMAND_FRAME_TYPE, command: JSON.stringify(signed) }),
    );
  }

  close(): void {
    this.clearConnectTimer();
    const socket = this.socket;
    this.socket = null;
    this.openPromise = null;
    if (socket === null) return;
    try {
      socket.close(1000, "client closed");
    } catch {
      // Already closing.
    }
  }

  private async handleInbound(data: string | ArrayBuffer | Blob): Promise<void> {
    const text = await frameText(data);
    if (bytesOfText(text).length > RELAY_MAX_FRAME_BYTES) {
      throw new RelayClientError("frame_too_large", "relay sent an oversized frame");
    }
    const envelope: RelayEnvelope = parseRelayEnvelope(text);
    const plaintext = await decryptRelayEnvelope({
      agentId: this.options.agentId,
      recipientKeys: this.options.localKeys,
      envelope,
      expectedSenderPublicKey: this.options.peerEncryptionPublicKey,
    });
    if (this.options.role === "daemon") {
      const commandJson = parseCommandFrame(plaintext);
      if (commandJson !== null) {
        const verified = await verifyRemoteCommand({
          command: commandJson,
          operatorSigningPubkey: this.options.operatorSigningPubkey,
          daemonPubkey: this.options.daemonPubkey,
        });
        this.options.onRemoteCommand?.(verified);
        return;
      }
    }
    this.options.onPlaintext?.(plaintext);
  }

  private clearConnectTimer(): void {
    if (this.connectTimer === null) return;
    clearTimeout(this.connectTimer);
    this.connectTimer = null;
  }

  private fail(error: Error): void {
    this.options.onError?.(error);
  }
}

export interface RelayClientFromPairingOptions {
  readonly sessionToken: string;
  readonly connectTimeoutMs?: number | undefined;
  readonly onPlaintext?: ((plaintext: Uint8Array) => void) | undefined;
  readonly onRemoteCommand?: ((command: VerifiedRemoteCommand) => void) | undefined;
  readonly onError?: ((error: Error) => void) | undefined;
}

/**
 * Build a client from a paired record. The daemon holds only the peer's
 * encryption key + the pinned operator signing key; the operator also holds
 * its own signing private key.
 */
export function relayClientFromPairing(
  record: RelayPairingRecord,
  options: RelayClientFromPairingOptions,
): RelayE2eeClient {
  if (
    record.state !== "paired" ||
    record.clientEncryptionPubkey === null ||
    record.operatorSigningPubkey === null
  ) {
    throw new RelayClientError("not_paired", "relay pairing is incomplete");
  }
  if (record.relayUrl === null) {
    throw new RelayClientError("relay_url_unconfigured", "relay URL is not configured");
  }
  const localKeys: RelayKeyPair = {
    publicKey: record.localEncryptionPubkey,
    privateKey: record.localEncryptionPrivateKey,
  };
  const peerEncryptionPublicKey =
    record.role === "daemon" ? record.clientEncryptionPubkey : record.daemonEncryptionPubkey;
  return new RelayE2eeClient({
    relayUrl: record.relayUrl,
    agentId: record.agentId,
    role: record.role,
    sessionToken: options.sessionToken,
    localKeys,
    peerEncryptionPublicKey,
    daemonPubkey: record.daemonEncryptionPubkey,
    operatorSigningPubkey: record.operatorSigningPubkey,
    operatorSigningPrivateKey: record.operatorSigningPrivateKey ?? undefined,
    connectTimeoutMs: options.connectTimeoutMs,
    onPlaintext: options.onPlaintext,
    onRemoteCommand: options.onRemoteCommand,
    onError: options.onError,
  });
}
