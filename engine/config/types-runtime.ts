/** Integration, venue, token-risk, and System One configuration fields. */
export interface AppConfigRuntime {
  // ─── Orca paper-only Whirlpool lane (simulation; NO live execution) ──────
  // Opt-in prototype. Runs ONLY when PAPER_TRADING=true and
  // ORCA_PAPER_ENABLED=true; positions live in the isolated
  // `orca_paper_positions` table. Never touches wallet, live execution,
  // Meteora positions, or Meteora paper cash.
  readonly orcaPaperEnabled?: boolean;
  readonly orcaPaperPortfolioUsd?: number;
  readonly orcaPaperEntrySizeUsd?: number;
  readonly orcaPaperMaxOpenPositions?: number;
  readonly orcaPaperTopK?: number;
  readonly orcaPaperRefreshIntervalMs?: number;
  readonly orcaPaperMinTvlUsd?: number;
  readonly orcaPaperMinFeeAprPct?: number;
  readonly orcaPaperMinPoolAgeHours?: number;
  readonly orcaPaperRangeHalfWidthPct?: number;
  readonly orcaPaperTakeProfitPct?: number;
  readonly orcaPaperStopLossPct?: number;
  readonly orcaPaperMaxHoldHours?: number;
  /** Explicit Orca pools to observe (comma-separated pubkeys). Empty = top-pools list. */
  readonly orcaPaperPools?: ReadonlyArray<string>;
  readonly orcaApiUrl?: string;
  // ─── Raydium CLMM live execution (DEFAULT OFF; adapter not wired) ────────
  // Explicit operator opt-in for the Raydium CLMM live adapter seam
  // (engine/raydium-clmm-live.ts). Default false; even when true, live
  // actions additionally require PAPER_TRADING=false, a wallet key, and
  // an injected SDK execution port (engine/venue-execution.ts gate).
  // Nothing flips live by this flag alone — see docs/raydium-live-clmm.md.
  readonly raydiumLiveEnabled?: boolean;

