import { Command } from "commander";
import * as p from "@clack/prompts";
import { prismApiPost, readCredentials, writeCredentials } from "./api.js";
import { loginCommand } from "./login.js";
import * as siwsAuth from "../engine/siws-auth.js";

interface LoginCliOptions {
  readonly siws?: boolean;
  readonly device?: boolean;
  readonly scopes?: string;
  readonly apiUrl?: string;
  readonly json?: boolean;
}

interface JsonApiOptions {
  readonly json?: boolean;
  readonly apiUrl?: string;
}

interface LegacyLoginResult {
  readonly id: string;
  readonly tier: string;
  readonly telegram_id: string | null;
}

interface LogoutPayload {
  readonly ok: boolean;
  readonly command: string;
  readonly loggedOut: boolean;
  readonly sessionId: string;
  readonly revoked: boolean;
  readonly localCleared: boolean;
  revokeWarning?: string;
}

function errorMessage(error: Error): string {
  return error.message;
}

function errorCode(error: Error): string {
  return error instanceof siwsAuth.SiwsAuthError ? error.code : "error";
}

function fail(
  message: string,
  options: {
    readonly json?: boolean | undefined;
    readonly command?: string | undefined;
    readonly code?: string | undefined;
  } = {},
): void {
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          command: options.command ?? "auth",
          code: options.code ?? "error",
          error: message,
        },
        null,
        2,
      ),
    );
  } else {
    console.error(`Error: ${message}`);
  }
  process.exitCode = 1;
}

