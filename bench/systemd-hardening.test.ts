import { describe, it, expect } from "vitest";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

function readUnit(name: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, "systemd", name), "utf-8");
}

function section(unit: string, name: string): string {
  const lines = unit.split("\n");
  const start = lines.indexOf(`[${name}]`);
  if (start < 0) throw new Error(`missing [${name}] section`);
  const nextSection = lines.findIndex((line, index) => index > start && line.startsWith("["));
  return lines.slice(start + 1, nextSection < 0 ? undefined : nextSection).join("\n");
}

function hasLine(body: string, line: string): boolean {
  return body.split("\n").some((entry) => entry.trim() === line);
}

function activeDirectives(unit: string): string {
  return unit
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
}

describe("systemd unit hardening (#551)", () => {
  it("prism-profile@.service runs as unprivileged prism with strict hardening", () => {
    const unit = readUnit("prism-profile@.service");
    const service = section(unit, "Service");
    for (const directive of [
      "User=prism",
      "Group=prism",
      "UMask=0077",
      "NoNewPrivileges=true",
      "ProtectSystem=strict",
      "PrivateTmp=true",
      "EnvironmentFile=/home/prism/.config/%i/.env",
      "Environment=PRISM_CONFIG_DIR=/home/prism/.config/%i",
      "Environment=PRISM_DATA_DIR=/home/prism/.local/share/%i",
    ]) {
      expect(hasLine(service, directive), directive).toBe(true);
    }
    const readWritePaths = service.split("\n").find((line) => line.startsWith("ReadWritePaths="));
    expect(readWritePaths).toContain("/home/prism/.local/share/%i");
    expect(readWritePaths).toContain("/home/prism/.config/%i");
    expect(activeDirectives(unit)).not.toContain("/root/");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit).toContain("/etc/systemd/system/");
  });

  it("prismd-shadow.service runs as unprivileged prism with strict hardening", () => {
    const unit = readUnit("prismd-shadow.service");
    const service = section(unit, "Service");
    for (const directive of [
      "User=prism",
      "Group=prism",
      "UMask=0077",
      "NoNewPrivileges=true",
      "ProtectSystem=strict",
      "PrivateTmp=true",
      "ExecStart=/home/prism/.prismd/bin/prismd /home/prism/.prismd/shadow.env",
      "WorkingDirectory=/home/prism/.prismd",
      "ReadOnlyPaths=/home/prism/.local/share/prism",
      "ReadWritePaths=/home/prism/.prismd",
    ]) {
      expect(hasLine(service, directive), directive).toBe(true);
    }
    expect(activeDirectives(unit)).not.toContain("/root/");
    expect(unit).toContain("WantedBy=multi-user.target");
    expect(unit).toContain("/etc/systemd/system/");
  });
});
