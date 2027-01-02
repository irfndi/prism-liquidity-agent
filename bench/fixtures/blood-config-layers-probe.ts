#!/usr/bin/env bun
/**
 * Test-only `config-layers` probe: records the exact JSON payload the kernel
 * client wrote (so a test can assert no secret crossed the boundary) and then
 * answers with the TypeScript oracle document, exactly like the shared shim.
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import {
  normalizeConfigLayersDocumentTs,
  type ConfigLayersCaseInput,
} from "../../engine/config-document.js";

const inputPath = process.argv[3];
const outputPath = process.argv[4];
if (inputPath === undefined || outputPath === undefined) process.exit(1);

const raw = readFileSync(inputPath, "utf8");
const logPath = process.env.PRISM_BLOOD_SHIM_REQUEST_LOG;
if (logPath !== undefined && logPath.length > 0) {
  appendFileSync(logPath, `${raw}\n`);
}

// SAFETY: the kernel client writes the config-layers case file shape.
const parsed = JSON.parse(raw) as { cases: ConfigLayersCaseInput[] };
const docs = parsed.cases.map((c) => normalizeConfigLayersDocumentTs(c));
writeFileSync(outputPath, JSON.stringify({ cases: docs }));