  // ─── Launch Mode v2: execution lane ──────────────────────────────────────
  // Launch-gated pools flow through a separate time-boxed lane with
  // launch-specific exits. OFF by default — only effective when
  // launchScanEnabled is also on.
  /** Master switch for launch EXECUTION (radar-only v1 stays OFF here).
   *  Default false; only effective when launchScanEnabled is true. */
  readonly launchExecutionEnabled?: boolean;
  /** Max simultaneous launch positions portfolio-wide (separate counter
   *  from MAX_OPEN_POSITIONS). Default 3 (1..30). */
  readonly launchMaxOpenPositions?: number;
  /** Hard USD cap per launch entry (the sizing formula's cap term).
   *  Default $100 (min 10). */
  readonly launchPositionMaxSizeUsd?: number;
  /** Fraction of equity the launch lane may commit per position; 0 = off. */
  readonly launchPositionMaxSizePct?: number;
  /** Launch position time-box: exit when held this many hours regardless of
   *  P&L. Default 6 (1..72). */
  readonly launchTimeboxHours?: number;
  // ── Hot-window capture lane ────────────────────────────────────────────────
  /** Master switch for the high-frequency hot-window capture lane. OFF by
   *  default; opt-in and fully reversible. Enters only pools currently
   *  printing fees (measured 1h Data-API fee ratio) within a depth band so a
   *  tiny entry captures a meaningful share, holds at most a short timebox,
   *  and exits — bounded by a daily trip budget and a daily loss halt. */
  readonly hotWindowEnabled?: boolean;
  /** USD entry per hot hold. Default $30 (5..500). */
  readonly hotWindowEntrySizeUsd?: number;
  /** Max pool TVL for a hot entry — beyond this depth an entry's share is too
   *  thin for a short hold to pay for its round-trip churn. Default $25k. */
  readonly hotWindowMaxPoolTvlUsd?: number;
  /** Min pool TVL for a hot entry — below this is dust/rug zone. Default $500. */
  readonly hotWindowMinPoolTvlUsd?: number;
  /** Data-API `fee_tvl_ratio` 1h floor (%/h) that counts as "printing now".
   *  Default 1.0. Measured fees only. */
  readonly hotWindowPrintingRatio1h?: number;
  /** Minimum measured per-pool base fee percent (Data API `base_fee_pct`) for
   *  a hot entry (0 = off; bounded 0..20). Empirical PMetaTrader study: 1%
   *  base-fee pools were break-even, >=2% cleared, 5% returned ~27x more.
   *  Fails closed on an unmeasured base fee when armed. */
  readonly hotWindowMinBaseFeePct?: number;
  /** Min share (entry / pool tvl) for an economic hold. Default 0.005 (0.5%). */
  readonly hotWindowMinSharePct?: number;
  /** Max share — never whale a small pool. Default 0.05 (5%). */
  readonly hotWindowMaxSharePct?: number;
  /** Max in-range hold before a timed EXIT. Default 30 min. */
  readonly hotWindowHoldMaxMs?: number;
  /** Max hot ENTERs per day (trip budget). Default 30. */
  readonly hotWindowMaxTripsPerDay?: number;
  /** Halt the lane when today's realized hot PnL falls below this. Default $3. */
  readonly hotWindowDailyLossHaltUsd?: number;
  /** Concurrent hot positions cap. Default 2. */
  readonly hotWindowMaxOpen?: number;
  /** Hot re-entry block after a losing hot close on the same pool (ms).
   *  Default 1h; 0 disables. Evaluated at ENTER from the closed row, so
   *  settlement-actualized losses count. */
  readonly hotWindowReentryBlockMs?: number;
  /** Deposit shape for hot-window entries (spot | curve | bidask). Default spot. */
  readonly hotWindowEntryStrategyType?: "spot" | "curve" | "bidask";
  /** Absolute 1m traded-volume floor for the short-window hot trigger (USD;
   *  0 disables). Used with HOT_WINDOW_MIN_VOLUME_5M_USD. */
  readonly hotWindowMinVolume1mUsd?: number;
  /** Absolute 5m traded-volume floor for the short-window hot trigger (USD;
   *  0 disables). */
  readonly hotWindowMinVolume5mUsd?: number;
  /** Opt-in single-sided SOL below-market bid for hot-window entries. OFF by
   *  default keeps the lane's symmetric two-sided 50/50 entry. ON places a
   *  flat SOL (quote Y) ladder wholly below the active bin, so the deposit is
   *  100% SOL and the volatile token is only acquired when price falls into
   *  the bid. Requires the pool's quote leg to be SOL; the bid band's upper
   *  edge keeps one empty bin below the active bin and the depth must fit one
   *  Meteora position (70 bins) or the ENTER is skipped. */
  readonly hotWindowSingleSidedSolEnabled?: boolean;
  /** Lower-edge price drop from the active bin for the hot-window SOL bid,
   *  as a FRACTION of the active-bin price (0.49 == -49%; bounded 0.05-0.80;
   *  default 0.35). Deeper bids need more bins: at binStep 100 a -49% bid
   *  needs 68 bin offsets (fits the 70-bin cap), at binStep 50 it needs 135
   *  and the ENTER is refused. */
  readonly hotWindowSolBidDepthPct?: number;
  /** Requested top-edge drop from the active bin for the SOL bid, as a
   *  FRACTION (0.08 == the band's upper edge >= -8% below spot; bounded
   *  0..0.75; default 0 = the original activeBinId-2 edge). Must stay below
   *  `hotWindowSolBidDepthPct`; a wider request skips the ENTER with a
   *  `[hot-window-sol-bid]` reason (never silently clamped). */
  readonly hotWindowSolBidTopOffsetPct?: number;
  /** Unfilled upside runaway reset for the SOL bid, as a PRICE fraction
   *  (0.22 == close and re-center an UNFILLED bid once price rallies +22%
   *  above the entry anchor; bounded 0..5; default 0 = disabled). Uses the
   *  entry/re-anchor valuation bin, never the per-cycle active bin. */
  readonly hotWindowSolBidRunawayPct?: number;
  /** Default true: a SOL bid blown through its lower edge stops immediately.
   *  false holds a below-range dip through the timebox/daily halt/loss cap
   *  (the empirical LAMPORT recovery case). */
  readonly hotWindowSolBidExitOnBelowRange?: boolean;
  /** Bid-ask flip-up lane: on an OOR-below bid-ask position, withdraw the token
   *  bag and re-list bid-ask asks above market. Default false. */
  readonly bidaskFlipEnabled?: boolean;
  /** Override half-width (bins) for the flip range; 0 = resolved range half-width. */
  readonly bidaskFlipHalfWidthBins?: number;
  /** Bins cleared above the active bin for the flip ask ladder. Default 1. */
  readonly bidaskFlipGapBins?: number;
  /** Minimum measured fee density per day (fees24h/tvl) required to flip; 0 = off. */
  readonly bidaskFlipMinFeeDensity?: number;
  /** Block flips when known ~24h price change is at/below −this fraction; 0 = off. */
  readonly bidaskFlipMaxDrawdown24hPct?: number;
  /** Minimum time between flips on a position (ms). Default 30 min. */
  readonly bidaskFlipCooldownMs?: number;
  /** Bonus-stage lane: hold the token side on an OOR-below bid-ask position
   *  touching supertrend/support, with a time-box + invalidation stop. */
  readonly bonusStageEnabled?: boolean;
  /** Maximum bonus-stage hold from first trigger (ms). Default 4h. */
  readonly bonusStageMaxHoldMs?: number;
  /** Invalidate bonus stage when price falls this fraction below support. */
  readonly bonusStageInvalidationStopPct?: number;
  /** Relative tolerance around supertrend/support considered "touching". */
  readonly bonusStageSupportTolerancePct?: number;
  /** TP re-arm: after a take-profit EXIT, skip the pool cooldown and re-arm a
   *  below-market single-sided quote bid ladder on the next ENTER. */
  readonly tpRearmEnabled?: boolean;
  /** How long a TP re-arm stamp stays valid (ms). Default 1h. */
  readonly tpRearmWindowMs?: number;
  /** Below-market dip fraction for the re-arm range. Default 0.03. */
  readonly tpRearmDipPct?: number;
  /** Volume-decay exit: exit when current 1h fees fall below this fraction
   *  of the position's observed peak. Default 0.1 (10%). */
  readonly launchVolumeDecayExitPct?: number;
  /** Hard drawdown stop from the position's peak value. Default 0.25. */
  readonly launchExitDrawdownPct?: number;
  /** Stale out-of-range no-fee launch exit: minimum continuous OOR minutes
   *  with fresh datapi-measured 1h fees <= $0.01 dust floor. 0 disables;
   *  default 20 (0..240). */
  readonly launchStaleExitMinutes?: number;
  /** Launch equity take-profit fraction (0 = off, default): EXIT a launch
   *  position when mark + banked fees/rewards reach this fraction above the
   *  deposited basis. */
  readonly launchTakeProfitPct?: number;
  /** Denomination for the launch equity take-profit: "usd" (default) or
   *  "sol" (SOL-beta stripped; unknown SOL prices disable the trigger). */
  readonly launchTakeProfitDenomination?: "usd" | "sol";
  /** Toxic-gap shadow signal (HawkFi MEV-Boost toxic-bin kernel): when the
   *  pool price deviates from the Jupiter reference beyond the fee band,
   *  flow is likely informed. Shadow-only (log + audit detail) until
   *  calibration proves lift — never gates execution. Default OFF. */
  readonly toxicGapEnabled?: boolean;
  readonly toxicGapMaxReferenceAgeMs?: number;
  readonly toxicGapExcessThresholdBps?: number;
  /**
   * Paper-only SOL deep-bid research lane (decoded SOL-only bot playbook).
   * Master switch; config load DIES when enabled outside PAPER_TRADING so a
   * research profile can never run its lane live. Default false.
   */
  readonly solBidResearchEnabled?: boolean;
  /** Lower-edge price drop from the active bin for the deep flat bid band
   *  (fraction; default 0.71, bounded 0.05..0.95). */
  readonly solBidResearchDepthPct?: number;
  /** Modeled Jupiter exit shortfall on the acquired token-X leg only
   *  (fraction; default 0.03, bounded 0..0.5). Paper research close cost. */
  readonly solBidResearchExitSwapCostPct?: number;
  /** Runner mode (Heart Attack) knobs — launch entries anchored below market
   *  with shakeout-tolerant stops. OFF by default. */
  readonly launchRunnerModeEnabled?: boolean;
  readonly launchRunnerDipPct?: number;
  readonly launchRunnerDrawdownPct?: number;
  readonly launchRunnerHalfWidthBins?: number;
  /** Runner scale-in knobs (Heart Attack step 2). */
  readonly launchRunnerScaleInEnabled?: boolean;
  /** Winner scale-in: size UP a runner rising a full step above anchor with
   *  positive equity (mirror of dip scale-in; shares step/size/max knobs). */
  readonly launchWinnerScaleInEnabled?: boolean;
  readonly launchRunnerScaleInStepPct?: number;
  readonly launchRunnerScaleInSizePct?: number;
  readonly launchRunnerScaleInMaxSteps?: number;
  /** Runner chase-up: re-anchor a provably UNFILLED single-sided dip band as
   *  price rises away (interval-exempt). OFF by default; see
   *  engine/runner-chase-relist.ts for the fill-proof guards. */
  readonly runnerChaseUpEnabled?: boolean;
  readonly runnerChaseUpEveryBins?: number;
  /** Runner relist-above: after a dip position FILLS and price bounces above
   *  the range, relist the acquired token above market. PAPER lane only on
   *  the current adapter (no force-single-sided-Y) — live stays blocked.
   *  OFF by default. */
  readonly runnerRelistAboveEnabled?: boolean;
  /** Wash forensics master switch. */
  readonly launchWashForensicsEnabled?: boolean;
  // ─── Profitability analytics + execution-quality gates (v0.8) ─────────────
  /** Active-bin crowding ENTER gate. OFF by default; ENTER-only by contract. */
  readonly binCrowdingEnabled?: boolean;
  /** Block when the visit-weighted pro-rata share is below this (default 0.35). */
  readonly binCrowdingMinWeightedShare?: number;
  /** Block when the worst (most contested) in-range bin share is below this
   *  (default 0.65). */
  readonly binCrowdingMinWorstBinShare?: number;
  /** Block when more than this many in-range bins are contested (default 4). */
  readonly binCrowdingMaxContestedBins?: number;
  /** Visit-decay scale for the crowding weights, in bins (default 10). */
  readonly binCrowdingHorizonBins?: number;
  /** Per-pool dynamic-fee regime (burst damper + fee death). OFF by default. */
  readonly dynamicFeeRegimeEnabled?: boolean;
  /** Self-percentile above which a dynamic-fee print is a burst (default 95). */
  readonly feeBurstPercentile?: number;
  /** Minimum print history before the burst damper engages (default 8). */
  readonly feeBurstMinHistory?: number;
  /** Dynamic-fee ratio below which an observation counts as fee-dead (0.05). */
  readonly feeDeathRatioFloor?: number;
  /** Consecutive fee-dead observations required for fee death (default 3). */
  readonly feeDeathConfirmTicks?: number;
  /** Pair-level sibling route-share / vampire ENTER guard. OFF by default. */
  readonly siblingPoolGuardEnabled?: boolean;
  /** Holder-cluster / thin-LP RugCheck screen after blacklist/freeze. OFF. */
  readonly holderClusterScreeningEnabled?: boolean;
  readonly holderClusterMaxTop10Pct?: number;
  readonly holderClusterMaxInsiderPct?: number;
  readonly holderClusterMaxSingleOwnerPct?: number;
  /** Single-block whale dump-impact ENTER limit (drop FRACTION, 0 disables). */
  readonly maxSingleHolderDumpImpactPct?: number;
  readonly holderClusterMinLpProviders?: number;
  readonly holderClusterTicketTvlPct?: number;
  /** Lanes where unknown holder facts block ENTER (default: none). */
  readonly holderClusterStrictLanes?: ReadonlyArray<string>;
  /** Dynamic priority-fee estimator (RPC-derived, clamped). OFF by default. */
  readonly dynamicPriorityFeeEnabled?: boolean;
  /** Sign-once rebroadcast + authoritative final landing check. OFF by default. */
  readonly txLandingRebroadcastEnabled?: boolean;
  /** Runner entries choose an above-market single-sided-X sell ladder. OFF. */
  readonly runnerSellLadderEnabled?: boolean;
  /** Empty bins above the active bin before the first ask (default 1). */
  readonly runnerSellLadderGapBins?: number;
  /** Half-width of the runner ask band in bins (default 5). */
  readonly runnerSellLadderHalfWidthBins?: number;
  readonly deployerBlacklistPath: string;
  readonly tokenBlacklistPath: string;
  readonly sqliteDbPath: string;
  readonly enableSnapshotCapture: boolean;
  /** Days of pool_snapshots history to keep; older rows are pruned daily. Default 14. */
  readonly snapshotRetentionDays: number;
  /** Days of audit decision rows to keep; older rows are pruned daily with the snapshot prune. Default 30; optional like other late additions so standalone fixtures omitting it keep compiling. */
  readonly auditRetentionDays?: number;
  /** Days of signal_snapshots rows to keep; older rows are pruned daily in chunks. Default 30. */
  readonly signalSnapshotRetentionDays?: number;
  /**
   * Days of closed venue paper-book rows (raydium/orca/dlmm-pro) to keep;
   * older closed rows are pruned daily in chunks and open rows are never
   * pruned. Default 30; optional like other late additions so standalone
   * fixtures omitting it keep compiling.
   */
  readonly paperBookRetentionDays?: number;
  // Auto-update settings
  readonly autoUpdate: boolean;
  readonly updateCheckIntervalMs: number;
  readonly updateChannel: "stable" | "beta" | "dev" | "canary";
  readonly updateGithubRepo: string;
  // Force auto-update settings (legacy threshold now arms an enter-only halt)
  readonly forceUpdateEnabled: boolean;
  readonly forceUpdateAfterDays: number;
  // Signed remote version policy (version-policy.json schema v1): halts new
  // ENTERs only after a grace window; EXIT/settlement/claim/reconcile stay free.
  readonly versionPolicyEnabled?: boolean;
  readonly versionPolicyUrl?: string;
  readonly versionPolicyCacheMaxAgeMs?: number;
  readonly versionPolicyOverride?: boolean;
  readonly versionPolicyRequireSignature?: boolean;
  readonly githubToken: string;
  readonly feedbackOptOut: boolean;
  // Allow paper mode to exit live positions (opt-in escape hatch)
  readonly paperModeExitLive: boolean;
  // Meteora DLMM pool-discovery API URL. Override with METEORA_POOLS_URL
  // env var; falls back to the official DLMM Data API (dlmm.datapi.meteora.ag)
  // if the env var is unset or empty.
  readonly meteoraPoolsUrl: string;
  readonly meteoraDatapiBaseUrl: string;
  /** Allowlisted stablecoin mints (parser-populated: STABLECOIN_MINTS default
   *  USDC/USDT/PYUSD/EURC; explicit STABLECOIN_MINTS="" yields an empty Set,
   *  never undefined). Required so callers never treat undefined as "no stables". */
  readonly stablecoinMints: ReadonlySet<string>;
  readonly depegAbsoluteUsd: number;
  readonly depegRelativePct: number;
  readonly liquidityDrainPct: number;
  readonly liquidityDrainLookbackSnapshots: number;

