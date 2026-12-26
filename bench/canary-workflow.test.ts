import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const workflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/canary.yml", import.meta.url)),
  "utf8",
);

const releaseWorkflow = readFileSync(
  fileURLToPath(new URL("../.github/workflows/release.yml", import.meta.url)),
  "utf8",
);

function jobBlock(name: string, source = workflow): string {
  const marker = `\n  ${name}:\n`;
  const start = source.indexOf(marker);
  if (start === -1) throw new Error(`missing workflow job ${name}`);
  const rest = source.slice(start + marker.length);
  const next = rest.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return next === -1 ? rest : rest.slice(0, next);
}

describe("canary workflow triggers", () => {
  it("runs nightly and on demand instead of once per main push", () => {
    expect(workflow).toMatch(
      /^on:\n {2}schedule:\n {4}- cron: "0 3 \* \* \*"\n {2}workflow_dispatch: \{\}\n/m,
    );
    expect(workflow).not.toContain("workflow_run");
  });

  it("checks out main in every job so a manual dispatch always builds main HEAD", () => {
    for (const job of ["canary-prepare", "canary-build", "canary-publish"]) {
      const block = jobBlock(job);
      expect(block).toContain("ref: main");
      expect(block).not.toContain("github.event.workflow_run");
    }
  });

  it("pins the linux-x64 builder to ubuntu-24.04 (glibc 2.39)", () => {
    const build = jobBlock("canary-build");
    expect(build).toMatch(/- os: ubuntu-24\.04\n {12}platform-key: linux-x64/);
    expect(build).not.toMatch(/- os: ubuntu-latest\n {12}platform-key: linux-x64/);
    expect(build).toMatch(/- os: ubuntu-24\.04-arm\n {12}platform-key: linux-arm64/);
    expect(build).toMatch(/- os: ubuntu-latest\n {12}platform-key: darwin-x64/);
    expect(build).toMatch(/- os: macos-latest\n {12}platform-key: darwin-arm64/);
    expect(build).toContain("glibc 2.39");
    expect(build).toContain("lib/prism-blood-kernels");
  });

  it("builds and bundles the Blood renderer with release.yml's pinned toolchain", () => {
    const build = jobBlock("canary-build");
    const release = jobBlock("build-bundles", releaseWorkflow);

    const releasePin = /BLOOD_PIN: (\S+)/.exec(release)?.[1];
    const releaseInstallSha = /BLOOD_INSTALL_SHA256: (\S+)/.exec(release)?.[1];
    expect(releasePin).toBeDefined();
    expect(releaseInstallSha).toBeDefined();

    expect(build).toContain(`BLOOD_PIN: ${releasePin}`);
    expect(build).toContain(`BLOOD_INSTALL_SHA256: ${releaseInstallSha}`);
    for (const archive of [
      "blood-0.0.23-linux-x86_64.tar.gz",
      "blood-0.0.23-linux-arm64.tar.gz",
      "blood-0.0.23-macos-arm64.tar.gz",
    ]) {
      expect(release).toContain(archive);
      expect(build).toContain(archive);
    }
    // The three native targets carry the same artifact digests release.yml
    // verifies; darwin-x64 has no upstream Blood archive and stays unbundled.
    const bloodDigests = [...release.matchAll(/blood_sha256: ([a-f0-9]{64})/g)].map((m) => m[1]);
    expect(bloodDigests).toHaveLength(3);
    for (const digest of bloodDigests) expect(build).toContain(digest);
    expect(build).toMatch(
      /platform-key: darwin-x64\n\s+bundle_platform: darwin\n\s+bundle_arch: x64\n\s+blood_archive: ""\n\s+blood_sha256: ""/,
    );

    // The binary must be built before build-bundle and handed to it exactly as
    // release.yml does, so lib/prism-blood-kernels lands inside each tarball.
    const bloodStepIndex = build.indexOf("Build Blood renderer binary");
    const bundleIndex = build.indexOf("run: bun run scripts/build-bundle.ts");
    expect(bloodStepIndex).toBeGreaterThan(-1);
    expect(bundleIndex).toBeGreaterThan(bloodStepIndex);
    expect(build).toContain(
      "PRISM_BLOOD_BIN: ${{ matrix.blood_archive != '' && format('prism-blood-kernels-{0}', matrix.platform-key) || '' }}",
    );
  });
});

