import { Command } from "commander";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import * as configPack from "../engine/config-pack.js";
import {
  bearerFrom,
  prune,
  pruneV2Envelopes,
  route,
  tokenMatches,
  UNAUTHORIZED,
  type FeedOptions,
  type FeedReply,
  type FeedState,
  type FeedV2Options,
} from "../engine/copy-signal-feed.js";
import * as copySignalV2 from "../engine/copy-signal-v2.js";
import { getCurrentVersion } from "../engine/version.js";

interface ServeOptions {
  readonly port?: string;
  readonly host?: string;
  readonly retentionHours?: string;
  readonly maxEntries?: string;
  readonly staleMs?: string;
  readonly creatorPubkeyFile?: string;
  readonly feedId?: string;
  readonly signSignal?: string;
  readonly signKeyFile?: string;
  readonly verifySignal?: string;
  readonly compileSignal?: string;
  readonly localMaxEntrySizeUsd?: string;
  readonly localExit?: boolean;
  readonly nowMs?: string;
  readonly verifyPack?: string;
  readonly profile?: string;
  readonly packPubkeyFile?: string;
  readonly currentVersion?: string;
}

const DEFAULT_RETENTION_HOURS = 24;
const DEFAULT_MAX_ENTRIES = 500;
const DEFAULT_STALE_MS = 15 * 60 * 1000;
const MAX_BODY_BYTES = 256 * 1024;
const PACK_SELF_DECLARED_KEY_WARNING =
  "WARNING: verified against pack's self-declared key only; pass --pack-pubkey-file to bind to a trusted creator";

class BodyTooLargeError extends Error {
  constructor() {
    super(`body exceeds ${MAX_BODY_BYTES} bytes`);
    this.name = "BodyTooLargeError";
  }
}

function readBody(request: IncomingMessage): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let size = 0;
    let settled = false;
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => {
      if (settled) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        settled = true;
        chunks.length = 0;
        // Keep draining the request instead of destroying the socket so the
        // 400 response can be delivered before the connection closes.
        reject(new BodyTooLargeError());
        return;
      }
      chunks.push(chunk);
    });
    request.on("end", () => {
      if (settled) return;
      settled = true;
      resolvePromise(Buffer.concat(chunks).toString("utf8"));
    });
    request.on("error", (cause: Error) => {
      if (settled) return;
      settled = true;
      reject(cause);
    });
  });
}

function send(response: ServerResponse, reply: FeedReply, closeConnection = false): void {
  if (response.destroyed || response.writableEnded) return;
  const payload = JSON.stringify(reply.body);
  const contentLength = Buffer.byteLength(payload);
  response.writeHead(
    reply.status,
    closeConnection
      ? {
          "content-type": "application/json",
          "content-length": contentLength,
          connection: "close",
        }
      : { "content-type": "application/json", "content-length": contentLength },
  );
  response.end(payload);
}

function positiveNumber(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw ?? fallback);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function printJson<T>(value: T): void {
  const serialized = JSON.stringify(value, null, 2);
  console.log(serialized ?? "null");
}

function errorMessage<T>(error: T): string {
  return error instanceof Error ? error.message : String(error);
}

function readRequiredFile(path: string, label: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (error) {
    throw new Error(`${label} unreadable (${errorMessage(error)})`);
  }
}

function parseJsonText<T>(text: string, label: string): T {
  try {
    // SAFETY: JSON comes from an operator-supplied file and every caller validates the shape at its parser boundary.
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function parseNowMs(raw: string | undefined): number {
  if (raw === undefined) return Date.now();
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) throw new Error("--now-ms must be a finite number");
  return parsed;
}

function parseLocalMaxEntrySizeUsd(raw: string | undefined): number {
  if (raw === undefined) return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) {
    throw new Error("--local-max-entry-size-usd must be a finite number");
  }
  return parsed;
}

function requireOption(value: string | undefined, flag: string): string {
  if (value === undefined || value.length === 0) {
    throw new Error(`${flag} is required`);
  }
  return value;
}

function finishOffline(run: () => void): void {
  try {
    run();
  } catch (error) {
    process.exitCode = 1;
    printJson({ ok: false, reason: errorMessage(error) });
  }
}

async function finishOfflineAsync(run: () => Promise<void>): Promise<void> {
  try {
    await run();
  } catch (error) {
    process.exitCode = 1;
    printJson({ ok: false, reason: errorMessage(error) });
  }
}

function runSignSignal(options: ServeOptions): void {
  const payloadPath = requireOption(options.signSignal, "--sign-signal");
  const keyPath = requireOption(options.signKeyFile, "--sign-key-file with --sign-signal");
  const keyPem = readRequiredFile(keyPath, "signing key file");
  const payload = parseJsonText<copySignalV2.CopySignalV2Payload>(
    readRequiredFile(payloadPath, "signal payload file"),
    "signal payload file",
  );
  const envelope = copySignalV2.signCopySignalV2(payload, keyPem);
  printJson(envelope);
}

