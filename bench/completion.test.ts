import { describe, it, expect } from "vitest";
import { Command } from "commander";
import { completeCandidates, completionScript } from "../cli/completion.js";

function fixtureTree(): Command {
  const root = new Command("prism");
  const status = new Command("status").option("-j, --json").option("-m, --message");
  const wallet = new Command("wallet");
  wallet.addCommand(new Command("generate"));
  wallet.addCommand(new Command("show").option("--json"));
  root.addCommand(status);
  root.addCommand(wallet);
  root.addCommand(new Command("upgrade-shim").alias("upgrade"));
  return root;
}

describe("completeCandidates", () => {
  it("lists top-level commands and aliases for an empty partial", () => {
    const candidates = completeCandidates(fixtureTree(), [""]);
    expect(candidates).toContain("status");
    expect(candidates).toContain("wallet");
    expect(candidates).toContain("upgrade");
    expect(candidates).toContain("--help");
  });

  it("filters by partial prefix", () => {
    expect(completeCandidates(fixtureTree(), ["st"])).toEqual(["status"]);
  });

  it("descends into subcommands and offers their flags", () => {
    const candidates = completeCandidates(fixtureTree(), ["wallet", "show", "--j"]);
    expect(candidates).toEqual(["--json"]);
    const subs = completeCandidates(fixtureTree(), ["wallet", ""]);
    expect(subs).toContain("generate");
    expect(subs).toContain("show");
  });

  it("skips flag words while walking", () => {
    const candidates = completeCandidates(fixtureTree(), ["status", "--json", ""]);
    expect(candidates).toContain("--message");
  });
});

describe("completionScript", () => {
  it("prints a shim per shell and rejects unknown shells", () => {
    expect(completionScript("bash")).toContain("complete -F _prism prism");
    expect(completionScript("zsh")).toContain("compdef _prism prism");
    expect(completionScript("fish")).toContain("complete -c prism");
    expect(() => completionScript("powershell")).toThrow("Unsupported shell");
  });
});