describe("canary workflow publishing safeguards", () => {
  it("serializes publish runs without cancelling an in-flight canary release", () => {
    const publish = jobBlock("canary-publish");
    expect(publish).toMatch(/concurrency:\n\s+group: canary-publish\n\s+cancel-in-progress: false/);
    expect(publish).not.toMatch(
      /concurrency:\n\s+group: canary-publish\n\s+cancel-in-progress: true/,
    );
  });

  it("rejects stale candidates before publishing anything", () => {
    const publish = jobBlock("canary-publish");
    const freshnessIndex = publish.indexOf("id: freshness");
    const immutableIndex = publish.indexOf('gh release create "v${VERSION}"');
    expect(freshnessIndex).toBeGreaterThan(-1);
    expect(immutableIndex).toBeGreaterThan(freshnessIndex);
    expect(publish).toContain("commits/main");
    expect(publish).toContain("CANDIDATE_SHA: ${{ needs.canary-prepare.outputs.full_sha }}");
    expect(publish).not.toContain("github.event.workflow_run");
    const freshnessStep = publish.slice(
      publish.lastIndexOf("- name:", freshnessIndex),
      immutableIndex,
    );
    expect(freshnessStep).toMatch(/CANDIDATE_SHA.*!=\s*.*MAIN_SHA|MAIN_SHA.*!=\s*.*CANDIDATE_SHA/);
    expect(freshnessStep).toContain('echo "current=false"');
    expect(freshnessStep).toContain('echo "current=true"');
    const guarded = publish.match(/if: steps\.freshness\.outputs\.current == 'true'/g) ?? [];
    expect(guarded.length).toBeGreaterThanOrEqual(4);
  });

  it("publishes and validates an immutable versioned prerelease before flipping the pointer", () => {
    const publish = jobBlock("canary-publish");
    const immutableIndex = publish.indexOf('gh release create "v${VERSION}"');
    const validateIndex = publish.indexOf("Validate immutable canary assets are reachable");
    const pointerIndex = publish.indexOf("gh release upload canary canary-assets/manifest.json");
    expect(immutableIndex).toBeGreaterThan(-1);
    expect(validateIndex).toBeGreaterThan(immutableIndex);
    expect(pointerIndex).toBeGreaterThan(validateIndex);
    expect(publish).toContain(
      "RELEASE_KEY_PREFIX: v${{ needs.canary-prepare.outputs.canary_version }}",
    );
    expect(publish).toContain('--target "${FULL_SHA}"');
    expect(publish).toContain("--prerelease");
    expect(publish).toContain(
      "curl -fsSL --retry 4 --retry-delay 5 --retry-all-errors --max-time 60",
    );
    expect(publish).toContain("REQUIRE_ALL_BUNDLES=true");
  });

  it("forces a reused immutable release out of draft before validating its assets", () => {
    const publish = jobBlock("canary-publish");
    const reuseIndex = publish.indexOf(
      'echo "→ Immutable release v${VERSION} already exists; reusing it"',
    );
    const editIndex = publish.indexOf('gh release edit "v${VERSION}"', reuseIndex);
    const validateIndex = publish.indexOf("Validate immutable canary assets are reachable");
    expect(reuseIndex).toBeGreaterThan(-1);
    expect(editIndex).toBeGreaterThan(reuseIndex);
    expect(validateIndex).toBeGreaterThan(editIndex);
    const editStep = publish.slice(editIndex, validateIndex);
    expect(editStep).toContain("--draft=false");
    expect(editStep).toContain("--prerelease");
  });

  it("keeps the rolling canary release as a manifest-only pointer and never deletes it", () => {
    const publish = jobBlock("canary-publish");
    expect(publish).not.toContain("gh release delete canary");
    expect(publish).toContain("gh release upload canary canary-assets/manifest.json --clobber");
    expect(publish).toContain("gh release delete-asset canary");
    expect(publish).toContain('"${asset}" = "manifest.json"');
    expect(publish).toContain("gh release edit canary");
  });

  it("forces the rolling canary pointer out of draft on the manifest flip", () => {
    const publish = jobBlock("canary-publish");
    const editIndex = publish.indexOf("gh release edit canary");
    expect(editIndex).toBeGreaterThan(-1);
    const stepStart = publish.lastIndexOf("\n      - name:", editIndex);
    const stepEnd = publish.indexOf("\n      - name:", editIndex);
    const editStep = publish.slice(stepStart, stepEnd === -1 ? undefined : stepEnd);
    const editCommand = editStep.slice(editStep.indexOf("gh release edit canary"));
    // A draft rolling release 404s releases/download/canary/manifest.json for
    // every installer; the flip must force it public and prerelease.
    expect(editCommand).toContain("--draft=false");
    expect(editCommand).toContain("--prerelease");
    expect(editCommand.indexOf("--draft=false")).toBeLessThan(editCommand.indexOf("--title"));
    expect(editCommand.indexOf("--prerelease")).toBeLessThan(editCommand.indexOf("--title"));
  });

  it("prunes old immutable canary prereleases but keeps the newest five", () => {
    const publish = jobBlock("canary-publish");
    const pruneIndex = publish.indexOf("Prune old immutable canary prereleases");
    expect(pruneIndex).toBeGreaterThan(-1);
    const pruneStep = publish.slice(publish.lastIndexOf("- name:", pruneIndex));
    expect(pruneStep).toContain("continue-on-error: true");
    expect(pruneStep).toContain("gh release list");
    expect(pruneStep).toContain("-canary\\\\.");
    expect(pruneStep).toContain("select(.tagName != $current)");
    expect(pruneStep).toContain(".[5:]");
    expect(pruneStep).toContain('gh release delete "${stale}" --cleanup-tag --yes');
  });
});
