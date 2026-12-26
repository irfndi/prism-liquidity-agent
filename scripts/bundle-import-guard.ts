import fs from "node:fs";
import path from "node:path";
import { builtinModules } from "node:module";

const NODE_BUILTINS = new Set(builtinModules);
const IMPORT_PATTERNS = [
  /^[ \t]*import[ \t]+(?:[^\n;]*?[ \t]+from[ \t]+)?["']([^"']+)["']/gm,
  /^[ \t]*export[ \t]+(?:[^\n;]*?[ \t]+from[ \t]+)["']([^"']+)["']/gm,
  /\bimport[ \t]*\([ \t]*["']([^"']+)["'][ \t]*\)/g,
];

function isAllowedRuntimeSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith(".") ||
    specifier.startsWith("/") ||
    specifier.startsWith("node:") ||
    specifier.startsWith("bun:") ||
    NODE_BUILTINS.has(specifier)
  );
}

/**
 * Release bundles execute without node_modules, so every unrecognized bare
 * import must resolve to another emitted chunk. Returns `file: specifier`
 * entries for bare imports that would crash at runtime in a clean install.
 */
export function unresolvedBundleImports(distRoot: string): string[] {
  const unresolved: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".mjs") && !entry.name.endsWith(".js")) continue;
      const source = fs.readFileSync(full, "utf8");
      for (const pattern of IMPORT_PATTERNS) {
        pattern.lastIndex = 0;
        for (const match of source.matchAll(pattern)) {
          const specifier = match[1];
          if (specifier !== undefined && !isAllowedRuntimeSpecifier(specifier)) {
            unresolved.push(`${path.relative(distRoot, full)}: ${specifier}`);
          }
        }
      }
    }
  };
  walk(distRoot);
  return unresolved;
}

/**
 * Exit the current process when the emitted bundle would crash in a clean
 * install. Shared by scripts/build-bundle.ts (the release/canary tarball step)
 * and scripts/check-bundle-imports.ts (PR CI), so the PR gate and the release
 * step can never drift.
 */
export function assertSelfContainedBundles(distRoot: string): void {
  const unresolved = unresolvedBundleImports(distRoot);
  if (unresolved.length === 0) return;
  console.error("✖ Release bundle contains unresolved bare imports:");
  for (const entry of unresolved.slice(0, 30)) console.error(`  ${path.join(distRoot, entry)}`);
  console.error(
    "Add missing runtime dependencies (including subpath patterns) to `deps.alwaysBundle` in tsdown.config.ts / tsdown.cli.config.ts.",
  );
  process.exit(1);
}