  // ─── Freeze screening / IL protection (Wave 17) ───────────────────────────
  // Optional (not required) so the many standalone test fixtures that omit new
  // fields keep compiling; loadConfig always sets all four. Absent = safe off.
  /** Smart freeze screening: pass UNTRUSTED freeze-enabled pools to the
   *  pipeline (audit reason + warning memory) instead of hard-rejecting.
   *  Default false (strict reject = today's fail-closed behavior). */
  readonly freezeSmartScreening?: boolean;
  /** Master switch for IL-protection gates (ENTER fee/IL floor +
   *  IL-dominance fast EXIT). Default true. */
  readonly ilProtectionEnabled?: boolean;
  /** IL-dominance fast EXIT fires when IL (USD) > cumulative fees claimed ×
   *  this factor and the position is out of range. Default 2. */
  readonly ilDominanceExitFactor?: number;
  /** Minimum IL (USD) before the IL-dominance fast EXIT may fire. Default 5. */
  readonly ilDominanceMinUsd?: number;
  /** A position whose real mark falls below this USD value is closed as dust
   *  (`[dust-cleanup]` EXIT, confidence 1) — it occupies a per-pool slot and
   *  risk budget but can never pay its way. Default 5; 0 disables the rule. */
  readonly dustExitUsd?: number;

