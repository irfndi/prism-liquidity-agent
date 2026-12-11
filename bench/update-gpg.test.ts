// GPG release-signature verification e2e (AX-Q): generates a THROWAWAY
// test-only keypair at runtime (never the real release key), signs a
// dummy bundle, and asserts verifyGpgSignatureFiles accepts the valid
// signature and refuses tampered bundles / wrong keys. Skips when gpg
// is unavailable (CI ubuntu runners have it; lean-proof-style skip).
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyGpgSignatureFiles } from "../cli/update.js";

function gpgAvailable(): boolean {
  const r = spawnSync("gpg", ["--version"], { encoding: "utf8" });
  return !r.error && r.status === 0;
}

const describeIf = gpgAvailable() ? describe : describe.skip;

interface Fixture {
  readonly home: string;
  readonly bundlePath: string;
  readonly sigPath: string;
  readonly pubkey: string;
  readonly wrongPubkey: string;
}

function gpg(home: string, args: string[]): string {
  const r = spawnSync("gpg", ["--batch", "--quiet", "--homedir", home, ...args], {
    encoding: "utf8",
    env: { ...process.env, GNUPGHOME: home },
  });
  if (r.error) throw r.error;
  if (r.status !== 0)
    throw new Error(`gpg ${args.join(" ")} failed: ${(r.stderr ?? "").slice(0, 300)}`);
  return r.stdout ?? "";
}

function makeFixture(): Fixture {
  const home = mkdtempSync(join(tmpdir(), "prism-gpg-test-"));
  const bundlePath = join(home, "bundle.tar.gz");
  writeFileSync(bundlePath, "fake prism release bundle\n");
  gpg(home, [
    "--pinentry-mode",
    "loopback",
    "--passphrase",
    "",
    "--quick-generate-key",
    "Prism Test <test@example.com>",
    "ed25519",
    "sign",
    "never",
  ]);
  gpg(home, [
    "--pinentry-mode",
    "loopback",
    "--passphrase",
    "",
    "--quick-generate-key",
    "Wrong Key <wrong@example.com>",
    "ed25519",
    "sign",
    "never",
  ]);
  const pubkey = gpg(home, ["--armor", "--export", "Prism Test <test@example.com>"]);
  const wrongPubkey = gpg(home, ["--armor", "--export", "Wrong Key <wrong@example.com>"]);
  const sigPath = `${bundlePath}.asc`;
  gpg(home, [
    "--pinentry-mode",
    "loopback",
    "--passphrase",
    "",
    "--armor",
    "--detach-sign",
    "--default-key",
    "Prism Test <test@example.com>",
    "--output",
    sigPath,
    bundlePath,
  ]);
  return { home, bundlePath, sigPath, pubkey, wrongPubkey };
}

describeIf("release GPG verification (throwaway test keypair)", () => {
  let fx: Fixture;

  beforeAll(() => {
    fx = makeFixture();
  }, 60_000);

  afterAll(() => {
    if (fx) rmSync(fx.home, { recursive: true, force: true });
  });

  it("accepts a valid signature from the embedded key", async () => {
    await expect(
      verifyGpgSignatureFiles(fx.bundlePath, fx.sigPath, fx.pubkey),
    ).resolves.toBeUndefined();
  });

  it("refuses a tampered bundle", async () => {
    const tampered = join(fx.home, "tampered.tar.gz");
    writeFileSync(tampered, `${readFileSync(fx.bundlePath, "utf8")}evil\n`);
    await expect(verifyGpgSignatureFiles(tampered, fx.sigPath, fx.pubkey)).rejects.toThrow(
      /FAILED/,
    );
  });

  it("refuses verification against the wrong key", async () => {
    await expect(
      verifyGpgSignatureFiles(fx.bundlePath, fx.sigPath, fx.wrongPubkey),
    ).rejects.toThrow(/FAILED/);
  });
});
