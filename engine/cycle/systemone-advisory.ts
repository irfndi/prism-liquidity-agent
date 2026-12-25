/**
 * SystemOne advisory adapter for the narrow `AdvisoryPlugin` seam (#889
 * Slice 1). Default-off: paper-only + explicit halve flag + usable judgments,
 * otherwise it returns null and leaves sizing untouched.
 */
import type { SystemOneJudgments } from "../systemone-contract.js";
import { resolveSystemOneStressHalve } from "./systemone-runtime.js";
import { microUsdToUsd } from "../fixed-usd.js";
import { quantizeMicroUsd } from "./quantized-pool-context.js";
import type { AdvisoryInput, AdvisoryPlugin, AdvisoryVerdict } from "./advisory-plugin.js";

const SYSTEMONE_ADVISORY_ID = "systemone-stress-halve";

export interface SystemOneStressAdvisoryInput {
  readonly paperTrading: boolean | undefined;
  readonly halveEnabled: boolean | undefined;
  readonly threshold: number;
  readonly minSizeUsd?: number | undefined;
  readonly judgments: Pick<SystemOneJudgments, "ok" | "regimeStressNoul"> | null;
}

/** Pure systemone stress-halve advisory as an optional `AdvisoryPlugin`. */
export function systemOneStressAdvisoryPlugin(input: SystemOneStressAdvisoryInput): AdvisoryPlugin {
  return {
    id: SYSTEMONE_ADVISORY_ID,
    evaluate(advisory: AdvisoryInput): AdvisoryVerdict | null {
      if (advisory.sizeMicro === null) return null;
      const halve = resolveSystemOneStressHalve({
        paperTrading: input.paperTrading,
        halveEnabled: input.halveEnabled,
        threshold: input.threshold,
        judgments: input.judgments,
        fullSizeUsd: microUsdToUsd(advisory.sizeMicro),
        minSizeUsd: input.minSizeUsd,
      });
      if (!halve.halved) return null;
      const sizeMicro = quantizeMicroUsd(halve.positionSizeUsd);
      if (sizeMicro === null) return null;
      return {
        pluginId: SYSTEMONE_ADVISORY_ID,
        sizeMicro,
        note: `systemone-stress-halve stress=${(input.judgments?.regimeStressNoul ?? 0).toFixed(2)}`,
      };
    },
  };
}
