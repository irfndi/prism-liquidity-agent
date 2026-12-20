import { Command } from "commander";
import * as p from "@clack/prompts";
import { prismApiPost, writeCredentials, readCredentials } from "./api.js";

interface LoginResult {
  id: string;
  tier: string;
  telegram_id: string | null;
}

async function readLoginApiKey(): Promise<string> {
  const fromEnv = (process.env.PRISM_API_KEY ?? "").trim();
  if (fromEnv !== "") return fromEnv;
  if (!process.stdin.isTTY) {
    const piped = (await Bun.stdin.text()).trim();
    if (piped !== "") return piped;
    throw new Error("No API key provided. Set PRISM_API_KEY or pipe the key on stdin.");
  }
  const entered = await p.password({ message: "Prism API key" });
  if (p.isCancel(entered)) throw new Error("Login cancelled");
  const key = String(entered).trim();
  if (key === "") throw new Error("API key cannot be empty");
  return key;
}

export const loginCommand = new Command("login")
  .description("Validate an existing API key and store it locally")
  .action(async () => {
    let key: string;
    try {
      key = await readLoginApiKey();
    } catch (err) {
      console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
    const result = await prismApiPost<LoginResult>("/v1/login", {}, { apiKey: key });

    if (!result.ok || !result.data) {
      console.error("Error: Invalid API key");
      if (result.error) console.error(`  ${result.error}`);
      process.exit(1);
    }

    const { id: userId } = result.data;
    const existing = readCredentials();
    writeCredentials({
      apiKey: key,
      userId,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    });

    console.log("✓ Login successful");
    console.log(`  User ID: ${userId}`);
    console.log("  API key: saved");
  });
