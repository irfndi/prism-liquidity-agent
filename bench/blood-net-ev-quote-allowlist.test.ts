import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  evaluateNetEvEntryKernel,
  type NetEvKernelDecision,
} from "../engine/blood-net-ev-kernels.js";
import { evaluateQuoteAllowlistKernel } from "../engine/blood-quote-allowlist-kernels.js";
import {
  BLOOD_KERNEL_SHADOW_FLAG,
  BLOOD_KERNEL_WORKER_FLAG,
  BloodKernelWorker,
  bloodKernelShadowStats,
  resetBloodKernelShadowStats,
} from "../engine/blood-kernels-worker.js";
import { USDC_MINT, SOL_MINT } from "../engine/constants.js";
import { scoreNetEvEntry, type NetEvScorerInput } from "../engine/net-ev-entry.js";
import { evaluateQuoteAllowlist, type QuoteAllowlistInput } from "../engine/quote-allowlist.js";
import type { JsonValue } from "../engine/types.js";

const SHADOW_ENV = {
  ...process.env,
  [BLOOD_KERNEL_WORKER_FLAG]: undefined,
  [BLOOD_KERNEL_SHADOW_FLAG]: "1",
};

const FLAGS_OFF_ENV = {
  ...process.env,
  [BLOOD_KERNEL_WORKER_FLAG]: undefined,
  [BLOOD_KERNEL_SHADOW_FLAG]: undefined,
};

const HYPE_MINT = "meme-mint-hype";

class ScriptedWorker extends BloodKernelWorker {
  constructor(private readonly respond: (family: string, args: JsonValue) => string) {
    super({ binary: null });
  }

  override request(family: string, args: JsonValue): Promise<string> {
    return Promise.resolve(this.respond(family, args));
  }
}

const kernelCasesSchema = z.object({ cases: z.array(z.object({ name: z.string() })) });

/** The row names of a kernel request document (the wrapper always sends a `cases` array). */
function casesOf(args: JsonValue): ReadonlyArray<{ name: string }> {
  return kernelCasesSchema.parse(args).cases;
}

const NET_EV_INPUT: NetEvScorerInput = {
  measuredStableDailyFeesUsd: 5,
  rangeShare: 0.5,
  holdHours: 2,
  priceVolBps: 120,
  binStepBps: 100,
  rangeWidthBins: 40,
  ticketSizeUsd: 100,
  roundTripCostBps: 129,
  minNetUsd: 0,
  minFeeToCostRatio: 1,
};

const QUOTE_INPUT: QuoteAllowlistInput = {
  tokenX: "base-mint-wif",
  tokenY: SOL_MINT,
  tokenXSymbol: "WIF",
  tokenYSymbol: "SOL",
  allowedQuoteMints: undefined,
};

describe("net-ev Blood client", () => {
  it("returns the TypeScript verdict with both flags off and never touches the worker", async () => {
    let calls = 0;
    const worker = new ScriptedWorker(() => {
      calls += 1;
      throw new Error("unexpected dispatch");
    });
    try {
      const decision = await evaluateNetEvEntryKernel(NET_EV_INPUT, {
        env: FLAGS_OFF_ENV,
        worker,
      });
      expect(decision.outcome).toBe(scoreNetEvEntry(NET_EV_INPUT).outcome);
      expect(calls).toBe(0);
    } finally {
      worker.close();
    }
  });

  it("counts a shadow agreement when the kernel answers with the same verdict", async () => {
    resetBloodKernelShadowStats();
    const worker = new ScriptedWorker((family, args) => {
      expect(family).toBe("net-ev");
      return JSON.stringify(
        casesOf(args).map((row) => ({ name: row.name, outcome: 1, net_ev_micro: -1_082_498 })),
      );
    });
    try {
      const decision = await evaluateNetEvEntryKernel(NET_EV_INPUT, {
        env: SHADOW_ENV,
        worker,
      });
      expect(decision.outcome).toBe("reject");
      const stats = bloodKernelShadowStats(SHADOW_ENV);
      expect(stats.calls).toBeGreaterThan(0);
      expect(stats.mismatches).toBe(0);
      expect(stats.families["net-ev"]?.mismatches ?? 0).toBe(0);
    } finally {
      worker.close();
    }
  });

  it("returns the TypeScript verdict and counts a mismatch when the kernel disagrees", async () => {
    resetBloodKernelShadowStats();
    const worker = new ScriptedWorker((_family, args) => {
      return JSON.stringify(
        casesOf(args).map((row) => ({ name: row.name, outcome: 0, net_ev_micro: 0 })),
      );
    });
    try {
      const decision = await evaluateNetEvEntryKernel(NET_EV_INPUT, {
        env: SHADOW_ENV,
        worker,
        warn: () => undefined,
      });
      expect(decision.outcome).toBe("reject");
      expect(bloodKernelShadowStats(SHADOW_ENV).families["net-ev"]?.mismatches).toBe(1);
    } finally {
      worker.close();
    }
  });

  it("falls back to the TypeScript verdict on a worker outage", async () => {
    resetBloodKernelShadowStats();
    const worker = new ScriptedWorker(() => {
      throw new Error("worker down");
    });
    try {
      const decision: NetEvKernelDecision = await evaluateNetEvEntryKernel(NET_EV_INPUT, {
        env: SHADOW_ENV,
        worker,
      });
      expect(decision.outcome).toBe(scoreNetEvEntry(NET_EV_INPUT).outcome);
      expect(bloodKernelShadowStats(SHADOW_ENV).families["net-ev"]?.fallbacks).toBe(1);
    } finally {
      worker.close();
    }
  });
});