function runVerifySignal(options: ServeOptions): void {
  const signalPath = requireOption(options.verifySignal, "--verify-signal");
  const pubkeyPath = requireOption(options.creatorPubkeyFile, "--creator-pubkey-file");
  const raw = readRequiredFile(signalPath, "signal file");
  const publicKeyPem = readRequiredFile(pubkeyPath, "creator public key file");
  const verdict = copySignalV2.verifyCopySignalV2(raw, {
    nowMs: parseNowMs(options.nowMs),
    publicKeyPem,
    expectedFeedId: options.feedId,
  });
  printJson(verdict);
  if (!verdict.ok) process.exitCode = 1;
}

async function runCompileSignal(options: ServeOptions): Promise<void> {
  const signalPath = requireOption(options.compileSignal, "--compile-signal");
  const pubkeyPath = requireOption(options.creatorPubkeyFile, "--creator-pubkey-file");
  const raw = readRequiredFile(signalPath, "signal file");
  const publicKeyPem = readRequiredFile(pubkeyPath, "creator public key file");
  const nowMs = parseNowMs(options.nowMs);
  const verdict = copySignalV2.verifyCopySignalV2(raw, {
    nowMs,
    publicKeyPem,
    expectedFeedId: options.feedId,
  });
  const candidate = await copySignalV2.compileFollowerCopySignalV2(verdict, {
    localMaxEntrySizeUsd: parseLocalMaxEntrySizeUsd(options.localMaxEntrySizeUsd),
    localExit: options.localExit === true,
    nowMs,
    feedHealthy: verdict.ok,
    publicKeyPem,
  });
  printJson({ verified: verdict.ok, verdict, candidate });
  if (!verdict.ok) process.exitCode = 1;
}

function runVerifyPack(options: ServeOptions): void {
  const packPath = requireOption(options.verifyPack, "--verify-pack");
  const raw = readRequiredFile(packPath, "config pack file");
  const trustedPubkeyPem =
    options.packPubkeyFile === undefined
      ? undefined
      : readRequiredFile(options.packPubkeyFile, "trusted pack public key file");
  const trustedKeyPinned = trustedPubkeyPem !== undefined;
  const trustFields = trustedKeyPinned
    ? { trustedKeyPinned: true }
    : { trustedKeyPinned: false, warning: PACK_SELF_DECLARED_KEY_WARNING };
  if (!trustedKeyPinned) {
    console.error(PACK_SELF_DECLARED_KEY_WARNING);
  }
  const verdict = configPack.verifyConfigPack(raw, {
    currentEngineVersion: options.currentVersion ?? getCurrentVersion(),
    trustedPubkeyPem,
  });
  if (!verdict.ok) {
    process.exitCode = 1;
    printJson({ ok: false, code: verdict.code, reason: verdict.reason, ...trustFields });
    return;
  }
  const installToml = configPack.preparePackInstallToml(verdict.pack);
  const parsedKeys: Record<string, string> = Object.fromEntries(verdict.parsedKeys);
  if (options.profile === undefined) {
    printJson({ ok: true, pack: verdict.pack, parsedKeys, installToml, ...trustFields });
    return;
  }
  const currentProfile = readRequiredFile(options.profile, "current profile file");
  const diff = configPack.diffConfigPack(currentProfile, installToml);
  printJson({ ok: true, pack: verdict.pack, parsedKeys, installToml, diff, ...trustFields });
}

function buildFeedV2Options(options: ServeOptions): FeedV2Options | undefined {
  if (options.creatorPubkeyFile === undefined) return undefined;
  const base: FeedV2Options = {
    trustedCreatorPubkeyPem: readRequiredFile(options.creatorPubkeyFile, "creator public key file"),
    replayGuard: new copySignalV2.CopySignalReplayGuard(),
  };
  return options.feedId === undefined ? base : { ...base, expectedFeedId: options.feedId };
}

