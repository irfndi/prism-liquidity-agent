import fs from "fs";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { BlacklistService, type BlacklistApi } from "./services.js";
import { BlacklistError } from "./errors.js";
import defaultDeployerBlacklist from "./data/deployer-blacklist.json" with { type: "json" };
import defaultTokenBlacklist from "./data/token-blacklist.json" with { type: "json" };
import type { JsonValue } from "./services.js";
import { createLogger } from "./logger.js";
const log = createLogger("blacklist-service");

function isJsonArray(value: JsonValue): value is ReadonlyArray<JsonValue> {
  return Array.isArray(value);
}

function isJsonString(value: JsonValue): value is string {
  return Object.prototype.toString.call(value) === "[object String]";
}

function parseBlacklistEntries(value: JsonValue): Set<string> | null {
  if (!isJsonArray(value)) return null;
  const entries: string[] = [];
  for (const item of value) {
    if (!isJsonString(item)) return null;
    entries.push(item);
  }
  return new Set(entries);
}

function blacklistFileSignature(path: string): string | null {
  try {
    const stat = fs.statSync(path);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch (err) {
    if (err instanceof Error && "code" in err && err.code === "ENOENT") return "missing";
    log.error(`Failed to inspect blacklist from ${path}: ${String(err)}`);
    return null;
  }
}

type BlacklistReadResult =
  | { readonly kind: "loaded"; readonly values: Set<string> }
  | { readonly kind: "read-error" }
  | { readonly kind: "parse-error" };

function readBlacklistSet(path: string): BlacklistReadResult {
  let raw: string;
  try {
    raw = fs.readFileSync(path, "utf-8");
  } catch (err) {
    log.error(`Failed to load blacklist from ${path}: ${String(err)}`);
    return { kind: "read-error" };
  }
  try {
    // SAFETY: JSON.parse returns only JSON primitives, arrays, and objects.
    const parsed = JSON.parse(raw) as JsonValue;
    const entries = parseBlacklistEntries(parsed);
    if (entries === null) throw new Error("expected a JSON array of strings");
    return { kind: "loaded", values: entries };
  } catch (err) {
    log.error(`Failed to load blacklist from ${path}: ${String(err)}`);
    return { kind: "parse-error" };
  }
}

function createBlacklistSet(path: string, defaultSet: ReadonlyArray<string>): () => Set<string> {
  let values = new Set(defaultSet);
  let loadedSignature: string | null = null;

  function refresh(): void {
    const signature = blacklistFileSignature(path);
    if (signature === null || signature === loadedSignature) return;
    if (signature === "missing") {
      values = new Set(defaultSet);
      loadedSignature = signature;
      return;
    }
    const loaded = readBlacklistSet(path);
    if (loaded.kind === "loaded") {
      values = loaded.values;
      loadedSignature = signature;
      return;
    }
    if (loaded.kind === "parse-error") {
      // Malformed replacement: retain the last valid set and record the
      // signature so we do not re-read/log it on every lookup.
      loadedSignature = signature;
      return;
    }
    // Transient read error: leave loadedSignature unchanged so the next
    // lookup retries once the file becomes readable again.
  }

  refresh();
  return () => {
    refresh();
    return values;
  };
}

export const BlacklistLive = (opts: {
  deployerBlacklistPath: string;
  tokenBlacklistPath: string;
}) =>
  Layer.succeed(
    BlacklistService,
    BlacklistService.of(
      ((): BlacklistApi => {
        const deployerSet = createBlacklistSet(
          opts.deployerBlacklistPath,
          defaultDeployerBlacklist,
        );
        const tokenSet = createBlacklistSet(opts.tokenBlacklistPath, defaultTokenBlacklist);

        function isDeployerBlacklisted(deployer: string): boolean {
          return deployerSet().has(deployer);
        }

        function isTokenBlacklisted(mint: string): boolean {
          return tokenSet().has(mint);
        }

        return {
          isDeployerBlacklisted,
          isTokenBlacklisted,
          checkPool(poolAddress, tokenXMint, tokenYMint, tokenXDeployer, tokenYDeployer) {
            return Effect.gen(function* () {
              const tokens = tokenSet();
              const deployers = deployerSet();
              if (tokens.has(tokenXMint)) {
                return yield* Effect.fail(
                  new BlacklistError({
                    message: `Token X ${tokenXMint} is blacklisted`,
                    poolAddress,
                  }),
                );
              }
              if (tokens.has(tokenYMint)) {
                return yield* Effect.fail(
                  new BlacklistError({
                    message: `Token Y ${tokenYMint} is blacklisted`,
                    poolAddress,
                  }),
                );
              }
              if (tokenXDeployer && deployers.has(tokenXDeployer)) {
                return yield* Effect.fail(
                  new BlacklistError({
                    message: `Token X deployer ${tokenXDeployer} is blacklisted`,
                    poolAddress,
                  }),
                );
              }
              if (tokenYDeployer && deployers.has(tokenYDeployer)) {
                return yield* Effect.fail(
                  new BlacklistError({
                    message: `Token Y deployer ${tokenYDeployer} is blacklisted`,
                    poolAddress,
                  }),
                );
              }
              return;
            });
          },
        };
      })(),
    ),
  );