  // ─── Token-risk overlay (Wave 18) ───────────────────────────────────────────
  // Optional so standalone test fixtures that omit new fields keep compiling;
  // loadConfig always sets both. Guard contract: `jupiterTokenRiskEnabled !==
  // false` (production default true; the test fixture pins false to isolate the
  // existing ~80 test files). Absent = overlay active.
  /** Master switch for the Jupiter/Data-API token-risk overlay used by the
   *  freeze-screening seam and ENTER gating. Default true. */
  readonly jupiterTokenRiskEnabled?: boolean;
  /** Minutes a Jupiter token-risk signal is cached before refresh. Default 30. */
  readonly jupiterTokenRiskCacheTtlMin?: number;

  // ─── GoPlus token security (Wave 20) ─────────────────────────────────────────
  // Optional so standalone test fixtures keep compiling; loadConfig always sets
  // all three. GoPlus corroborates the Jupiter overlay with contract-level
  // Solana token-security detection (honeypot/close/mutable-balance). Fail-open
  // like Jupiter: unknown/disabled/failed signals never block entry.
  /** GoPlus app_key. Empty = GoPlus disabled (the overlay skips its consult). */
  readonly goPlusApiKey?: string;
  /** GoPlus app_secret, used to SHA1-sign the access-token request. */
  readonly goPlusApiSecret?: string;
  /** Master switch for the GoPlus token-security consult. Default true. */
  readonly goPlusTokenRiskEnabled?: boolean;
  /** Minutes a GoPlus token-security signal is cached before refresh. Default 30. */
  readonly goPlusTokenRiskCacheTtlMin?: number;

