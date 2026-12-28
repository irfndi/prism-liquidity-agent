/**
 * Signed strategy config packs (marketplace Mode A local foundation).
 *
 * Uses ephemeral Ed25519 keypairs only — no hardcoded secrets — and covers
 * sign/verify round-trips, tampering, engine-version audits, impossible dates,
 * forbidden secret/live keys, paper-first install output, deterministic diff
 * previews, and the local `copy-feed --verify-pack` CLI path.
 */
import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import {
  CONFIG_PACK_SCHEMA_VERSION,
  ConfigPackError,
  buildConfigPack,
  diffConfigPack,
  preparePackInstallToml,
  verifyConfigPack,
  type ConfigPack,
  type ConfigPackInput,
  type ConfigPackInputV2,
  type ConfigPackV1,
} from "../engine/config-pack.js";
import { parseConfigTomlText } from "../engine/config-toml.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, "..", "cli", "index.ts");
const ARTIFACT_DIR = path.join(__dirname, "tmp-e2e");
const tmpRoots: string[] = [];

afterAll(() => {
  for (const root of tmpRoots) {
    if (fs.existsSync(root)) fs.rmSync(root, { recursive: true, force: true });
  }
});

interface KeyMaterial {
  readonly privateKey: KeyObject;
  readonly privateKeyPem: string;
  readonly publicKey: KeyObject;
  readonly publicKeyPem: string;
}

function makeKeyPair(): KeyMaterial {
  const pair = generateKeyPairSync("ed25519");
  return {
    privateKey: pair.privateKey,
    privateKeyPem: pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    publicKey: pair.publicKey,
    publicKeyPem: pair.publicKey.export({ type: "spki", format: "pem" }).toString(),
  };
}

const VALID_PROFILE = [
  "SCAN_INTERVAL_MS = 60000",
  "MARKET_SCAN_ENABLED = true",
  "MAX_OPEN_POSITIONS = 4",
  "MAX_ENTRY_SIZE_USD = 250",
  "IL_PROTECTION_ENABLED = true",
  "",
].join("\n");

function packInput(overrides: Partial<ConfigPackInput> = {}): ConfigPackInput {
  return {
    packId: "sol-runner-conservative",
    version: "1.0.0",
    title: "Conservative SOL runner",
    description: "Paper-first runner profile with tight caps.",
    creatorHandle: "@alice",
    minEngineVersion: "0.8.0",
    createdAt: "2026-12-20T00:00:00.000Z",
    changelog: "Initial release",
    profileToml: VALID_PROFILE,
    ...overrides,
  };
}

function parseCliJson<T>(text: string): T {
  // SAFETY: local copy-feed CLI modes emit one documented JSON envelope; fields are asserted below.
  return JSON.parse(text) as T;
}

function expectPackError<T>(run: () => T, code: string): void {
  try {
    run();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigPackError);
    if (error instanceof ConfigPackError) expect(error.code).toBe(code);
    return;
  }
  throw new Error(`expected ConfigPackError ${code}`);
}

function verifyOk(raw: string | ConfigPack, currentEngineVersion = "0.8.0") {
  const result = verifyConfigPack(raw, { currentEngineVersion });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result;
}

