/**
 * Blood custody hardening: the child environment is a fixed allowlist (never
 * `process.env`), `*_PASS_ENV` passthroughs refuse secret-shaped names/values,
 * and the pre-alpha `config-layers` kernel never receives `.env` secrets or
 * raw secret TOML leaves.
 *
 * The spawn assertions use real child processes (the env probe and the
 * config-layers probe), not mocks: a future regression that reintroduces
 * `env: { ...process.env }` fails on what the child actually observed.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  bloodChildEnv,
  bloodPassEnvRejectionIssue,
  isSecretBloodEnvKey,
  readBloodPassEnvKeys,
} from "../engine/blood-custody.js";
import { createBloodKernelWorker } from "../engine/blood-kernels-worker.js";
import {
  BloodSidecarSupervisor,
  readBloodSidecarSupervisorConfig,
} from "../engine/blood-sidecar-supervisor.js";
import { runConfigLayersKernelCases } from "../engine/blood-config-layers-kernel.js";
import {
  normalizeConfigLayersDocumentTs,
  type ConfigLayersCaseInput,
} from "../engine/config-document.js";
import {
  parseConfigTomlText,
  parseConfigTomlTextTs,
  parseDotEnvText,
  parseDotEnvTextTs,
} from "../engine/config-toml.js";

const ENV_PROBE = fileURLToPath(new URL("./fixtures/blood-env-probe.ts", import.meta.url));
const CONFIG_PROBE = fileURLToPath(
  new URL("./fixtures/blood-config-layers-probe.ts", import.meta.url),
);

const envDocSchema = z.object({
  env: z.record(z.string(), z.string()),
  argv: z.array(z.string()),
  pid: z.number(),
});

const spawnRejectedLogSchema = z.object({
  event: z.literal("blood_sidecar_child_env_rejected"),
  rejected: z.array(z.object({ key: z.string(), reason: z.string() })),
});

const SECRET_VALUES = [
  "wallet-private-value-0",
  "helius-api-value-1",
  "rpc-key-value-2",
  "telegram-token-3",
];

const SECRET_KEYS = [
  "WALLET_PRIVATE_KEY",
  "HELIUS_API_KEY",
  "SOLANA_RPC_URL",
  "TELEGRAM_BOT_TOKEN",
];

let dir = "";

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "blood-custody-"));
  chmodSync(ENV_PROBE, 0o755);
  chmodSync(CONFIG_PROBE, 0o755);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

interface ProbeEnv {
  readonly PRISM_BLOOD_BIN?: string | undefined;
  readonly PRISM_BLOOD_SHIM_REQUEST_LOG?: string | undefined;
}

function withConfigProbe<T>(logPath: string, run: () => T): T {
  const previous: ProbeEnv = {
    PRISM_BLOOD_BIN: process.env.PRISM_BLOOD_BIN,
    PRISM_BLOOD_SHIM_REQUEST_LOG: process.env.PRISM_BLOOD_SHIM_REQUEST_LOG,
  };
  process.env.PRISM_BLOOD_BIN = CONFIG_PROBE;
  process.env.PRISM_BLOOD_SHIM_REQUEST_LOG = logPath;
  try {
    return run();
  } finally {
    if (previous.PRISM_BLOOD_BIN === undefined) delete process.env.PRISM_BLOOD_BIN;
    else process.env.PRISM_BLOOD_BIN = previous.PRISM_BLOOD_BIN;
    if (previous.PRISM_BLOOD_SHIM_REQUEST_LOG === undefined) {
      delete process.env.PRISM_BLOOD_SHIM_REQUEST_LOG;
    } else {
      process.env.PRISM_BLOOD_SHIM_REQUEST_LOG = previous.PRISM_BLOOD_SHIM_REQUEST_LOG;
    }
  }
}

describe("blood child env allowlist", () => {
  it("emits only the fixed allowlist plus non-secret operational vars", () => {
    const { env, rejected } = bloodChildEnv({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      LANG: "C",
      TMPDIR: "/tmp",
      WALLET_PRIVATE_KEY: SECRET_VALUES[0]!,
      HELIUS_API_KEY: SECRET_VALUES[1]!,
      SOLANA_RPC_URL: `https://mainnet.example/?api-key=${SECRET_VALUES[2]!}`,
      TELEGRAM_BOT_TOKEN: SECRET_VALUES[3]!,
      LEAKY_SECRET: "anything",
      PRISM_BLOOD_SHIM_REQUEST_LOG: "/tmp/requests.log",
      PRISM_BLOOD_SIDECAR_PASS_ENV: "LEAKY_SECRET",
    });
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: "/home/tester",
      LANG: "C",
      TMPDIR: "/tmp",
      PRISM_BLOOD_SHIM_REQUEST_LOG: "/tmp/requests.log",
    });
    expect(rejected).toEqual([]);
  });

  it("refuses secret-shaped, control and secret-valued passthrough names", () => {
    const { env, rejected } = bloodChildEnv(
      {
        PATH: "/usr/bin",
        SAFE_VALUE: "ok",
        WALLET_PRIVATE_KEY: SECRET_VALUES[0]!,
        PRISM_BLOOD_SIDECAR_PASS_ENV: "SAFE_VALUE",
        JSON_BLOB: '{"privateKey":"redacted"}',
      },
      {
        passEnvKeys: [
          "SAFE_VALUE",
          "WALLET_PRIVATE_KEY",
          "PRISM_BLOOD_SIDECAR_PASS_ENV",
          "JSON_BLOB",
          "not a name",
        ],
      },
    );
    expect(env).toEqual({ PATH: "/usr/bin", SAFE_VALUE: "ok" });
    expect(rejected).toEqual([
      { key: "WALLET_PRIVATE_KEY", reason: "secret_name" },
      { key: "PRISM_BLOOD_SIDECAR_PASS_ENV", reason: "control_variable" },
      { key: "JSON_BLOB", reason: "secret_value" },
      { key: "not a name", reason: "invalid_name" },
    ]);
    for (const key of SECRET_KEYS) {
      expect(env).not.toHaveProperty(key);
    }
    expect(JSON.stringify(env)).not.toContain(SECRET_VALUES[0]!);
  });

  it("classifies secret-shaped names/values and rejects them in PASS_ENV", () => {
    for (const key of [
      "WALLET_PRIVATE_KEY",
      "HELIUS_API_KEY",
      "TELEGRAM_BOT_TOKEN",
      "SOLANA_RPC_URL",
      "SOLANA_SEND_TX_RPC_URL_FALLBACK",
      "ALERT_WEBHOOK_URL",
      "AUTH_HEADER",
      "MNEMONIC",
      "API_PASSWORD",
      "STRIPE_SECRET_KEY",
    ]) {
      expect(isSecretBloodEnvKey(key), key).toBe(true);
    }
    for (const key of [
      "SAFE_VALUE",
      "PRISM_BLOOD_SHIM_REQUEST_LOG",
      "KEYBOARD_LAYOUT",
      "AUTHOR_EMAIL",
      "SAFE_PASSTHROUGH",
      "RPC_MIN_INTERVAL_MS",
      "TOKENIZER_PATH",
      "MONKEY",
    ]) {
      expect(isSecretBloodEnvKey(key), key).toBe(false);
    }

    const selection = readBloodPassEnvKeys(
      {
        PRISM_BLOOD_SIDECAR_PASS_ENV:
          "SAFE_VALUE,WALLET_PRIVATE_KEY,PRISM_BLOOD_SIDECAR_PASS_ENV,HELIUS_API_KEY,not-valid,JSON_BLOB",
        SAFE_VALUE: "ok",
        WALLET_PRIVATE_KEY: SECRET_VALUES[0]!,
        HELIUS_API_KEY: SECRET_VALUES[1]!,
        JSON_BLOB: '{"privateKey":"redacted"}',
      },
      "PRISM_BLOOD_SIDECAR_PASS_ENV",
    );
    expect(selection.keys).toEqual(["SAFE_VALUE"]);
    expect(selection.rejected).toEqual([
      { key: "WALLET_PRIVATE_KEY", reason: "secret_name" },
      { key: "PRISM_BLOOD_SIDECAR_PASS_ENV", reason: "control_variable" },
      { key: "HELIUS_API_KEY", reason: "secret_name" },
      { key: "not-valid", reason: "invalid_name" },
      { key: "JSON_BLOB", reason: "secret_value" },
    ]);
    const issues = selection.rejected.map((rejection) =>
      bloodPassEnvRejectionIssue("PRISM_BLOOD_SIDECAR_PASS_ENV", rejection),
    );
    expect(issues).toHaveLength(5);
    expect(issues.some((issue) => issue.includes("WALLET_PRIVATE_KEY"))).toBe(true);
    expect(issues.some((issue) => issue.includes("HELIUS_API_KEY"))).toBe(true);
    expect(issues.some((issue) => issue.includes("JSON_BLOB"))).toBe(true);
    expect(issues.join(" ")).not.toContain(SECRET_VALUES[0]!);
    expect(issues.join(" ")).not.toContain(SECRET_VALUES[1]!);

    const config = readBloodSidecarSupervisorConfig({
      PRISM_BLOOD_SIDECAR_PASS_ENV: "SAFE_VALUE,TELEGRAM_BOT_TOKEN,KEYBOARD_LAYOUT,AUTHOR_EMAIL",
      SAFE_VALUE: "ok",
      KEYBOARD_LAYOUT: "us",
      AUTHOR_EMAIL: "author@example.test",
      TELEGRAM_BOT_TOKEN: SECRET_VALUES[3]!,
    });
    expect(config.config.passEnvKeys).toEqual(["SAFE_VALUE", "KEYBOARD_LAYOUT", "AUTHOR_EMAIL"]);
    expect(config.issues.some((issue) => issue.includes("TELEGRAM_BOT_TOKEN"))).toBe(true);
  });
});

describe("blood child env real spawns", () => {
  it("starts a kernel worker child without any secret-shaped variable", async () => {
    const worker = createBloodKernelWorker({
      binary: ENV_PROBE,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        PRISM_BLOOD_SHIM_REQUEST_LOG: join(dir, "worker-request.log"),
        WALLET_PRIVATE_KEY: SECRET_VALUES[0]!,
        HELIUS_API_KEY: SECRET_VALUES[1]!,
        SOLANA_RPC_URL: `https://mainnet.example/?api-key=${SECRET_VALUES[2]!}`,
        TELEGRAM_BOT_TOKEN: SECRET_VALUES[3]!,
      },
    });
    try {
      const raw = await worker.request("env", {});
      const doc = envDocSchema.parse(JSON.parse(raw));
      expect(doc.argv).toEqual(["serve"]);
      expect(doc.env.PATH).toBe(process.env.PATH);
      expect(doc.env.PRISM_BLOOD_SHIM_REQUEST_LOG).toContain("worker-request.log");
      for (const key of SECRET_KEYS) {
        expect(doc.env).not.toHaveProperty(key);
      }
      const serialized = JSON.stringify(doc.env);
      for (const secret of SECRET_VALUES) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      worker.close();
    }
  });

  it("refuses a secret-shaped PASS_ENV key on a real sidecar child", async () => {
    const supervisor = new BloodSidecarSupervisor({
      binary: ENV_PROBE,
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        SAFE_PASSTHROUGH: "allowed-value",
        PRISM_TEST_TOKEN: "sidecar-secret-value",
        PRISM_BLOOD_SIDECAR_PASS_ENV: "SAFE_PASSTHROUGH,PRISM_TEST_TOKEN",
      },
      log: () => {},
    });
    try {
      const raw = await supervisor.request("env", {});
      const doc = envDocSchema.parse(JSON.parse(raw));
      expect(doc.env.SAFE_PASSTHROUGH).toBe("allowed-value");
      expect(doc.env).not.toHaveProperty("PRISM_TEST_TOKEN");
      expect(JSON.stringify(doc.env)).not.toContain("sidecar-secret-value");
    } finally {
      supervisor.close();
    }
  });

  it("emits a structured warning when the spawn-time builder refuses a passthrough", async () => {
    const logs: string[] = [];
    const supervisor = new BloodSidecarSupervisor({
      binary: ENV_PROBE,
      env: { PATH: process.env.PATH, HOME: process.env.HOME },
      // Bypasses config-time validation to exercise the spawn-time re-check.
      config: { passEnvKeys: ["WALLET_PRIVATE_KEY"] },
      log: (line) => logs.push(line),
    });
    try {
      const raw = await supervisor.request("env", {});
      const doc = envDocSchema.parse(JSON.parse(raw));
      expect(doc.env).not.toHaveProperty("WALLET_PRIVATE_KEY");
      const rejectedLogs = logs.flatMap((line) => {
        const parsed = spawnRejectedLogSchema.safeParse(JSON.parse(line));
        return parsed.success ? [parsed.data] : [];
      });
      expect(rejectedLogs).toHaveLength(1);
      expect(rejectedLogs[0]?.rejected).toEqual([
        { key: "WALLET_PRIVATE_KEY", reason: "secret_name" },
      ]);
    } finally {
      supervisor.close();
    }
  });
});

describe("config-layers secret fence", () => {
  it("never sends .env secrets to the kernel and merges the full TS layer back", () => {
    const logPath = join(dir, "dotenv-kernel.log");
    const input: ConfigLayersCaseInput = {
      name: ".env",
      config_toml: null,
      dotenv: [
        "# runtime config",
        "SCAN_INTERVAL_MS=600000",
        "PAPER_TRADING=true",
        "WALLET_PRIVATE_KEY=wallet-private-value-0",
        "HELIUS_API_KEY=helius-api-value-1",
        "SOLANA_RPC_URL=https://mainnet.example/?api-key=rpc-key-value-2",
        "TELEGRAM_BOT_TOKEN=telegram-token-3",
      ].join("\n"),
      env: [],
    };
    withConfigProbe(logPath, () => {
      const kernelCase = {
        name: input.name,
        configToml: input.config_toml,
        dotenv: input.dotenv,
        env: input.env,
      };
      const docs = runConfigLayersKernelCases([kernelCase], { binary: CONFIG_PROBE });
      expect(docs).not.toBeNull();
      expect(docs?.[0]).toEqual(normalizeConfigLayersDocumentTs(input));
      expect(parseDotEnvText(input.dotenv ?? "")).toEqual(parseDotEnvTextTs(input.dotenv ?? ""));
    });

    const logged = readFileSync(logPath, "utf8");
    expect(logged).toContain("SCAN_INTERVAL_MS");
    expect(logged).toContain("PAPER_TRADING");
    for (const secret of SECRET_VALUES) {
      expect(logged).not.toContain(secret);
    }
    for (const key of SECRET_KEYS) {
      expect(logged).not.toContain(key);
    }
  });

  it("redacts secret TOML leaves, preserving raw values and admission warnings", () => {
    const logPath = join(dir, "toml-kernel.log");
    const input: ConfigLayersCaseInput = {
      name: "config.toml",
      config_toml: [
        "SCAN_INTERVAL_MS = 600000",
        "PAPER_TRADING = true",
        'WALLET_PRIVATE_KEY = "wallet-private-value-0"',
        'HELIUS_API_KEY = "helius-api-value-1"',
        'SOLANA_RPC_URL = "https://mainnet.example/?api-key=rpc-key-value-2"',
        'TELEGRAM_BOT_TOKEN = "telegram-token-3"',
      ].join("\n"),
      dotenv: null,
      env: [],
    };
    withConfigProbe(logPath, () => {
      const kernelCase = {
        name: input.name,
        configToml: input.config_toml,
        dotenv: input.dotenv,
        env: input.env,
      };
      const docs = runConfigLayersKernelCases([kernelCase], { binary: CONFIG_PROBE });
      expect(docs).not.toBeNull();
      expect(docs?.[0]).toEqual(normalizeConfigLayersDocumentTs(input));

      const parsed = parseConfigTomlText(input.config_toml ?? "");
      expect(parsed.values.get("WALLET_PRIVATE_KEY")).toBe(SECRET_VALUES[0]);
      expect(parsed.values.get("HELIUS_API_KEY")).toBe(SECRET_VALUES[1]);
      expect(parsed.values.get("SOLANA_RPC_URL")).toContain(SECRET_VALUES[2]!);
      expect(parsed.values.get("TELEGRAM_BOT_TOKEN")).toBe(SECRET_VALUES[3]);
      expect(parsed.warnings).toEqual(parseConfigTomlTextTs(input.config_toml ?? "").warnings);
    });

    const logged = readFileSync(logPath, "utf8");
    // The key lines stay so the kernel reproduces the env-only admission warnings.
    for (const key of SECRET_KEYS) {
      expect(logged).toContain(key);
    }
    for (const secret of SECRET_VALUES) {
      expect(logged).not.toContain(secret);
    }
  });

  it("falls back to TS instead of sending a .env whose secret value appears elsewhere", () => {
    const logPath = join(dir, "leaky-dotenv.log");
    const dotenv = [
      "WALLET_PRIVATE_KEY=wallet-private-value-0",
      "NOTE=wallet-private-value-0",
    ].join("\n");
    withConfigProbe(logPath, () => {
      const docs = runConfigLayersKernelCases(
        [{ name: ".env", configToml: null, dotenv, env: [] }],
        { binary: CONFIG_PROBE },
      );
      expect(docs).toBeNull();
      expect(existsSync(logPath)).toBe(false);
      expect(parseDotEnvText(dotenv)).toEqual(parseDotEnvTextTs(dotenv));
    });
  });

  it("reports the kernel fallback reason without changing the null contract", () => {
    const reasons: Array<"unavailable" | "unsanitizable" | "kernel_error"> = [];
    const onFallback = (reason: "unavailable" | "unsanitizable" | "kernel_error") => {
      reasons.push(reason);
    };
    const leaky = "WALLET_PRIVATE_KEY=wallet-private-value-0\nNOTE=wallet-private-value-0";
    expect(
      runConfigLayersKernelCases([{ name: ".env", configToml: null, dotenv: leaky, env: [] }], {
        binary: CONFIG_PROBE,
        onFallback,
      }),
    ).toBeNull();
    expect(reasons).toEqual(["unsanitizable"]);

    reasons.length = 0;
    expect(
      runConfigLayersKernelCases(
        [{ name: ".env", configToml: null, dotenv: "SAFE_VALUE=ok", env: [] }],
        { binary: null, onFallback },
      ),
    ).toBeNull();
    expect(reasons).toEqual(["unavailable"]);

    reasons.length = 0;
    expect(
      runConfigLayersKernelCases(
        [{ name: ".env", configToml: null, dotenv: "SAFE_VALUE=ok", env: [] }],
        { binary: "/bin/false", onFallback },
      ),
    ).toBeNull();
    expect(reasons).toEqual(["kernel_error"]);
  });
});