  /** Master switch for the GeckoTerminal secondary pool-stats source (tried when
   *  the Meteora Data API is down). Default true; absent = gecko active. The
   *  test fixture pins false (like jupiterTokenRiskEnabled) so the existing
   *  program tests never touch the network and stay byte-identical. */
  readonly geckoTerminalEnabled?: boolean;

  /** Master switch for the DexScreener parallel pool-stats source (tried when
   *  both the Data API and GeckoTerminal are unavailable). Default true; absent
   *  = active. Same trust posture as gecko (measured volume/TVL, modeled fees,
   *  no safety signals). */
  readonly dexscreenerEnabled?: boolean;
  /** Keyless DefiLlama coin-price/metadata fallback. Defaults to true. */
  readonly defillamaEnabled?: boolean;

  // ─── Direct-process.env knobs, now layered through loadConfig ─────────────
  // These were historically read straight from process.env inside leaf
  // services (adapter Jupiter/CoinGecko keys, embeddings backend, Prism
  // cloud URL/credentials, the sqlite-vec extension path, and the
  // secondary-price-source base URLs). loadConfig resolves them and the
  // owning services consume THESE fields (config-first, process.env only
  // as the undefined-field fallback for hand-built configs) — they are
  // env-only (`isEnvOnlyConfigKey` in config/fields.ts): secrets and
  // traffic-redirecting URLs are refused from config.toml/profiles/DB and
  // live in .env/process env, where load-env already folds .env into the
  // env layer loadConfig reads. Empty string = service default. Optional
  // for fixture compatibility.
  /** Jupiter swap API key (loadConfig-layered). Empty = keyless tier. */
  readonly jupiterApiKey?: string;
  /** CoinGecko API key for the adapter price fallback. Empty = keyless. */
  readonly coingeckoApiKey?: string;
  /** Prism cloud API base URL (alerts/feedback). Empty = service default. */
  readonly prismApiUrl?: string;
  /** Credentials file path override. Empty = ~/.config/prism/credentials.json. */
  readonly prismCredentialsFile?: string;
  /** sqlite-vec extension path override (PRISM_VEC0_PATH). */
  readonly prismVec0Path?: string;
  /** GeckoTerminal API base URL override. Empty = service default. */
  readonly geckoTerminalApiUrl?: string;
  /** Raydium API v3 base URL override (read-only market data). Empty = default. */
  readonly raydiumApiUrl?: string;
  /** DexScreener pool API base URL override. Empty = service default. */
  readonly dexscreenerApiUrl?: string;
  /** DexScreener token-prices API base URL override. Empty = default. */
  readonly dexscreenerTokenApiUrl?: string;
  /** DefiLlama coins API base URL override. Empty = service default. */
  readonly defillamaCoinsApiUrl?: string;
  /** RugCheck API base URL override. Empty = service default. */
  readonly rugcheckApiUrl?: string;

