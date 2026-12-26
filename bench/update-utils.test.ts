import { afterEach, describe, it, expect, vi } from "vitest";
import * as Effect from "effect/Effect";
import {
  fetchGitHubRelease,
  githubReleaseToInfo,
  channelManifestToInfo,
  getPlatformKey,
  isBetaReleaseTag,
} from "../engine/update-utils.js";

describe("update-utils", () => {
  describe("githubReleaseToInfo", () => {
    it("maps GitHub release to ReleaseInfo correctly", () => {
      const release = {
        tag_name: "v1.2.3",
        html_url: "https://github.com/irfndi/prism-liquidity-agent/releases/tag/v1.2.3",
        body: "Release notes",
        published_at: "2024-01-01T00:00:00Z",
        prerelease: false,
        assets: [
          {
            name: "prism-v1.2.3.tar.gz",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz",
          },
          {
            name: "prism-v1.2.3.tar.gz.sha256",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz.sha256",
          },
          {
            name: "prism-v1.2.3.tar.gz.asc",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz.asc",
          },
        ],
      };

      const info = githubReleaseToInfo(release, "stable");
      expect(info.version).toBe("v1.2.3");
      expect(info.channel).toBe("stable");
      expect(info.tarballUrl).toBe("https://example.com/prism-v1.2.3.tar.gz");
      expect(info.sha256Url).toBe("https://example.com/prism-v1.2.3.tar.gz.sha256");
      expect(info.signatureUrl).toBe("https://example.com/prism-v1.2.3.tar.gz.asc");
    });

    it("handles missing assets gracefully", () => {
      const release = {
        tag_name: "v1.0.0",
        html_url: "https://example.com",
        body: "",
        published_at: "2024-01-01T00:00:00Z",
        prerelease: false,
        assets: [],
      };

      const info = githubReleaseToInfo(release, "beta");
      expect(info.tarballUrl).toBe("");
      expect(info.sha256Url).toBe("");
      expect(info.signatureUrl).toBe("");
      expect(info.channel).toBe("beta");
    });

    it("never mistakes a platform bundle for the source tarball", () => {
      const platformKey = getPlatformKey();
      const release = {
        tag_name: "v1.2.3",
        html_url: "https://github.com/irfndi/prism-liquidity-agent/releases/tag/v1.2.3",
        body: "Release notes",
        published_at: "2024-01-01T00:00:00Z",
        prerelease: false,
        assets: [
          // Platform bundles sort BEFORE the source tarball (`-` < `.`) —
          // the finder must not hand one to the source-install path.
          {
            name: `prism-v1.2.3-${platformKey}.tar.gz`,
            browser_download_url: `https://example.com/prism-v1.2.3-${platformKey}.tar.gz`,
          },
          {
            name: `prism-v1.2.3-${platformKey}.tar.gz.sha256`,
            browser_download_url: `https://example.com/prism-v1.2.3-${platformKey}.tar.gz.sha256`,
          },
          {
            name: "prism-v1.2.3.tar.gz",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz",
          },
          {
            name: "prism-v1.2.3.tar.gz.sha256",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz.sha256",
          },
        ],
      };

      const info = githubReleaseToInfo(release, "stable");
      expect(info.tarballUrl).toBe("https://example.com/prism-v1.2.3.tar.gz");
      expect(info.sha256Url).toBe("https://example.com/prism-v1.2.3.tar.gz.sha256");
      expect(info.bundleUrl).toBe(`https://example.com/prism-v1.2.3-${platformKey}.tar.gz`);
    });

    it("pairs the source tarball signature explicitly and derives min CLI version", () => {
      const platformKey = getPlatformKey();
      const release = {
        tag_name: "v0.8.0",
        html_url: "https://github.com/irfndi/prism-liquidity-agent/releases/tag/v0.8.0",
        body: "Release notes",
        published_at: "2024-01-01T00:00:00Z",
        prerelease: false,
        assets: [
          {
            name: `prism-v0.8.0-${platformKey}.tar.gz.asc`,
            browser_download_url: `https://example.com/prism-v0.8.0-${platformKey}.tar.gz.asc`,
          },
          {
            name: "prism-v0.8.0.tar.gz",
            browser_download_url: "https://example.com/prism-v0.8.0.tar.gz",
          },
          {
            name: "prism-v0.8.0.tar.gz.asc",
            browser_download_url: "https://example.com/prism-v0.8.0.tar.gz.asc",
          },
        ],
      };
      const info = githubReleaseToInfo(release, "stable");
      expect(info.signatureUrl).toBe("https://example.com/prism-v0.8.0.tar.gz.asc");
      expect(info.minCliVersion).toBe("0.0.0");
      expect(
        githubReleaseToInfo({ ...release, body: "min-cli-version: 0.6.0" }, "stable").minCliVersion,
      ).toBe("0.6.0");
    });

    it("selects platform-specific bundle asset even when .sha256 appears first", () => {
      const platformKey = getPlatformKey();
      const release = {
        tag_name: "v1.2.3",
        html_url: "https://github.com/irfndi/prism-liquidity-agent/releases/tag/v1.2.3",
        body: "Release notes",
        published_at: "2024-01-01T00:00:00Z",
        prerelease: false,
        assets: [
          {
            name: "prism-v1.2.3.tar.gz",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz",
          },
          {
            name: "prism-v1.2.3.tar.gz.sha256",
            browser_download_url: "https://example.com/prism-v1.2.3.tar.gz.sha256",
          },
          {
            name: `prism-v1.2.3-${platformKey}.tar.gz.sha256`,
            browser_download_url: `https://example.com/prism-v1.2.3-${platformKey}.tar.gz.sha256`,
          },
          {
            name: `prism-v1.2.3-${platformKey}.tar.gz`,
            browser_download_url: `https://example.com/prism-v1.2.3-${platformKey}.tar.gz`,
          },
        ],
      };

      const info = githubReleaseToInfo(release, "stable");
      expect(info.bundleUrl).toBe(`https://example.com/prism-v1.2.3-${platformKey}.tar.gz`);
      expect(info.bundleSha256Url).toBe(
        `https://example.com/prism-v1.2.3-${platformKey}.tar.gz.sha256`,
      );
      expect(info.tarballUrl).toBe("https://example.com/prism-v1.2.3.tar.gz");
      expect(info.sha256Url).toBe("https://example.com/prism-v1.2.3.tar.gz.sha256");
      expect(info.signatureUrl).toBe("");
    });
  });

  describe("channelManifestToInfo", () => {
    it("maps a channel manifest to ReleaseInfo correctly", () => {
      const platformKey = getPlatformKey();
      const manifest = {
        version: "1.2.3",
        channel: "stable" as const,
        tarball_url: "https://r2.example.com/prism-v1.2.3.tar.gz",
        sha256_url: "https://r2.example.com/prism-v1.2.3.tar.gz.sha256",
        signature_url: "https://r2.example.com/prism-v1.2.3.tar.gz.asc",
        published_at: "2024-01-01T00:00:00Z",
        min_cli_version: "1.0.0",
        bundles: {
          [platformKey]: {
            url: "https://r2.example.com/prism-v1.2.3-darwin-arm64.tar.gz",
            sha256_url: "https://r2.example.com/prism-v1.2.3-darwin-arm64.tar.gz.sha256",
          },
        },
      };

      const info = channelManifestToInfo(manifest);
      const bundle = manifest.bundles[platformKey]!;
      expect(info.version).toBe("1.2.3");
      expect(info.channel).toBe("stable");
      expect(info.tarballUrl).toBe("https://r2.example.com/prism-v1.2.3.tar.gz");
      expect(info.sha256Url).toBe("https://r2.example.com/prism-v1.2.3.tar.gz.sha256");
      expect(info.signatureUrl).toBe("https://r2.example.com/prism-v1.2.3.tar.gz.asc");
      expect(info.minCliVersion).toBe("1.0.0");
      expect(info.bundleUrl).toBe(bundle.url);
      expect(info.bundleSha256Url).toBe(bundle.sha256_url);
    });

    it("handles missing optional signature_url", () => {
      const platformKey = getPlatformKey();
      const manifest = {
        version: "1.0.0",
        channel: "dev" as const,
        tarball_url: "https://r2.example.com/prism-v1.0.0.tar.gz",
        sha256_url: "https://r2.example.com/prism-v1.0.0.tar.gz.sha256",
        published_at: "2024-01-01T00:00:00Z",
        min_cli_version: "1.0.0",
        bundles: {
          [platformKey]: {
            url: "https://r2.example.com/prism-v1.0.0-darwin-arm64.tar.gz",
            sha256_url: "https://r2.example.com/prism-v1.0.0-darwin-arm64.tar.gz.sha256",
          },
        },
      };

      const info = channelManifestToInfo(manifest);
      const bundle = manifest.bundles[platformKey]!;
      expect(info.signatureUrl).toBe("");
      expect(info.channel).toBe("dev");
      expect(info.bundleUrl).toBe(bundle.url);
    });

    it("maps a canary manifest commit onto ReleaseInfo.commit", () => {
      const manifest = {
        version: "0.0.32-canary.20260720T000000",
        channel: "canary" as const,
        tarball_url: "https://r2.example.com/prism-canary.tar.gz",
        sha256_url: "https://r2.example.com/prism-canary.tar.gz.sha256",
        published_at: "2026-07-20T00:00:00Z",
        min_cli_version: "1.0.0",
        commit: "abcdef0123456789abcdef0123456789abcdef01",
      };

      const info = channelManifestToInfo(manifest);
      expect(info.channel).toBe("canary");
      expect(info.commit).toBe("abcdef0123456789abcdef0123456789abcdef01");
    });

    it("yields an empty commit when the manifest omits it", () => {
      const manifest = {
        version: "1.0.0",
        channel: "stable" as const,
        tarball_url: "https://r2.example.com/prism-v1.0.0.tar.gz",
        sha256_url: "https://r2.example.com/prism-v1.0.0.tar.gz.sha256",
        published_at: "2024-01-01T00:00:00Z",
        min_cli_version: "1.0.0",
      };

      const info = channelManifestToInfo(manifest);
      expect(info.commit).toBe("");
    });
  });
});

