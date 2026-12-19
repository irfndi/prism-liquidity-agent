# Versioning and releases (Changesets)

Prism versions with [Changesets](https://changesets.dev): feature PRs carry a
small markdown file describing the release-note impact, and a bot-opened
Version Packages PR turns those files into a `package.json` bump plus a
generated `CHANGELOG.md` entry. GitHub Releases remain the only distribution
path, and the tag-triggered release workflow
(`.github/workflows/release.yml`) remains the only publisher.

## What is and is not automated

Automated:

- Deciding the next version from the changesets merged to `main` (highest
  bump wins) and opening/updating the Version Packages PR.
- Writing the generated `CHANGELOG.md` entry and deleting the consumed
  changeset files.
- The PR gate described below.

Deliberately manual — nothing in this repository does these:

- Creating or pushing a release tag. A human tags `vX.Y.Z` after merging the
  Version Packages PR; that tag is what triggers the release workflow.
- Publishing to npm. There is no publish step anywhere: `package.json` is
  `"private": true` (npm refuses to publish it), the version workflow sets
  no publish script on the Changesets action and explicitly disables its
  GitHub-release and git-tag creation, and no npm credential is configured.
- Creating the GitHub Release (the release workflow does it from the tag,
  with generated notes) and deploying anything.
- The rolling canary prerelease: CI still derives its version by bumping the
  patch component of whatever `package.json` says on `main`, unchanged.

## Adding a changeset to a PR

Run `bun run changeset` and answer the prompts, or hand-write a file under
`.changeset/` with this shape:

```md
---
"prism-liquidity-agent": minor
---

feat(venues): one-paragraph summary of what shipped and why it matters.
```

The body becomes one changelog bullet (a leading summary line may carry
indented sub-bullets). Write changesets for changes that ship in a bundle:
new or changed behavior, new opt-in lanes/flags/commands, operator-visible
config changes, and shipped fixes with operational impact.

### Bump policy in 0.x

| Bump    | Use for                                                                 |
| ------- | --------------------------------------------------------------------- |
| patch   | Fixes and changes with no new capability (0.6.1 → 0.6.2).             |
| minor   | New backwards-compatible capability: lanes, flags, commands, profiles (0.6.1 → 0.7.0). |
| major   | Reserved for a deliberate 1.0 graduation. Do not use it for ordinary breaking changes while pre-1.0: ship those as minor with an explicit `BREAKING:` bullet in the changeset body. |

Several changesets merge into one release; the highest bump wins and the
changelog groups entries under Minor/Major/Patch Changes accordingly.

### When no changeset is needed

The gate in `scripts/check-changeset.ts` (workflow
`.github/workflows/changeset-gate.yml`) fails a PR only when shipped paths
change without a changeset. It passes automatically for:

- Version PRs (branch `changeset-release/*` or the exact title
  `Version Packages`) and manual release PRs (head branch `release/*`).
- Bot-authored PRs (Dependabot and similar — dependency bumps carry no
  release note by design).
- PRs labelled `skip-changeset` (labels must exist in the repository;
  create it in the GitHub UI if missing).
- PRs whose every changed file is documentation or tooling:
  `docs/`, `.github/`, `.changeset/`, `bench/` (tests only), any `.md`
  file, `LICENSE`, `.gitignore`, and the gate script with its test.

Everything else needs a changeset file, a `skip-changeset` label with a
reviewer-visible reason, or both.

## Release procedure

1. Feature PRs merge to `main` carrying their changesets.
2. A push to `main` runs `.github/workflows/version.yml`, which opens or
   updates the Version Packages PR (branch `changeset-release/main`):
   `package.json` version bumped, generated changelog entry written,
   consumed changeset files deleted. The same `changeset:version` script
   then runs `scripts/sync-skill-version.ts`, which copies the bumped
   version into the `skills/prism/SKILL.md` frontmatter so the skill the
   harnesses pin never advertises a stale release.
3. Review the Version Packages PR. PRs created by the default automation
   token do not trigger workflows automatically, so run CI on it
   explicitly before merging:

   ```bash
   gh workflow run ci.yml --ref changeset-release/main
   ```

4. Merge the Version Packages PR. Confirm `package.json` now carries the
   intended version.
5. A human creates and pushes the tag `vX.Y.Z` (this step is the release
   approval). Nothing automated creates release tags; the
   `privatePackages.tag` setting in `.changeset/config.json` is `false`.
6. The tag triggers `.github/workflows/release.yml`: its version guard
   re-checks tag == `package.json` version, then the full Lean/TLA+/test
   gates run before bundles are built, signed (when a key is configured),
   and published as a GitHub Release. Prerelease tags such as
   `vX.Y.Z-beta.N` follow the existing channel logic there.

One-time repository setting: Actions must be allowed to create pull
requests (Settings → Actions → General → "Allow GitHub Actions to create
and approve pull requests"), otherwise step 2 cannot open the PR.

## Changelog ownership rules

- Generated headings look like `## 0.7.0` (no brackets, no date). They are
  owned by the generator: never hand-add a heading for an unreleased
  version. The generator inserts its own heading for the new version and a
  hand-added one is left behind as a duplicate (verified against
  `@changesets/cli` 3.2.0). Fix wording in the changeset file before
  versioning, not in generated entries afterwards.
- Bracketed headings (`## [0.6.1] — 2026-12-15`) are the pre-Changesets
  history and are never rewritten by the generator.
- `.changeset/config.json` sets `privatePackages.version` to `true` so the
  private application package is versioned, and `privatePackages.tag` to
  `false` so Changesets can never create tags. The `access` setting is the
  npm-publishing default and is inert while the package stays private and
  no publish step exists.

## Local commands

```bash
bun run changeset          # interactive: write a changeset file
bun run changeset:status   # pending changesets vs the base branch
bun run changeset:version  # apply pending changesets (bump + changelog)
bun run check:changeset    # run the PR gate logic against this branch
```

`bun run changeset:version` is the exact command the version workflow
runs; try it on a scratch branch to preview a release's changelog entry.