  // ─── System One shadow judgments (Clef-2 decision model) ─────────────
  // Optional so standalone test fixtures that omit new fields keep compiling;
  // loadConfig always sets all. SHADOW-ONLY: the consult runs alongside the
  // deterministic gates and only logs SystemOne-vs-heuristic deltas — it never
  // drives ENTER/EXIT. Guard contract: `systemOneEnabled === true` (default
  // false; absent = disabled) AND Cloudflare account id + token, else skipped.
  // The model's cadence is decoupled from the scan loop by the verdict cache
  // TTL (`systemOneCacheTtlMs`): engine cycles do not multiply model calls.
  // Paper-only soft gate (SYSTEMONE_STRESS_HALVE_*): when enabled, a
  // normal-lane ENTER whose stress >= threshold halves its size — never
  // vetoes, never touches runner/launch lanes, fail-open on !ok.
  /** Master switch for the System One shadow consult. Default false. */
  readonly systemOneEnabled?: boolean;
  /** System One provider protocol: cloudflare-workers-ai | gemini-decisions | opencode-go | systemone-compat. */
  readonly systemOneProvider?: string;
  /** System One model id (default depends on provider). */
  readonly systemOneModel?: string;
  /** Optional provider endpoint override (OpenRouter/Ollama/TypeSafe/Gemini base or full URL). */
  readonly systemOneBaseUrl?: string;
  /** Generic System One API key (OpenRouter/TypeSafe/compat; Gemini falls back to GEMINI_API_KEY). */
  readonly systemOneApiKey?: string;
  /** Gemini API key for the gemini-decisions provider. */
  readonly geminiApiKey?: string;
  /** OpenCode Go subscription key (`oc_sk_...`) for the opencode-go decision provider. */
  readonly opencodeApiKey?: string;
  /** Optional OpenCode org id sent as `x-opencode-org-id` (subscription attribution). */
  readonly opencodeOrgId?: string;
  /** Cloudflare account id for the Workers AI REST endpoint. Empty = skipped. */
  readonly cloudflareAccountId?: string;
  /** Cloudflare API token (Workers AI Read/Edit). Empty = skipped. */
  readonly cloudflareApiToken?: string;
  /** Per-attempt timeout (ms). Default 10000. */
  readonly systemOneTimeoutMs?: number;
  /** Verdict cache TTL (ms) — the model's effective refresh cadence. Default 45 min. */
  readonly systemOneCacheTtlMs?: number;
  /** Optional cross-profile shared local verdict cache file (empty = disabled). */
  readonly systemOneSharedCachePath?: string;
  /** Paper-only soft gate: halve normal ENTER size on stress. Default false. */
  readonly systemOneStressHalveEnabled?: boolean;
  /** Stress threshold for the halve. Default 0.35 (A-tune→B-validate). */
  readonly systemOneStressHalveThreshold?: number;
  /** Lazy models.dev capability overlay. Default true; only fetched when enabled. */
  readonly systemOneModelsDevEnabled?: boolean;
  /** Operator override for max questions per provider call (0 = model profile cap). */
  readonly systemOneMaxQuestionsPerCall?: number;
  /** Operator override for context window token budget (0 = model profile cap). */
  readonly systemOneMaxContextTokens?: number;
  /** Rolling hourly call cap (default 120). */
  readonly systemOneMaxCallsPerHour?: number;
  /** Daily USD spend cap (default 5; 0 = unlimited). */
  readonly systemOneDailyBudgetUsd?: number;
}