describe("quote-allowlist Blood client", () => {
  it("returns the TypeScript verdict with both flags off", async () => {
    const decision = await evaluateQuoteAllowlistKernel(QUOTE_INPUT, { env: FLAGS_OFF_ENV });
    expect(decision.allowed).toBe(evaluateQuoteAllowlist(QUOTE_INPUT).allowed);
    expect(decision.allowed).toBe(true);
  });

  it("keeps the empty-allowlist opt-out and the exotic-quote rejection", async () => {
    const disabled = await evaluateQuoteAllowlistKernel(
      { tokenX: "BASE", tokenY: HYPE_MINT, allowedQuoteMints: new Set<string>() },
      { env: FLAGS_OFF_ENV },
    );
    expect(disabled.allowed).toBe(true);
    const exotic = await evaluateQuoteAllowlistKernel(
      { tokenX: "BASE", tokenY: HYPE_MINT, allowedQuoteMints: new Set([SOL_MINT, USDC_MINT]) },
      { env: FLAGS_OFF_ENV },
    );
    expect(exotic.allowed).toBe(false);
  });

  it("counts a shadow agreement and falls back on a worker outage", async () => {
    resetBloodKernelShadowStats();
    const agreeing = new ScriptedWorker((_family, args) => {
      return JSON.stringify(
        casesOf(args).map((row) => ({ name: row.name, allowed: true, code: 1 })),
      );
    });
    try {
      const decision = await evaluateQuoteAllowlistKernel(QUOTE_INPUT, {
        env: SHADOW_ENV,
        worker: agreeing,
      });
      expect(decision.allowed).toBe(true);
      expect(bloodKernelShadowStats(SHADOW_ENV).families["quote-allowlist"]?.mismatches ?? 0).toBe(
        0,
      );
    } finally {
      agreeing.close();
    }
    const failing = new ScriptedWorker(() => {
      throw new Error("worker down");
    });
    try {
      const decision = await evaluateQuoteAllowlistKernel(QUOTE_INPUT, {
        env: SHADOW_ENV,
        worker: failing,
      });
      expect(decision.allowed).toBe(true);
    } finally {
      failing.close();
    }
  });

  it("agrees with the production gate over the committed fixture table", () => {
    const path = fileURLToPath(
      new URL("../native/blood/fixtures/quote-allowlist-cases.json", import.meta.url),
    );
    const fixtureSchema = z.object({
      cases: z.array(
        z.object({
          token_y: z.string(),
          allowed_quote_mints: z.array(z.string()),
          expected_allowed: z.boolean(),
        }),
      ),
    });
    const doc = fixtureSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    expect(doc.cases.length).toBeGreaterThan(0);
    for (const row of doc.cases) {
      if (row.allowed_quote_mints.length === 0 || row.token_y.trim().length === 0) continue;
      const verdict = evaluateQuoteAllowlist({
        tokenX: "BASE",
        tokenY: row.token_y,
        allowedQuoteMints: new Set(row.allowed_quote_mints),
      });
      expect(verdict.allowed, row.token_y).toBe(row.expected_allowed);
    }
  });
});