function runServer(options: ServeOptions): void {
  const token = process.env.COPY_SIGNALS_TOKEN ?? "";
  if (token.length === 0) {
    // Fail closed at startup: serving an open feed is never the intended state.
    console.error(
      "copy-feed: COPY_SIGNALS_TOKEN is required — refusing to serve an unauthenticated signal feed",
    );
    process.exitCode = 1;
    return;
  }
  const feed: FeedOptions = {
    token,
    retentionMs: positiveNumber(options.retentionHours, DEFAULT_RETENTION_HOURS) * 3_600_000,
    maxEntries: Math.max(1, positiveNumber(options.maxEntries, DEFAULT_MAX_ENTRIES)),
    staleMs: positiveNumber(options.staleMs, DEFAULT_STALE_MS),
    now: () => Date.now(),
    v2: buildFeedV2Options(options),
  };
  const state: FeedState = { observations: [] };
  const port = Math.max(1, positiveNumber(options.port, 8787));
  const host = options.host ?? "127.0.0.1";

  const server = createServer((request, response) => {
    response.on("error", () => {
      // Client disconnect / closed socket — never crash the feed server.
    });
    const presented = bearerFrom(request.headers.authorization ?? null);
    if (!tokenMatches(presented, feed.token)) {
      send(response, UNAUTHORIZED);
      return;
    }
    const path = new URL(request.url ?? "/", "http://localhost").pathname;
    if (request.method !== "POST") {
      send(response, route(state, feed, { method: request.method ?? "GET", path, body: "" }));
      return;
    }
    void readBody(request)
      .then((body) => send(response, route(state, feed, { method: "POST", path, body })))
      .catch((error: Error) => {
        const tooLarge = error instanceof BodyTooLargeError;
        send(response, { status: 400, body: { ok: false, reason: error.message } }, tooLarge);
      });
  });

  server.listen(port, host, () => {
    console.log(
      `copy-feed listening on http://${host}:${port} (retention ${feed.retentionMs / 3_600_000}h)`,
    );
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      const now = Date.now();
      state.observations = prune(state.observations, now, feed.retentionMs, feed.maxEntries);
      if (state.v2Envelopes !== undefined) {
        state.v2Envelopes = pruneV2Envelopes(
          state.v2Envelopes,
          now,
          feed.retentionMs,
          feed.maxEntries,
          feed.v2?.maxFutureSkewMs,
        );
      }
      server.close(() => process.exit(0));
    });
  }
}

/**
 * The copy-signal feed server, plus local offline helpers for signed
 * copy-signal v2 envelopes and signed strategy config packs (Mode B / Mode A
 * local foundations). Existing v1 feed behavior is unchanged.
 */
export const copyFeedCommand = new Command("copy-feed")
  .description("Serve the copy-trading signal feed consumed by COPY_SIGNALS_ENDPOINT")
  .option("--port <n>", "Listen port", "8787")
  .option("--host <addr>", "Bind address", "127.0.0.1")
  .option(
    "--retention-hours <n>",
    "Drop observations older than this",
    String(DEFAULT_RETENTION_HOURS),
  )
  .option("--max-entries <n>", "Keep at most this many observations", String(DEFAULT_MAX_ENTRIES))
  .option("--stale-ms <n>", "Health reports stale above this age", String(DEFAULT_STALE_MS))
  .option(
    "--creator-pubkey-file <path>",
    "Verify signed copy-signal v2 envelopes against this Ed25519 SPKI PEM public key (enables POST v2)",
  )
  .option(
    "--feed-id <id>",
    "Require v2 envelopes to carry this feedId (binds --creator-pubkey-file verification)",
  )
  .option(
    "--sign-signal <path>",
    "Sign an unsigned copy-signal v2 payload JSON file with --sign-key-file and print the envelope",
  )
  .option("--sign-key-file <path>", "Ed25519 private key PEM file for --sign-signal")
  .option(
    "--verify-signal <path>",
    "Verify a copy-signal v2 envelope JSON file and print the verdict",
  )
  .option(
    "--compile-signal <path>",
    "Verify and compile a copy-signal v2 envelope into a follower candidate",
  )
  .option(
    "--local-max-entry-size-usd <n>",
    "Follower local entry cap used by --compile-signal",
    "0",
  )
  .option("--local-exit", "Simulate a local follower EXIT decision for --compile-signal")
  .option("--now-ms <n>", "Override current epoch-ms time for offline verification/compile")
  .option("--verify-pack <path>", "Verify a signed strategy config pack JSON file")
  .option("--profile <path>", "Current profile TOML for --verify-pack diff preview")
  .option(
    "--pack-pubkey-file <path>",
    "Optional trusted Ed25519 SPKI PEM public key for --verify-pack",
  )
  .option("--current-version <version>", "Override current engine version for --verify-pack")
  .action(async (options: ServeOptions) => {
    if (options.signSignal !== undefined) {
      finishOffline(() => runSignSignal(options));
      return;
    }
    if (options.verifySignal !== undefined) {
      finishOffline(() => runVerifySignal(options));
      return;
    }
    if (options.compileSignal !== undefined) {
      await finishOfflineAsync(() => runCompileSignal(options));
      return;
    }
    if (options.verifyPack !== undefined) {
      finishOffline(() => runVerifyPack(options));
      return;
    }
    finishOffline(() => runServer(options));
  });