describe("beta channel selection", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("recognizes only -beta tags as beta releases", () => {
    expect(isBetaReleaseTag("v0.8.0-beta.2")).toBe(true);
    expect(isBetaReleaseTag("v0.8.0-beta")).toBe(true);
    expect(isBetaReleaseTag("v0.8.0-dev.1")).toBe(false);
    expect(isBetaReleaseTag("v0.8.0-rc.1")).toBe(false);
    expect(isBetaReleaseTag("v0.8.0")).toBe(false);
  });

  it("excludes dev and rc prereleases from the beta selector", async () => {
    // Every non-stable channel publishes as a GitHub prerelease so
    // `releases/latest` stays stable; the beta selector must still ignore them.
    const releases = [
      {
        tag_name: "v0.8.0-rc.1",
        html_url: "https://example.com/rc",
        body: "",
        published_at: "2026-01-01T00:00:00Z",
        prerelease: true,
        assets: [],
      },
      {
        tag_name: "v0.8.0-dev.1",
        html_url: "https://example.com/dev",
        body: "",
        published_at: "2026-01-01T00:00:00Z",
        prerelease: true,
        assets: [],
      },
      {
        tag_name: "v0.8.0-beta.2",
        html_url: "https://example.com/beta",
        body: "",
        published_at: "2026-01-01T00:00:00Z",
        prerelease: true,
        assets: [],
      },
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify(releases), {
            status: 200,
            headers: { "content-type": "application/json" },
          }),
      ),
    );
    const release = await Effect.runPromise(fetchGitHubRelease("owner/repo", "beta"));
    expect(release?.tag_name).toBe("v0.8.0-beta.2");
  });
});
