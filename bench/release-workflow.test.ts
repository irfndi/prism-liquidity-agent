import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const releaseWorkflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url)),
  "utf8",
);

const BLOOD_MACOS_ARM64_SHA256 = "302e8fa1c7cdf15822870f8c4577eb7fd1f4796f06beedba6f545f2ac55007ed";

// Gates that must succeed before a release may publish. build-darwin-arm64 is
// deliberately absent: macOS runner starvation must never block a Linux
// release, so it is the one dependency exempt from the hard gate.
const REQUIRED_GATES = [
  "version-guard",
  "lint",
  "test",
  "formal-proof",
  "build-bundles",
  "native-extras",
] as const;

// Bundles a release must always ship, regardless of the macOS pool.
const GUARANTEED_BUNDLES = "linux-x64 linux-arm64 darwin-x64";

function jobBlock(name: string, source = releaseWorkflow): string {
  const marker = `\n  ${name}:\n`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`missing workflow job ${name}`);
  const rest = source.slice(start + marker.length);
  const next = rest.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

function stepBlock(job: string, name: string): string {
  const marker = `- name: ${name}`;
  const start = job.indexOf(marker);
  if (start === -1) throw new Error(`missing workflow step ${name}`);
  const rest = job.slice(start + marker.length);
  const next = rest.search(/\n {6}- (name|uses):/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("release workflow mandatory gates", () => {
  it("requires every bundle/proof gate and runs even when the macOS job did not", () => {
    const release = jobBlock("release");
    expect(release).toContain(
      "needs: [version-guard, lint, test, formal-proof, build-bundles, native-extras, build-darwin-arm64]",
    );
    expect(release).toMatch(/if: \$\{\{ always\(\) && needs\.version-guard\.result == 'success'/);
    for (const gate of REQUIRED_GATES) {
      expect(release).toContain(`needs.${gate}.result == 'success'`);
    }
    // A macOS starvation failure must not turn into a release failure: the
    // publish gate keys only on the mandatory jobs above.
    expect(release).not.toContain("needs.build-darwin-arm64.result == 'success'");
  });

  it("keeps build-bundles gating only linux-x64, linux-arm64 and darwin-x64", () => {
    const bundles = jobBlock("build-bundles");
    expect(bundles).toMatch(/- os: ubuntu-24\.04\n {12}platform-key: linux-x64/);
    expect(bundles).toMatch(/- os: ubuntu-24\.04-arm\n {12}platform-key: linux-arm64/);
    expect(bundles).toMatch(/- os: ubuntu-latest\n {12}platform-key: darwin-x64/);
    expect(bundles).not.toMatch(/- os: macos/);
    expect(bundles).not.toContain("platform-key: darwin-arm64");
  });
});

describe("build-darwin-arm64 decoupling", () => {
  it("runs in its own non-blocking macOS job with the sibling gate set", () => {
    const darwin = jobBlock("build-darwin-arm64");
    expect(darwin).toMatch(/needs: \[version-guard, lint, test, formal-proof\]/);
    expect(darwin).toMatch(/runs-on: macos-(15|latest)/);
    expect(darwin).toContain("continue-on-error: true");
    expect(darwin).toContain("timeout-minutes: 25");
    expect(darwin).toContain("outputs:");
    expect(darwin).toContain("built: ${{ steps.bundle.outputs.built }}");
  });

  it("uploads the same bundle outputs as the blocking matrix rows", () => {
    const darwin = jobBlock("build-darwin-arm64");
    for (const expected of [
      "name: bundle-darwin-arm64",
      "prism-v*.tar.gz",
      "prism-v*.tar.gz.sha256",
      "prism-blood-kernels-*",
      "PRISM_BLOOD_BIN: prism-blood-kernels-darwin-arm64",
    ]) {
      expect(darwin).toContain(expected);
    }
  });

  it("keeps the pinned Blood 0.0.30 macOS archive and SHA-256 intact", () => {
    const bundles = jobBlock("build-bundles");
    const darwin = jobBlock("build-darwin-arm64");
    // The blocking job block still records the moved row's unchanged pin.
    expect(bundles).toContain("blood-0.0.30-macos-arm64.tar.gz");
    expect(bundles).toContain(`blood_sha256: ${BLOOD_MACOS_ARM64_SHA256}`);
    // The sibling job verifies that exact archive against the same digest.
    expect(darwin).toContain("BLOOD_PIN: 0.0.30");
    expect(darwin).toContain("BLOOD_ARCHIVE: blood-0.0.30-macos-arm64.tar.gz");
    expect(darwin).toContain(`BLOOD_SHA256: ${BLOOD_MACOS_ARM64_SHA256}`);
  });
});

describe("release bundle completeness gate", () => {
  it("always fails closed when a guaranteed bundle or checksum is missing", () => {
    const verify = stepBlock(jobBlock("release"), "Verify release bundles are complete");
    expect(verify).toContain(`BUNDLES=(${GUARANTEED_BUNDLES})`);
    expect(verify).toContain("MISSING=1");
    expect(verify).toContain("exit 1");
    // Every required bundle is checked for both the tarball and its checksum.
    expect(verify).toContain('"prism-v${VERSION}-${platform}.tar.gz"');
    expect(verify).toContain('"prism-v${VERSION}-${platform}.tar.gz.sha256"');
    expect(verify).not.toContain("-lt 4");
  });

  it("requires darwin-arm64 only when the macOS job reported a successful build", () => {
    const verify = stepBlock(jobBlock("release"), "Verify release bundles are complete");
    expect(verify).toContain("DARWIN_ARM64_RESULT: ${{ needs.build-darwin-arm64.result }}");
    expect(verify).toContain("DARWIN_ARM64_BUILT: ${{ needs.build-darwin-arm64.outputs.built }}");
    expect(verify).toContain(`if [ "\${DARWIN_ARM64_BUILT}" = "true" ]; then`);
    expect(verify).toContain("BUNDLES+=(darwin-arm64)");
    // Starvation/failure publishes the three guaranteed bundles with a loud
    // warning naming the macOS job result.
    expect(verify).toContain(
      "::warning::darwin-arm64 bundle omitted (build-darwin-arm64 result: ${DARWIN_ARM64_RESULT})",
    );
  });
});