async function readLoginApiKey(): Promise<string> {
  const fromEnv = (process.env.PRISM_API_KEY ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  if (!process.stdin.isTTY) {
    const piped = (await Bun.stdin.text()).trim();
    if (piped !== "") return piped;
    throw new Error("No API key provided. Set PRISM_API_KEY or pipe the key on stdin.");
  }
  const entered = await p.password({ message: "Prism API key" });
  if (p.isCancel(entered)) throw new Error("Login cancelled");
  const key = String(entered).trim();
  if (key === "") throw new Error("API key cannot be empty");
  return key;
}

async function runApiKeyLogin(options: LoginCliOptions): Promise<void> {
  const key = await readLoginApiKey();
  const result = await prismApiPost<LegacyLoginResult>("/v1/login", {}, { apiKey: key });
  if (!result.ok || !result.data) {
    if (options.json === true) {
      fail("Invalid API key", { json: true, command: "login", code: "invalid_api_key" });
    } else {
      console.error("Error: Invalid API key");
      if (result.error) console.error(`  ${result.error}`);
      process.exitCode = 1;
    }
    return;
  }
  const { id: userId } = result.data;
  const existing = readCredentials();
  writeCredentials({
    apiKey: key,
    userId,
    createdAt: existing?.createdAt ?? new Date().toISOString(),
  });
  if (options.json === true) {
    console.log(
      JSON.stringify(
        { ok: true, command: "login", mode: "api-key", userId, apiKeySaved: true },
        null,
        2,
      ),
    );
    return;
  }
  console.log("✓ Login successful");
  console.log(`  User ID: ${userId}`);
  console.log("  API key: saved");
}

async function runSiwsLogin(options: LoginCliOptions): Promise<void> {
  const keypair = siwsAuth.loadOrCreateIdentityKeypair();
  const session = await siwsAuth.loginWithSiws({
    keypair,
    apiUrl: options.apiUrl,
    scopes: options.scopes,
  });
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "login",
          mode: "siws",
          sessionId: session.sessionId,
          subjectPubkey: session.subjectPubkey,
          scopes: session.scopes,
          expiresAt: session.expiresAt,
          tokenSaved: true,
        },
        null,
        2,
      ),
    );
    return;
  }
  console.log("✓ Signed in with Solana");
  console.log(`  Identity: ${keypair.publicKey}`);
  console.log(`  Session: ${session.sessionId}`);
  console.log(`  Scopes: ${session.scopes.join(", ")}`);
  console.log(`  Expires: ${session.expiresAt}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function runDeviceLogin(options: LoginCliOptions): Promise<void> {
  const started = await siwsAuth.startDeviceLogin({
    apiUrl: options.apiUrl,
    scopes: options.scopes,
  });
  if (options.json === true) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          command: "login",
          mode: "device",
          stage: "pending",
          userCode: started.userCode,
          verificationUri: started.verificationUri,
          verificationUriComplete: started.verificationUriComplete ?? started.verificationUri,
          expiresIn: started.expiresIn,
          interval: started.interval,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`Open: ${started.verificationUri}`);
    console.log(`Code: ${started.userCode}`);
    console.log("Waiting for approval...");
  }

  let intervalMs = Math.max(1, started.interval) * 1000;
  const deadline = Date.now() + started.expiresIn * 1000;
  while (Date.now() < deadline) {
    const result = await siwsAuth.pollDeviceLogin({
      deviceCode: started.deviceCode,
      apiUrl: options.apiUrl,
    });
    if (result.status === "approved") {
      if (options.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: "login",
              mode: "device",
              stage: "approved",
              sessionId: result.session.sessionId,
              subjectPubkey: result.session.subjectPubkey,
              scopes: result.session.scopes,
              expiresAt: result.session.expiresAt,
              tokenSaved: true,
            },
            null,
            2,
          ),
        );
      } else {
        console.log("✓ Signed in via device flow");
        console.log(`  Session: ${result.session.sessionId}`);
        console.log(`  Subject: ${result.session.subjectPubkey}`);
        console.log(`  Scopes: ${result.session.scopes.join(", ")}`);
      }
      return;
    }
    if (result.status === "denied") {
      fail("Device login was denied", {
        json: options.json,
        command: "login",
        code: "access_denied",
      });
      return;
    }
    if (result.status === "expired") {
      fail("Device code expired", { json: options.json, command: "login", code: "expired_token" });
      return;
    }
    if (result.status === "error") {
      fail(result.message, { json: options.json, command: "login", code: result.code });
      return;
    }
    if (result.status === "slow_down") intervalMs += 5000;
    await sleep(intervalMs);
  }
  fail("Device code expired before approval", {
    json: options.json,
    command: "login",
    code: "expired_token",
  });
}

loginCommand
  .description("Sign in to Prism (API key, --siws, or --device)")
  .option("--siws", "Sign in with Solana using the dedicated local identity keypair")
  .option("--device", "Sign in with the RFC 8628 device authorization flow")
  .option(
    "--scopes <list>",
    `Comma-separated scopes (default: ${siwsAuth.DEFAULT_SIWS_SCOPES.join(",")})`,
  )
  .option("--api-url <url>", "Explicit Prism edge API base URL (overrides PRISM_API_URL)")
  .option("-j, --json", "Emit JSON")
  .action(async (options: LoginCliOptions) => {
    try {
      if (options.siws === true && options.device === true) {
        fail("--siws and --device are mutually exclusive", {
          json: options.json,
          command: "login",
          code: "invalid_options",
        });
        return;
      }
      if (options.siws === true) {
        await runSiwsLogin(options);
        return;
      }
      if (options.device === true) {
        await runDeviceLogin(options);
        return;
      }
      await runApiKeyLogin(options);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      fail(errorMessage(err), {
        json: options.json,
        command: "login",
        code: errorCode(err),
      });
    }
  });

export { loginCommand };

export const logoutCommand = new Command("logout")
  .description("Revoke the current edge session (best-effort) and remove local auth session")
  .option("--api-url <url>", "Explicit Prism edge API base URL (overrides PRISM_API_URL)")
  .option("-j, --json", "Emit JSON")
  .action(async (options: JsonApiOptions) => {
    const session = siwsAuth.loadAuthSession();
    if (session === null) {
      const localCleared = siwsAuth.clearAuthSession();
      if (options.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: "logout",
              loggedOut: false,
              revoked: false,
              localCleared,
              message: "No local auth session",
            },
            null,
            2,
          ),
        );
      } else {
        console.log("No local auth session.");
      }
      return;
    }
    let revoked = false;
    let revokeWarning: string | null = null;
    try {
      await siwsAuth.revokeSession(session.sessionId, {
        session,
        apiUrl: options.apiUrl,
      });
      revoked = true;
    } catch (error) {
      revokeWarning = error instanceof Error ? error.message : String(error);
    }
    const localCleared = siwsAuth.clearAuthSession();
    if (options.json === true) {
      const payload: LogoutPayload = {
        ok: true,
        command: "logout",
        loggedOut: true,
        sessionId: session.sessionId,
        revoked,
        localCleared,
      };
      if (revokeWarning !== null) payload.revokeWarning = revokeWarning;
      console.log(JSON.stringify(payload, null, 2));
      return;
    }
    console.log(
      revoked
        ? "✓ Logged out (edge session revoked)."
        : "Logged out locally (edge revoke unavailable).",
    );
    if (revokeWarning !== null) console.log(`  Note: ${revokeWarning}`);
  });

function printWhoami(json: boolean | undefined, whoami: siwsAuth.WhoamiResult): void {
  if (json === true) {
    console.log(JSON.stringify({ ok: true, command: "auth whoami", ...whoami }, null, 2));
    return;
  }
  console.log("Session ID:", whoami.sessionId);
  console.log("Subject:", whoami.subjectPubkey);
  console.log("Scopes:", whoami.scopes.join(", "));
  console.log("Created:", whoami.createdAt);
  console.log("Expires:", whoami.expiresAt);
}

function printSessions(
  json: boolean | undefined,
  sessions: ReadonlyArray<siwsAuth.SessionSummary>,
): void {
  if (json === true) {
    console.log(JSON.stringify({ ok: true, command: "auth sessions", sessions }, null, 2));
    return;
  }
  if (sessions.length === 0) {
    console.log("No sessions found.");
    return;
  }
  for (const session of sessions) {
    const state = session.active ? "active" : session.revokedAt !== null ? "revoked" : "expired";
    console.log(
      `${session.sessionId}  ${state}  ${session.label ?? "-"}  ${session.scopes.join(",")}  expires=${session.expiresAt}`,
    );
  }
}

export const authCommand = new Command("auth").description(
  "Manage non-custodial edge auth sessions (whoami, sessions, revoke)",
);

authCommand
  .command("whoami")
  .description("Show the current edge auth session")
  .option("--api-url <url>", "Explicit Prism edge API base URL (overrides PRISM_API_URL)")
  .option("-j, --json", "Emit JSON")
  .action(async (options: JsonApiOptions) => {
    try {
      const whoami = await siwsAuth.fetchWhoami({ apiUrl: options.apiUrl });
      printWhoami(options.json, whoami);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      fail(errorMessage(err), {
        json: options.json,
        command: "auth whoami",
        code: errorCode(err),
      });
    }
  });

authCommand
  .command("sessions")
  .description("List auth sessions for the current subject (never returns tokens or hashes)")
  .option("--api-url <url>", "Explicit Prism edge API base URL (overrides PRISM_API_URL)")
  .option("-j, --json", "Emit JSON")
  .action(async (options: JsonApiOptions) => {
    try {
      const result = await siwsAuth.listSessions({ apiUrl: options.apiUrl });
      printSessions(options.json, result.sessions);
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      fail(errorMessage(err), {
        json: options.json,
        command: "auth sessions",
        code: errorCode(err),
      });
    }
  });

authCommand
  .command("revoke")
  .argument("<sessionId>", "Session id to revoke")
  .description("Revoke an auth session owned by the current subject")
  .option("--api-url <url>", "Explicit Prism edge API base URL (overrides PRISM_API_URL)")
  .option("-j, --json", "Emit JSON")
  .action(async (sessionId: string, options: JsonApiOptions) => {
    try {
      const result = await siwsAuth.revokeSession(sessionId, {
        apiUrl: options.apiUrl,
      });
      const current = siwsAuth.loadAuthSession();
      const localCleared =
        current?.sessionId === result.sessionId ? siwsAuth.clearAuthSession() : false;
      if (options.json === true) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              command: "auth revoke",
              sessionId: result.sessionId,
              revokedAt: result.revokedAt,
              localCleared,
            },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`✓ Session revoked: ${result.sessionId}`);
      if (localCleared) console.log("  Local auth session removed.");
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      fail(errorMessage(err), {
        json: options.json,
        command: "auth revoke",
        code: errorCode(err),
      });
    }
  });
