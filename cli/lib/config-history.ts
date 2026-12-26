/** `prism config history` and CLI-side config-history recording helpers. */
import { Command } from "commander";
import * as Effect from "effect/Effect";
import {
  readConfigHistory,
  recordConfigHistory,
  type ConfigHistoryEvent,
  type ConfigHistorySource,
} from "../../engine/config-history.js";
import { DbLive } from "../../engine/db-service.js";
import { getPrismConfigDir } from "../../engine/paths.js";
import { DbService } from "../../engine/services.js";
import { resolveCliDbPath } from "../runtime.js";

export async function recordConfigHistoryViaCli(input: {
  readonly source: ConfigHistorySource;
  readonly label?: string | null | undefined;
  readonly configDir?: string | undefined;
}): Promise<void> {
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        const historyInput =
          input.configDir !== undefined
            ? {
                db,
                source: input.source,
                label: input.label ?? null,
                configDir: input.configDir,
              }
            : { db, source: input.source, label: input.label ?? null };
        yield* recordConfigHistory(historyInput);
      }).pipe(
        Effect.provide(DbLive(resolveCliDbPath())),
        Effect.catch(() => Effect.void),
      ),
    );
  } catch {
    // History is advisory; a DB failure never fails the config mutation.
  }
}

export async function readConfigHistoryViaCli(
  limit = 50,
): Promise<ReadonlyArray<ConfigHistoryEvent>> {
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const db = yield* DbService;
        return yield* readConfigHistory(db, { limit });
      }).pipe(
        Effect.provide(DbLive(resolveCliDbPath())),
        Effect.catch(() => Effect.succeed<ReadonlyArray<ConfigHistoryEvent>>([])),
      ),
    );
  } catch {
    return [];
  }
}

function formatChangeLine(change: ConfigHistoryEvent["changes"][number]): string {
  if (change.from === null) return `  + ${change.key} = ${change.to ?? ""}`;
  if (change.to === null) return `  - ${change.key} (was ${change.from})`;
  return `  ~ ${change.key}: ${change.from} -> ${change.to}`;
}

export function formatConfigHistory(events: ReadonlyArray<ConfigHistoryEvent>): string {
  if (events.length === 0) {
    return "No config history recorded yet (history is captured on engine startup and prism config/profile changes).";
  }
  const lines: string[] = [];
  for (const event of events) {
    const at = new Date(event.timestamp).toISOString();
    const applied =
      event.appliedAt === null
        ? "pending restart"
        : `applied ${new Date(event.appliedAt).toISOString()}`;
    const label = event.label !== null ? ` · ${event.label}` : "";
    lines.push(
      `${at} [${event.source}] prism ${event.prismVersion} · config v${event.configVersion} · ${applied}${label}`,
    );
    if (event.changes.length === 0) {
      lines.push("  (no strategy key changes)");
    } else {
      for (const change of event.changes) lines.push(formatChangeLine(change));
    }
  }
  return lines.join("\n");
}

export const configHistoryCommand = new Command("history")
  .description(
    "Show the strategy/config change timeline (when/what changed, Prism + config version, pending restart)",
  )
  .option("--limit <n>", "maximum events to show (oldest first window)", "50")
  .option("--json", "Machine-readable event list")
  .action(async (opts: { limit?: string; json?: boolean }) => {
    const parsed = Number(opts.limit ?? 50);
    const limit = Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 50;
    const events = await readConfigHistoryViaCli(limit);
    if (opts.json === true) {
      console.log(
        JSON.stringify(
          {
            _meta: { configDir: getPrismConfigDir(), count: events.length },
            events,
          },
          null,
          2,
        ),
      );
      return;
    }
    console.log(formatConfigHistory(events));
  });