describe("signed strategy config packs", () => {
  it("builds deterministic Ed25519-signed packs and verifies from object or JSON", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInput(), keys.privateKey);
    const fromPem = buildConfigPack(packInput(), keys.privateKeyPem);

    expect(pack.schemaVersion).toBe(CONFIG_PACK_SCHEMA_VERSION);
    expect(pack.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Buffer.from(pack.signature, "base64")).toHaveLength(64);
    expect(pack.creatorPubkeyPem).toContain("BEGIN PUBLIC KEY");
    expect(fromPem.sha256).toBe(pack.sha256);
    expect(fromPem.signature).toBe(pack.signature);
    expect(fromPem.creatorPubkeyPem).toBe(pack.creatorPubkeyPem);

    const verified = verifyOk(pack);
    expect(verified.pack.packId).toBe("sol-runner-conservative");
    expect(verified.pack.version).toBe("1.0.0");
    expect(verified.parsedKeys.get("SCAN_INTERVAL_MS")).toBe("60000");
    expect(verified.parsedKeys.get("MARKET_SCAN_ENABLED")).toBe("true");
    expect(verified.parsedKeys.get("MAX_OPEN_POSITIONS")).toBe("4");

    const verifiedText = verifyOk(JSON.stringify(pack));
    expect(verifiedText.pack.sha256).toBe(pack.sha256);
    expect(verifiedText.parsedKeys.get("MAX_ENTRY_SIZE_USD")).toBe("250");

    const trusted = verifyConfigPack(pack, {
      currentEngineVersion: "0.8.0",
      trustedPubkeyPem: keys.publicKeyPem,
    });
    expect(trusted.ok).toBe(true);

    const rawDer = Buffer.from(keys.publicKey.export({ type: "spki", format: "der" }));
    const rawBase64 = rawDer.subarray(rawDer.length - 32).toString("base64");
    const trustedRaw = verifyConfigPack(pack, {
      currentEngineVersion: "0.8.0",
      trustedPubkeyPem: rawBase64,
    });
    expect(trustedRaw.ok).toBe(true);
  });

  it("rejects tampered content, digest, signature, and wrong trusted keys", () => {
    const keys = makeKeyPair();
    const other = makeKeyPair();
    const pack = buildConfigPack(packInput(), keys.privateKey);

    const tamperedProfile = verifyConfigPack(
      { ...pack, profileToml: pack.profileToml.replace("60000", "30000") },
      { currentEngineVersion: "0.8.0" },
    );
    expect(tamperedProfile.ok).toBe(false);
    if (!tamperedProfile.ok) expect(tamperedProfile.code).toBe("digest_mismatch");

    const tamperedTitle = verifyConfigPack(
      { ...pack, title: "Tampered title" },
      { currentEngineVersion: "0.8.0" },
    );
    expect(tamperedTitle.ok).toBe(false);
    if (!tamperedTitle.ok) expect(tamperedTitle.code).toBe("digest_mismatch");

    const flippedSignature = Buffer.from(pack.signature, "base64");
    flippedSignature[0] = (flippedSignature[0] ?? 0) ^ 0xff;
    const tamperedSignature = verifyConfigPack(
      { ...pack, signature: flippedSignature.toString("base64") },
      { currentEngineVersion: "0.8.0" },
    );
    expect(tamperedSignature.ok).toBe(false);
    if (!tamperedSignature.ok) expect(tamperedSignature.code).toBe("signature_invalid");

    const malformedSignature = verifyConfigPack(
      { ...pack, signature: "not-base64 !!!" },
      { currentEngineVersion: "0.8.0" },
    );
    expect(malformedSignature.ok).toBe(false);
    if (!malformedSignature.ok) expect(malformedSignature.code).toBe("signature_invalid");

    const wrongTrusted = verifyConfigPack(pack, {
      currentEngineVersion: "0.8.0",
      trustedPubkeyPem: other.publicKeyPem,
    });
    expect(wrongTrusted.ok).toBe(false);
    if (!wrongTrusted.ok) expect(wrongTrusted.code).toBe("untrusted_pubkey");

    const bareDigestSignature = sign(
      null,
      Buffer.from(pack.sha256, "utf8"),
      keys.privateKey,
    ).toString("base64");
    const missingDomainSeparator = verifyConfigPack(
      { ...pack, signature: bareDigestSignature },
      { currentEngineVersion: "0.8.0" },
    );
    expect(missingDomainSeparator.ok).toBe(false);
    if (!missingDomainSeparator.ok) expect(missingDomainSeparator.code).toBe("signature_invalid");

    const invalidJson = verifyConfigPack("{not-json", { currentEngineVersion: "0.8.0" });
    expect(invalidJson.ok).toBe(false);
    if (!invalidJson.ok) expect(invalidJson.code).toBe("invalid_schema");
  });

  it("enforces engine compatibility and strict calendar dates", () => {
    const keys = makeKeyPair();
    const futurePack = buildConfigPack(packInput({ minEngineVersion: "9.0.0" }), keys.privateKey);
    const incompatible = verifyConfigPack(futurePack, { currentEngineVersion: "0.8.0" });
    expect(incompatible.ok).toBe(false);
    if (!incompatible.ok) expect(incompatible.code).toBe("engine_version_incompatible");
    expect(verifyConfigPack(futurePack, { currentEngineVersion: "9.0.0" }).ok).toBe(true);

    const badEngineVersion = verifyConfigPack(futurePack, { currentEngineVersion: "nope" });
    expect(badEngineVersion.ok).toBe(false);
    if (!badEngineVersion.ok) expect(badEngineVersion.code).toBe("invalid_engine_version");

    for (const impossible of [
      "2026-02-30T00:00:00.000Z",
      "2026-02-30T00:30:00+02:00",
      "2026-02-30T00:00:00Z",
      "2026-13-01T00:00:00.000Z",
      "+275760-09-13T00:00:00.000Z",
      "1969-12-31T23:59:59.000Z",
      "0001-01-01T00:00:00.000Z",
    ]) {
      expectPackError(
        () => buildConfigPack(packInput({ createdAt: impossible }), keys.privateKey),
        "invalid_date",
      );
    }
    expect(
      buildConfigPack(packInput({ createdAt: "1970-01-01T00:00:00.000Z" }), keys.privateKey)
        .createdAt,
    ).toBe("1970-01-01T00:00:00.000Z");
    expect(
      buildConfigPack(packInput({ createdAt: "9999-12-31T23:59:59.999Z" }), keys.privateKey)
        .createdAt,
    ).toBe("9999-12-31T23:59:59.999Z");
    const offsetDate = "2026-12-20T00:30:00+02:00";
    const offsetPack = buildConfigPack(packInput({ createdAt: offsetDate }), keys.privateKey);
    expect(offsetPack.createdAt).toBe(offsetDate);
    expect(verifyOk(offsetPack).pack.createdAt).toBe(offsetDate);
    const validPack = buildConfigPack(packInput(), keys.privateKey);
    const forgedDate = verifyConfigPack(
      { ...validPack, createdAt: "2026-02-30T00:00:00.000Z" },
      { currentEngineVersion: "0.8.0" },
    );
    expect(forgedDate.ok).toBe(false);
    if (!forgedDate.ok) expect(forgedDate.code).toBe("invalid_date");
    const forgedOffsetDate = verifyConfigPack(
      { ...validPack, createdAt: "2026-02-30T00:30:00+02:00" },
      { currentEngineVersion: "0.8.0" },
    );
    expect(forgedOffsetDate.ok).toBe(false);
    if (!forgedOffsetDate.ok) expect(forgedOffsetDate.code).toBe("invalid_date");
    expect(
      buildConfigPack(packInput({ createdAt: "2024-02-29T00:00:00.000Z" }), keys.privateKey)
        .createdAt,
    ).toBe("2024-02-29T00:00:00.000Z");
  });

  it("fails closed on forbidden secret, authority, infra, and live-trading keys", () => {
    const keys = makeKeyPair();
    const valid = buildConfigPack(packInput(), keys.privateKey);
    const forbiddenLines: ReadonlyArray<readonly [string, string]> = [
      ['WALLET_PRIVATE_KEY = "secret"', "forbidden_key"],
      ['HELIUS_API_KEY = "secret"', "forbidden_key"],
      ['SOLANA_RPC_URL = "https://rpc.example.com"', "forbidden_key"],
      ["RPC_MIN_INTERVAL_MS = 100", "forbidden_key"],
      ['JUPITER_API_KEY = "secret"', "forbidden_key"],
      ['CLOUDFLARE_API_TOKEN = "secret"', "forbidden_key"],
      ['TELEGRAM_BOT_TOKEN = "secret"', "forbidden_key"],
      ['COPY_SIGNALS_TOKEN = "secret"', "forbidden_key"],
      ["VERSION_POLICY_OVERRIDE = true", "forbidden_key"],
      ["FORCE_UPDATE_ENABLED = true", "forbidden_key"],
      ["RAYDIUM_LIVE_ENABLED = true", "forbidden_key"],
      ['SQLITE_DB_PATH = "/tmp/prism.db"', "forbidden_key"],
      ["PAPER_TRADING = false", "paper_only_violation"],
      ['AUTONOMOUS_TOKEN_MODE = "live"', "paper_only_violation"],
      ['AUTONOMOUS_TOKEN_MODE = "canary"', "paper_only_violation"],
      ['AGENT_INSTANCE_ID = "primary"', "forbidden_key"],
      ['AGENT_PROPOSAL_MODE = "supervised"', "forbidden_key"],
      ['ENTRY_STRATEGY_TYPE = "https://evil.example/x"', "forbidden_key"],
    ];
    for (const [line, expectedCode] of forbiddenLines) {
      const profile = `${VALID_PROFILE}${line}\n`;
      expectPackError(
        () => buildConfigPack(packInput({ profileToml: profile }), keys.privateKey),
        expectedCode,
      );
      const rawPack = { ...valid, profileToml: profile };
      const verdict = verifyConfigPack(rawPack, { currentEngineVersion: "0.8.0" });
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.code).toBe(expectedCode);
    }

    const explicitPaperTrue = buildConfigPack(
      packInput({ profileToml: `${VALID_PROFILE}PAPER_TRADING = true\n` }),
      keys.privateKey,
    );
    expect(verifyOk(explicitPaperTrue).parsedKeys.get("PAPER_TRADING")).toBe("true");
  });

  it("allows only off or shadow for AUTONOMOUS_TOKEN_MODE and rejects canary/live in build and verify", () => {
    const keys = makeKeyPair();
    for (const rejected of ["canary", "CANARY", "live", " later ", "on", ""]) {
      const profile = `${VALID_PROFILE}AUTONOMOUS_TOKEN_MODE = "${rejected}"\n`;
      expectPackError(
        () => buildConfigPack(packInput({ profileToml: profile }), keys.privateKey),
        "paper_only_violation",
      );
    }
    const valid = buildConfigPack(packInput(), keys.privateKey);
    for (const rejected of ["canary", "live"]) {
      const profile = `${VALID_PROFILE}AUTONOMOUS_TOKEN_MODE = "${rejected}"\n`;
      const verdict = verifyConfigPack(
        { ...valid, profileToml: profile },
        { currentEngineVersion: "0.8.0" },
      );
      expect(verdict.ok).toBe(false);
      if (!verdict.ok) expect(verdict.code).toBe("paper_only_violation");
    }
    for (const [raw, normalized] of [
      ["off", "off"],
      ["shadow", "shadow"],
      [" OFF ", "off"],
      ["Shadow", "shadow"],
    ] as const) {
      const profile = `${VALID_PROFILE}AUTONOMOUS_TOKEN_MODE = "${raw}"\n`;
      const pack = buildConfigPack(packInput({ profileToml: profile }), keys.privateKey);
      expect(verifyOk(pack).parsedKeys.get("AUTONOMOUS_TOKEN_MODE")).toBe(normalized);
    }
  });

  it("tolerates a retired config key: verifies the old signature and drops it at install", () => {
    const keys = makeKeyPair();
    // A pack signed while the idle-redeploy lane existed still carries its
    // keys. Retiring them must not turn a valid signature into `forbidden_key`:
    // the key stays in the canonical profile (so the signature verifies) and
    // is dropped from the installed profile (so the dead knob is never applied).
    const profile = `${VALID_PROFILE}IDLE_REDEPLOY_ENABLED = true\nIDLE_REDEPLOY_THRESHOLD_USD = 250\n`;
    const pack = buildConfigPack(packInput({ profileToml: profile }), keys.privateKey);
    const verdict = verifyConfigPack(pack, { currentEngineVersion: "0.8.0" });
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.parsedKeys.get("IDLE_REDEPLOY_ENABLED")).toBe("true");
    }
    const installed = parseConfigTomlText(preparePackInstallToml(pack));
    expect(installed.parseError).toBeNull();
    expect(installed.values.has("IDLE_REDEPLOY_ENABLED")).toBe(false);
    expect(installed.values.has("IDLE_REDEPLOY_THRESHOLD_USD")).toBe(false);
    expect(installed.values.get("PAPER_TRADING")).toBe("true");
    // The genuinely unknown key stays fail-closed.
    expectPackError(
      () =>
        buildConfigPack(
          packInput({ profileToml: `${VALID_PROFILE}NOT_A_PRISM_KEY = 1\n` }),
          keys.privateKey,
        ),
      "forbidden_key",
    );
  });

  it("always forces PAPER_TRADING=true in the installed profile TOML", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInput(), keys.privateKey);
    const installToml = preparePackInstallToml(pack);
    expect(installToml).toContain("PAPER_TRADING = true");
    const parsed = parseConfigTomlText(installToml);
    expect(parsed.parseError).toBeNull();
    expect(parsed.values.get("PAPER_TRADING")).toBe("true");
    expect(parsed.values.get("MAX_OPEN_POSITIONS")).toBe("4");
    expect(parsed.values.get("SCAN_INTERVAL_MS")).toBe("60000");

    const fromString = preparePackInstallToml(VALID_PROFILE);
    expect(parseConfigTomlText(fromString).values.get("PAPER_TRADING")).toBe("true");

    const paperTruePack = buildConfigPack(
      packInput({ profileToml: `${VALID_PROFILE}PAPER_TRADING = true\n` }),
      keys.privateKey,
    );
    expect(
      parseConfigTomlText(preparePackInstallToml(paperTruePack)).values.get("PAPER_TRADING"),
    ).toBe("true");

    const unsafePack: ConfigPackV1 = {
      ...pack,
      profileToml: `${VALID_PROFILE}PAPER_TRADING = false\n`,
    };
    const forcedSafe = preparePackInstallToml(unsafePack);
    expect(parseConfigTomlText(forcedSafe).values.get("PAPER_TRADING")).toBe("true");
  });

  it("computes a deterministic sorted diff preview", () => {
    const current = [
      "SCAN_INTERVAL_MS = 60000",
      "MAX_OPEN_POSITIONS = 3",
      "IL_PROTECTION_ENABLED = true",
      "",
    ].join("\n");
    const next = [
      "MAX_OPEN_POSITIONS = 3",
      "MAX_ENTRY_SIZE_USD = 200",
      "SCAN_INTERVAL_MS = 30000",
      "",
    ].join("\n");
    const reorderedCurrent = [
      "IL_PROTECTION_ENABLED = true",
      "MAX_OPEN_POSITIONS = 3",
      "SCAN_INTERVAL_MS = 60000",
      "",
    ].join("\n");
    const diff = diffConfigPack(current, next);
    expect(diff).toEqual({
      added: [{ key: "MAX_ENTRY_SIZE_USD", value: "200" }],
      changed: [{ key: "SCAN_INTERVAL_MS", from: "60000", to: "30000" }],
      removed: [{ key: "IL_PROTECTION_ENABLED", value: "true" }],
    });
    expect(diffConfigPack(reorderedCurrent, next)).toEqual(diff);
    expect(diffConfigPack(current, next)).toEqual(diff);
  });

  it("diffs a prepared install profile so omitted PAPER_TRADING is forced true", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInput(), keys.privateKey);
    const installToml = preparePackInstallToml(pack);
    const diff = diffConfigPack("PAPER_TRADING = false\nSCAN_INTERVAL_MS = 60000\n", installToml);
    expect(diff.changed).toContainEqual({
      key: "PAPER_TRADING",
      from: "false",
      to: "true",
    });
    expect(diff.removed.map((entry) => entry.key)).not.toContain("PAPER_TRADING");
  });

  it("verifies a signed pack locally through the copy-feed CLI", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInput(), keys.privateKey);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "prism-config-pack-cli-"));
    tmpRoots.push(root);
    const packPath = path.join(root, "pack.json");
    const profilePath = path.join(root, "config.toml");
    const liveProfilePath = path.join(root, "live-config.toml");
    fs.writeFileSync(packPath, JSON.stringify(pack, null, 2));
    fs.writeFileSync(
      profilePath,
      ["SCAN_INTERVAL_MS = 60000", "MAX_OPEN_POSITIONS = 3", "TRAILING_STOP_PCT = 0.1", ""].join(
        "\n",
      ),
    );
    fs.writeFileSync(
      liveProfilePath,
      [
        "PAPER_TRADING = false",
        "SCAN_INTERVAL_MS = 60000",
        "MAX_OPEN_POSITIONS = 3",
        "TRAILING_STOP_PCT = 0.1",
        "",
      ].join("\n"),
    );
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries({
      ...process.env,
      NO_COLOR: "1",
      HOME: root,
      PRISM_INSTALL_DIR: path.join(root, "install"),
      PRISM_CONFIG_DIR: path.join(root, "config"),
      PRISM_DATA_DIR: path.join(root, "data"),
    })) {
      if (value !== undefined) env[key] = value;
    }
    const result = Bun.spawnSync(
      [
        process.execPath,
        CLI,
        "copy-feed",
        "--verify-pack",
        packPath,
        "--profile",
        profilePath,
        "--current-version",
        "0.8.0",
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    expect(result.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(result.stdout);
    const stderr = new TextDecoder().decode(result.stderr);
    const warning =
      "WARNING: verified against pack's self-declared key only; pass --pack-pubkey-file to bind to a trusted creator";
    expect(stderr).toContain(warning);
    const parsed = parseCliJson<{
      ok: boolean;
      trustedKeyPinned: boolean;
      warning?: string;
      pack: ConfigPackV1;
      installToml: string;
      diff: {
        added: Array<{ key: string }>;
        changed: Array<{ key: string }>;
        removed: Array<{ key: string }>;
      };
    }>(stdout);
    expect(parsed.ok).toBe(true);
    expect(parsed.trustedKeyPinned).toBe(false);
    expect(parsed.warning).toBe(warning);
    expect(parsed.pack.sha256).toBe(pack.sha256);
    expect(parsed.installToml).toContain("PAPER_TRADING = true");
    expect(parsed.diff.added.map((entry) => entry.key)).toContain("MAX_ENTRY_SIZE_USD");
    expect(parsed.diff.changed.map((entry) => entry.key)).toContain("MAX_OPEN_POSITIONS");
    expect(parsed.diff.removed.map((entry) => entry.key)).toContain("TRAILING_STOP_PCT");
    expect(parsed.diff.added.map((entry) => entry.key)).toContain("PAPER_TRADING");

    const liveProfileResult = Bun.spawnSync(
      [
        process.execPath,
        CLI,
        "copy-feed",
        "--verify-pack",
        packPath,
        "--profile",
        liveProfilePath,
        "--current-version",
        "0.8.0",
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    expect(liveProfileResult.exitCode).toBe(0);
    const liveParsed = parseCliJson<{
      ok: boolean;
      diff: {
        added: Array<{ key: string }>;
        changed: Array<{ key: string; from: string; to: string }>;
        removed: Array<{ key: string }>;
      };
    }>(new TextDecoder().decode(liveProfileResult.stdout));
    expect(liveParsed.ok).toBe(true);
    expect(liveParsed.diff.changed).toContainEqual({
      key: "PAPER_TRADING",
      from: "false",
      to: "true",
    });
    expect(liveParsed.diff.removed.map((entry) => entry.key)).not.toContain("PAPER_TRADING");

    const publicPath = path.join(root, "creator.pub.pem");
    fs.writeFileSync(publicPath, keys.publicKeyPem);
    const pinnedResult = Bun.spawnSync(
      [
        process.execPath,
        CLI,
        "copy-feed",
        "--verify-pack",
        packPath,
        "--pack-pubkey-file",
        publicPath,
        "--current-version",
        "0.8.0",
      ],
      { env, stdout: "pipe", stderr: "pipe" },
    );
    expect(pinnedResult.exitCode).toBe(0);
    const pinnedStdout = new TextDecoder().decode(pinnedResult.stdout);
    const pinnedStderr = new TextDecoder().decode(pinnedResult.stderr);
    expect(pinnedStderr).not.toContain("WARNING:");
    const pinned = parseCliJson<{
      ok: boolean;
      trustedKeyPinned: boolean;
      warning?: string;
    }>(pinnedStdout);
    expect(pinned.ok).toBe(true);
    expect(pinned.trustedKeyPinned).toBe(true);
    expect(pinned.warning).toBeUndefined();

    fs.mkdirSync(ARTIFACT_DIR, { recursive: true });
    fs.writeFileSync(path.join(ARTIFACT_DIR, "config-pack-verify.json"), stdout);
  });
});

describe("schema 2 config packs (nested Tier 0 + Tier 1 override allowlist)", () => {
  const TIER0_BODY = [
    "schema_version = 1",
    'preset = "balanced"',
    "",
    "[risk]",
    "max_open_positions = 3",
    "",
    "[trading]",
    "paper = true",
    "",
  ].join("\n");

  function packInputV2(overrides: Partial<ConfigPackInputV2> = {}) {
    return {
      packId: "sol-runner-v2",
      version: "2.0.0",
      title: "Schema 2 SOL runner",
      creatorHandle: "@alice",
      minEngineVersion: "0.8.0",
      prismCompat: { min: "0.8.0", max: "1.0.0" },
      createdAt: "2026-12-21T00:00:00.000Z",
      tier0Toml: TIER0_BODY,
      overrides: [{ key: "MARKET_SCAN_TOP_K", value: "18" }],
      measuredFrom: { from: "2026-12-01T00:00:00.000Z", to: "2026-12-20T00:00:00.000Z" },
      ...overrides,
    };
  }

  it("builds, signs and verifies a schema 2 pack with Tier 0 body and Tier 1 overrides", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInputV2(), keys.privateKey);
    expect(pack.schemaVersion).toBe(2);
    expect(pack.overrides).toEqual([{ key: "MARKET_SCAN_TOP_K", value: "18" }]);
    const verified = verifyOk(pack, "0.8.0");
    expect(verified.pack.schemaVersion).toBe(2);
    expect(verified.parsedKeys.get("MARKET_SCAN_TOP_K")).toBe("18");
    expect(verified.parsedKeys.get("MAX_OPEN_POSITIONS")).toBe("3");
    expect(verified.parsedKeys.get("PAPER_TRADING")).toBe("true");
    if (verified.pack.schemaVersion !== 2) throw new Error("expected schema 2 pack");
    expect(verified.pack.measuredFrom.to).toBe("2026-12-20T00:00:00.000Z");
  });

  it("emits install TOML that merges the Tier 0 body with overrides and forces paper trading", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInputV2(), keys.privateKey);
    const parsed = parseConfigTomlText(preparePackInstallToml(pack));
    expect(parsed.values.get("MARKET_SCAN_TOP_K")).toBe("18");
    expect(parsed.values.get("MAX_OPEN_POSITIONS")).toBe("3");
    expect(parsed.values.get("PAPER_TRADING")).toBe("true");
  });

  it("rejects non-Tier-1 overrides, paper-disabled bodies and bad measured windows", () => {
    const keys = makeKeyPair();
    expectPackError(
      () =>
        buildConfigPack(
          packInputV2({ overrides: [{ key: "WALLET_PRIVATE_KEY", value: "x" }] }),
          keys.privateKey,
        ),
      "override_not_allowed",
    );
    expectPackError(
      () =>
        buildConfigPack(
          packInputV2({ overrides: [{ key: "HOT_WINDOW_ENABLED", value: "true" }] }),
          keys.privateKey,
        ),
      "override_not_allowed",
    );
    expectPackError(
      () =>
        buildConfigPack(
          packInputV2({
            tier0Toml: 'schema_version = 1\npreset = "balanced"\n[trading]\npaper = false\n',
          }),
          keys.privateKey,
        ),
      "paper_only_violation",
    );
    expectPackError(
      () =>
        buildConfigPack(
          packInputV2({
            measuredFrom: { from: "2026-12-21T00:00:00.000Z", to: "2026-12-20T00:00:00.000Z" },
          }),
          keys.privateKey,
        ),
      "invalid_date",
    );
  });

  it("rejects tampering with the Tier 0 body or overrides", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInputV2(), keys.privateKey);
    const tampered = verifyConfigPack(
      { ...pack, overrides: [{ key: "MARKET_SCAN_TOP_K", value: "30" }] },
      { currentEngineVersion: "0.8.0" },
    );
    expect(tampered.ok).toBe(false);
    if (!tampered.ok) expect(tampered.code).toBe("digest_mismatch");

    const tamperedTier0 = verifyConfigPack(
      {
        ...pack,
        tier0Toml: TIER0_BODY.replace("max_open_positions = 3", "max_open_positions = 9"),
      },
      { currentEngineVersion: "0.8.0" },
    );
    expect(tamperedTier0.ok).toBe(false);
  });

  it("enforces the prismCompat range against the running engine version", () => {
    const keys = makeKeyPair();
    const pack = buildConfigPack(packInputV2(), keys.privateKey);
    const tooNew = verifyConfigPack(pack, { currentEngineVersion: "1.1.0" });
    expect(tooNew.ok).toBe(false);
    if (!tooNew.ok) expect(tooNew.code).toBe("engine_version_incompatible");
    const tooOld = verifyConfigPack(pack, { currentEngineVersion: "0.7.0" });
    expect(tooOld.ok).toBe(false);
  });
});
