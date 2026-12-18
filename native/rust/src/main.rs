//! prismd — paper-first Rust host (Phase 3 stub).
//!
//! Owns process lifecycle, config, scan-loop ticks, SQLite reads, and the
//! call points where Lean kernels + System One soft consult plug in. TS engine
//! remains source of truth until parity is green; this binary only SHADOWS.

use std::env;
use std::path::Path;
use std::sync::OnceLock;
use std::thread;
use std::time::Duration;

// ponytail: single-file host; inline modules only, split into files when a second consumer exists.

/// Maximum decompressed HTTP response body accepted by the host's HTTP tiers.
/// Oversized bodies fail closed instead of buffering unbounded data.
pub const MAX_HTTP_BODY_BYTES: usize = 8 * 1024 * 1024;

/// Read a blocking HTTP response body up to `limit` bytes (decompressed
/// stream). Oversized content (declared via Content-Length or streamed past
/// the cap) fails closed; the io error kind is reported without any URL so an
/// embedded secret cannot leak through reqwest's error formatting.
pub fn read_bounded_body(
    res: &mut reqwest::blocking::Response,
    limit: usize,
) -> Result<String, String> {
    use std::io::Read;
    if let Some(len) = res.content_length() {
        if len > limit as u64 {
            return Err(format!("response body too large: {len} bytes > {limit}"));
        }
    }
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        let n = res
            .read(&mut chunk)
            .map_err(|e| format!("body read failed: {:?}", e.kind()))?;
        if n == 0 {
            break;
        }
        if buf.len().saturating_add(n) > limit {
            return Err(format!("response body exceeds {limit} bytes"));
        }
        buf.extend_from_slice(&chunk[..n]);
    }
    String::from_utf8(buf).map_err(|e| format!("body utf8: {e}"))
}

/// Strip secrets from a URL while retaining scheme, host, port, and the safe
/// path prefix. Drops userinfo, query, and fragment; redacts token-like path
/// segments (API keys, long hex/base64/high-entropy tokens, secret-looking
/// segment names). Used in every error path that would otherwise print a
/// configured endpoint (Helius `api-key` query param, userinfo, etc.).
pub fn redact_url(url: &str) -> String {
    let trimmed = url.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    if let Ok(parsed) = url::Url::parse(trimmed) {
        let mut out = String::new();
        out.push_str(parsed.scheme());
        out.push_str("://");
        if let Some(host) = parsed.host_str() {
            out.push_str(host);
        }
        if let Some(port) = parsed.port() {
            out.push(':');
            out.push_str(&port.to_string());
        }
        out.push_str(&sanitize_url_path(parsed.path()));
        return out;
    }
    let before_query = trimmed.split(['?', '#']).next().unwrap_or("");
    let no_userinfo = match before_query.rsplit_once('@') {
        Some((_, rest)) => rest,
        None => before_query,
    };
    if let Some((scheme, rest)) = no_userinfo.split_once("://") {
        let (host, path) = match rest.split_once('/') {
            Some((host, path)) => (host, format!("/{path}")),
            None => (rest, "/".to_string()),
        };
        return format!("{scheme}://{host}{}", sanitize_url_path(&path));
    }
    "[redacted-url]".to_string()
}

fn sanitize_url_path(path: &str) -> String {
    let mut out = String::new();
    for segment in path.split('/') {
        if segment.is_empty() {
            continue;
        }
        if url_segment_is_secret(segment) {
            out.push_str("/[redacted]");
            return out;
        }
        out.push('/');
        out.push_str(segment);
    }
    if out.is_empty() {
        "/".to_string()
    } else {
        out
    }
}

fn url_segment_is_secret(segment: &str) -> bool {
    let lower = segment.to_ascii_lowercase();
    for needle in [
        "api-key",
        "apikey",
        "api_key",
        "token",
        "secret",
        "password",
        "passwd",
        "private-key",
    ] {
        if lower.contains(needle) {
            return true;
        }
    }
    let len = segment.len();
    if len >= 20 && segment.bytes().all(|b| b.is_ascii_hexdigit()) {
        return true;
    }
    if len >= 24 {
        let has_alpha = segment.bytes().any(|b| b.is_ascii_alphabetic());
        let has_digit = segment.bytes().any(|b| b.is_ascii_digit());
        let token_chars = segment.bytes().all(|b| {
            b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~' | b'+' | b'=' | b'%')
        });
        if has_alpha && has_digit && token_chars {
            return true;
        }
        if len >= 40
            && segment
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
        {
            return true;
        }
    }
    false
}

/// Best-effort Unix permission harden for the SQLite parent directory.
/// Skips shared/system directories (sticky or world-writable bits, and the
/// process temp dir) so tests and shared hosts never have /tmp mutated.
#[cfg(unix)]
fn harden_sqlite_parent_dir(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let Some(parent) = path.parent() else {
        return;
    };
    if parent.as_os_str().is_empty() {
        return;
    }
    let Ok(meta) = std::fs::metadata(parent) else {
        return;
    };
    if !meta.is_dir() {
        return;
    }
    let mode = meta.permissions().mode();
    if mode & 0o1002 != 0 {
        return;
    }
    if parent == std::env::temp_dir() {
        return;
    }
    let _ = std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700));
}

/// Best-effort 0600 on DB + WAL + SHM files (and 0700 on a private parent).
#[cfg(unix)]
fn harden_sqlite_permissions(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    harden_sqlite_parent_dir(path);
    let mut targets = vec![path.to_path_buf()];
    for suffix in ["-wal", "-shm"] {
        let mut os = path.as_os_str().to_os_string();
        os.push(suffix);
        targets.push(std::path::PathBuf::from(os));
    }
    for target in targets {
        if target.exists() {
            let _ = std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600));
        }
    }
}

#[cfg(not(unix))]
fn harden_sqlite_permissions(_path: &Path) {}

fn configure_sqlite_common(conn: &rusqlite::Connection) {
    let _ = conn.busy_timeout(Duration::from_millis(5_000));
    let _ = conn.execute_batch("PRAGMA temp_store = MEMORY;");
}

/// Centralized read-only SQLite open: `busy_timeout = 5000`, `temp_store = MEMORY`.
pub(crate) fn open_read(sqlite_path: &str) -> rusqlite::Result<rusqlite::Connection> {
    let conn = rusqlite::Connection::open_with_flags(
        Path::new(sqlite_path),
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
    )?;
    configure_sqlite_common(&conn);
    Ok(conn)
}

/// Centralized write SQLite open: common pragmas + WAL, NORMAL sync, 64 MiB
/// journal limit, 4000-page autocheckpoint, and best-effort 0600/0700 Unix
/// permissions on DB/WAL/SHM + parent directory.
pub(crate) fn open_write(sqlite_path: &str) -> rusqlite::Result<rusqlite::Connection> {
    let path = Path::new(sqlite_path);
    harden_sqlite_parent_dir(path);
    let conn = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_CREATE,
    )?;
    configure_sqlite_common(&conn);
    let _ = conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         PRAGMA journal_size_limit = 67108864;
         PRAGMA wal_autocheckpoint = 4000;",
    );
    harden_sqlite_permissions(path);
    Ok(conn)
}

/// Absolute bands mirrored from the TS evolution clamps (live-blocker class).
pub const FEE_IL_MIN: f64 = 0.3;
pub const FEE_IL_MAX: f64 = 3.0;

/// Clamp an evolved `min_fee_il_ratio` into `[0.3, 3.0]`.
/// Mirrors the TS clamp; Lean `PrismFormal/Laws.lean` enforces the same band.
pub fn clamp_fee_il(v: f64) -> f64 {
    v.clamp(FEE_IL_MIN, FEE_IL_MAX)
}

/// Capital-protection EXIT is never gated — always approved.
/// System One scores and confidence thresholds MUST NOT veto this path.
pub fn exit_approved() -> bool {
    true
}

/// Native half of the loss-cap shadow: compute the danger signal from the
/// ledger. Mirrors `engine/position-loss-cap.ts` `isPositionLossCapBreached`
/// (mark PnL = current + fees + rewards − deposited ≤ -(deposited ×
/// min(pct,1))); `None` on missing/non-finite/non-positive-deposit inputs
/// (never fires). Disabled at pct ≤ 0, matching TS.
/// Called twice at the tick — live `max_position_loss_pct` and the tighter
/// probe at `max_position_loss_pct / 2.0`, both inlined (no helper).
pub fn loss_cap_danger(
    deposited: Option<f64>,
    current: Option<f64>,
    fees: Option<f64>,
    rewards: Option<f64>,
    max_loss_pct: f64,
) -> Option<bool> {
    if !max_loss_pct.is_finite() || max_loss_pct <= 0.0 {
        return Some(false);
    }
    let (d, c, f, r) = (deposited?, current?, fees?, rewards?);
    if !(d.is_finite() && c.is_finite() && f.is_finite() && r.is_finite()) {
        return None;
    }
    if d <= 0.0 || f < 0.0 || r < 0.0 {
        return None;
    }
    let floor = max_loss_pct.min(1.0);
    Some(c + f + r - d <= -(d * floor))
}

/// HODL benchmark: what the entry capital would be worth undeposited (X leg
/// moves with price ratio, Y leg constant). Mirrors `engine/pnl.ts`
/// `computeHodlValueUsd` (null on non-positive entry price). `None` on
/// missing/non-finite legs too (never fires).
pub fn hodl_value_usd(
    entry_x_usd: Option<f64>,
    entry_y_usd: Option<f64>,
    entry_price_usd: Option<f64>,
    current_price_usd: Option<f64>,
) -> Option<f64> {
    let (x, y, entry, current) = (
        entry_x_usd?,
        entry_y_usd?,
        entry_price_usd?,
        current_price_usd?,
    );
    if !(x.is_finite() && y.is_finite() && entry.is_finite() && current.is_finite()) {
        return None;
    }
    if entry <= 0.0 {
        return None;
    }
    Some(x * (current / entry) + y)
}

/// SHADOW-only IL-dominance trigger: IL exceeds fees by factor and floor.
/// Mirrors `engine/program.ts` `isIlDominant` (ilUsd > 0 && ilUsd >
/// fees × factor && ilUsd > minUsd). Exact comparison, host-native floats
/// (no Lean kernel — F32 compares are uninterpreted axioms per
/// native/lean/README.md:15-17). `None` on missing/non-finite legs (never fires).
/// DIVERGENCE (documented, shadow-only): TS also gates on protection-enabled,
/// out-of-range, and known entry legs at the computeIlDominance call site —
/// the caller applies those gates, this fn is the pure trigger.
pub fn il_dominant(
    il_usd: Option<f64>,
    fees_claimed_usd: Option<f64>,
    exit_factor: f64,
    min_usd: f64,
) -> Option<bool> {
    if !(exit_factor.is_finite() && min_usd.is_finite()) {
        return None;
    }
    let (il, fees) = (il_usd?, fees_claimed_usd?);
    if !(il.is_finite() && fees.is_finite()) {
        return None;
    }
    Some(il > 0.0 && il > fees * exit_factor && il > min_usd)
}

/// SHADOW-only stop-loss veto: mirrors `checkStopLossGate`'s drawdown
/// comparison (risk-service.ts:176-177) — vetoes when the position's mark
/// drawdown `(current - deposited) / deposited` breaches `-stop_loss_pct`.
/// Exact TS comparison: `lossPct < -pct` with NO disabled arm (pct 0 vetoes
/// any loss; the parser still rejects garbage/negative, absent -> 0.15).
/// Spot (no fees/rewards added — TS uses currentValueUsd only). `None` on
/// missing/non-finite inputs or non-positive deposited → never vetoes;
/// non-finite pct → `None` (fail-closed: the parser rejects it, the fn never
/// invents a verdict from a NaN cap).
/// DIVERGENCE (documented, shadow-only): TS gates on action too — the veto
/// fires only for HOLD/REBALANCE decisions (risk-service.ts:165-175 finds
/// the target position first). The host has no candidate decisions, so
/// `stop_loss_shadow` counts spot-drawdown breaches regardless of action
/// and never vetoes — the breach predicate is exact, the action gate is out
/// of scope until the host admits candidates.
pub fn stop_loss_veto(
    deposited: Option<f64>,
    current: Option<f64>,
    stop_loss_pct: f64,
) -> Option<bool> {
    if !stop_loss_pct.is_finite() {
        return None;
    }
    let (d, c) = (deposited?, current?);
    if !(d.is_finite() && c.is_finite()) {
        return None;
    }
    if d <= 0.0 {
        return None;
    }
    Some((c - d) / d < -stop_loss_pct)
}

/// One pool's stat legs + provenance (waves 97-98). `measured` = the
/// DATAPI tier answered — the ONLY source that may set `known`
/// (`feeIlRatioKnown`/accrual are datapi-only in TS; the gecko overlay
/// leaves farm/verification/freeze null and never counts). Legs survive
/// the overlay; `bin_step` prefers the chain lbPair value (TS's source,
/// adapter-service.ts:3729) with datapi `pool_config` as fallback.
struct PoolStatEntry {
    measured: bool,
    tvl_usd: f64,
    fees_24h_usd: f64,
    bin_step: Option<i64>,
    current_price: Option<f64>,
}

impl PoolStatEntry {
    fn from_datapi(s: datapi::PoolStats, chain_bin_step: Option<i64>) -> Self {
        Self {
            measured: true,
            tvl_usd: s.tvl_usd,
            fees_24h_usd: s.fees_24h_usd,
            bin_step: chain_bin_step.or(s.bin_step),
            current_price: Some(s.current_price),
        }
    }

    fn from_gecko(g: gecko::GeckoStats, chain_bin_step: Option<i64>) -> Self {
        Self {
            measured: false,
            tvl_usd: g.tvl_usd,
            fees_24h_usd: g.fees_24h_usd,
            bin_step: chain_bin_step,
            current_price: g.current_price,
        }
    }
}

/// Fee/IL estimator stack — port of engine/strategy-service.ts (wave 100):
/// constants, IL fraction, concentration, 24h-anchored drift, and the two
/// public entry points. Every constant is the TS literal (MAX 20, ref half
/// width 20, max concentration 10, drift proxy 10/day, min fee-window span
/// 1h, ms/day). Together with the chain-fed `BinArray` these retire the
/// ratio leg's dependency on TS-written `signal_snapshots.fee_il_ratio`.
pub const MAX_FEE_IL_RATIO: f64 = 20.0;
const MS_PER_DAY: f64 = 86_400_000.0;
const CONCENTRATION_REFERENCE_HALF_WIDTH: f64 = 20.0;
const MAX_CONCENTRATION_MULTIPLIER: f64 = 10.0;
pub const BIN_STEP_DRIFT_PROXY_PER_DAY: f64 = 10.0;
pub const MIN_FEE_WINDOW_SPAN_MS: i64 = 3_600_000;

/// TS `PriceDriftContext` (types.ts:243): the fee-window's drift endpoint.
pub struct PriceDrift {
    pub previous_price: f64,
    pub previous_timestamp_ms: i64,
}

/// IL fraction of a full-range LP after price moves by ratio `r`
/// (strategy-service.ts:35): `|2√r/(1+r) − 1|`.
fn impermanent_loss_fraction(price_ratio: f64) -> f64 {
    ((2.0 * price_ratio.sqrt()) / (1.0 + price_ratio) - 1.0).abs()
}

/// TS `computeConcentrationMultiplier` (:44): liquidity-weighted mean
/// distance of stocked bins from the active bin vs a 20-bin reference,
/// clamped to [1, 10]. Empty/unknown bins (TS `reservesKnown: false` or no
/// weight) → 1 — never fabricates amplification.
pub fn concentration_multiplier(bins: &[rpc::BinSlot], active_bin_id: i64) -> f64 {
    let (mut weight_sum, mut distance_sum) = (0.0f64, 0.0f64);
    for b in bins {
        let weight = b.liquidity_supply as f64; // TS Number(bigint): finite for any u128
        if !(weight.is_finite() && weight > 0.0) {
            continue;
        }
        weight_sum += weight;
        distance_sum += weight * (b.bin_id - active_bin_id).abs() as f64;
    }
    if weight_sum <= 0.0 {
        return 1.0;
    }
    let effective_half_width = (distance_sum / weight_sum).max(1.0);
    (CONCENTRATION_REFERENCE_HALF_WIDTH / effective_half_width)
        .clamp(1.0, MAX_CONCENTRATION_MULTIPLIER)
}

/// Port of TS `snapshotPriceDrift` (scan-set.ts:22) — the fee-window ANCHOR:
/// oldest row of the caller's trailing-24h window; `None` on cold start AND
/// when latest−anchor < 1h (the jitter guard that stopped per-cycle
/// whipsawing — both fall through to the binStep proxy). `rows` ascending
/// (oldest first), already windowed by SQL; latest = `rows.last()` (the
/// previous cycle's row — the current tick's row is written AFTER this runs).
pub fn snapshot_price_drift(rows: &[(f64, i64)]) -> Option<(f64, i64)> {
    let anchor = *rows.first()?;
    let latest = rows.last()?;
    if latest.1.saturating_sub(anchor.1) < MIN_FEE_WINDOW_SPAN_MS {
        return None;
    }
    Some(anchor)
}

/// TS's own price history (`pool_snapshots`: pool_address/timestamp/
/// current_price, ms timestamps — engine/db.ts `add_pool_snapshots`) is the
/// drift anchor: the same table `previousSnapshot` reads (program.ts:9006),
/// source-blind like TS `getSnapshots`. Pure read-only, 24h trailing,
/// oldest-first. Fail-open → empty (no history → binStep proxy).
fn read_pool_price_window(sqlite_path: &str, pool_address: &str, now_ms: i64) -> Vec<(f64, i64)> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; price window=[]");
            return Vec::new();
        }
    };
    let cutoff = now_ms.saturating_sub(MS_PER_DAY as i64);
    let mut stmt = match conn.prepare(
        "SELECT current_price, timestamp FROM pool_snapshots WHERE pool_address = ?1 AND timestamp >= ?2 ORDER BY timestamp ASC",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] price-window query prep failed: {e}; window=[]");
            return Vec::new();
        }
    };
    // let-bound (not tail-match): the query_map temporary must drop before
    // stmt/conn, or the borrowed MappedRows outlives them (E0597).
    let out: Vec<(f64, i64)> = match stmt.query_map(rusqlite::params![pool_address, cutoff], |r| {
        Ok((r.get::<_, f64>(0)?, r.get::<_, i64>(1)?))
    }) {
        Ok(rows) => rows.flatten().collect(),
        Err(e) => {
            eprintln!("[prismd] price-window query failed: {e}; window=[]");
            Vec::new()
        }
    };
    out
}

/// TS `estimateDailyIlUsd` (:79): drift path measures the fee window's real
/// endpoint move (clamped [0.5, 2], annualized by elapsed cycles, amplified
/// by concentration); no usable drift → the stable binStep proxy (10×binStep
/// bps of assumed daily drift). Conservative upper-bound ranking signal.
pub fn estimate_daily_il_usd(
    tvl_usd: f64,
    current_price: f64,
    timestamp_ms: i64,
    bin_step: i64,
    concentration: f64,
    drift: Option<PriceDrift>,
) -> f64 {
    if let Some(d) = drift.filter(|d| {
        d.previous_price > 0.0 && d.previous_timestamp_ms < timestamp_ms && current_price > 0.0
    }) {
        let ratio = (current_price / d.previous_price).clamp(0.5, 2.0);
        let elapsed_ms = timestamp_ms.saturating_sub(d.previous_timestamp_ms) as f64;
        let cycles_per_day = MS_PER_DAY / elapsed_ms;
        // Grouping mirrors TS exactly (frac × cycles × conc, then × tvl) —
        // IEEE rounding is order-sensitive and the pinned vectors are exact.
        let il_daily_fraction = impermanent_loss_fraction(ratio) * cycles_per_day * concentration;
        return tvl_usd * il_daily_fraction;
    }
    let assumed_daily_drift = (bin_step as f64 / 10_000.0) * BIN_STEP_DRIFT_PROXY_PER_DAY;
    let il_daily_fraction = impermanent_loss_fraction(1.0 + assumed_daily_drift) * concentration;
    tvl_usd * il_daily_fraction
}

/// TS `computeFeeIlRatio` (:187): tvl 0 → 0; no IL → fees>0 ? MAX : 0;
/// else min(fees24h / estimatedDailyIl, MAX=20) — the host's ratio is now
/// COMPUTED (chain bin array + stats + own price history), never read from
/// TS-written `signal_snapshots`.
pub fn compute_fee_il_ratio(
    tvl_usd: f64,
    fees_24h_usd: f64,
    current_price: f64,
    timestamp_ms: i64,
    bin_step: i64,
    concentration: f64,
    drift: Option<PriceDrift>,
) -> f64 {
    if tvl_usd == 0.0 {
        return 0.0;
    }
    let estimated_il_daily_usd = estimate_daily_il_usd(
        tvl_usd,
        current_price,
        timestamp_ms,
        bin_step,
        concentration,
        drift,
    );
    if estimated_il_daily_usd <= 0.0 {
        return if fees_24h_usd > 0.0 {
            MAX_FEE_IL_RATIO
        } else {
            0.0
        };
    }
    (fees_24h_usd / estimated_il_daily_usd).min(MAX_FEE_IL_RATIO)
}

/// SHADOW-only portfolio-drawdown veto: mirrors `checkDrawdownGate`
/// (risk-service.ts:133-154) — ENTER vetoes when unrealized book PnL is
/// negative and `|pnl| / portfolio` exceeds 10% (hardcoded in TS, no config).
/// Exact TS semantics: non-finite portfolio/pnl → veto (fail-closed pause);
/// portfolio <= 0 → no veto (guard); otherwise `pnl < 0 && |pnl|/portfolio >
/// 0.1`. Portfolio comes from `drawdown_portfolio_usd` below (TS uses live
/// portfolioValueUsd — documented in the allocation bullet); pnl sums open
/// spot PnL `current − deposited` per position like `toRiskPosition`
/// (program.ts:1016-1030 — spot-only; NOT the fees-included analytics shape).
/// Missing legs are skipped (a NULL row blanks nothing —
/// one bad row must not veto-or-clear the whole book); non-finite legs →
/// `None` (fail-closed pause); non-positive-deposited legs are skipped (TS
/// `toRiskPosition` maps every open row; the host skips rows it cannot price
pub fn drawdown_veto(legs: &[(Option<f64>, Option<f64>)], portfolio_usd: f64) -> Option<bool> {
    if !portfolio_usd.is_finite() {
        return Some(true);
    }
    if portfolio_usd <= 0.0 {
        return Some(false);
    }
    let mut pnl = 0.0;
    for (d, c) in legs {
        let (Some(d), Some(c)) = (*d, *c) else {
            continue;
        };
        if !(d.is_finite() && c.is_finite()) {
            return None;
        }
        if d <= 0.0 {
            continue;
        }
        pnl += c - d;
    }
    if !pnl.is_finite() {
        return Some(true);
    }
    Some(pnl < 0.0 && pnl.abs() / portfolio_usd > 0.1)
}

/// Drawdown-gate portfolio denominator. `Some(wallet_usd)` is a MEASURED
/// wallet value — native + SPL at skip-unpriced valuation (`wallet_total_usd`,
/// TS `readWalletSnapshot`) — including `Some(0.0)` for an empty wallet or a
/// price outage: both must price as measured, never swap for the configured
/// paper portfolio (a fabricated $10k denominator masks a real drawdown and
/// shrinks any measured one). `None` is a failed lamports read or paper mode —
/// the only case that keeps the config figure. DIVERGENCE from
/// TS's failed-read contract (program.ts:8299): TS retains
/// `lastWalletBalanceUsd` (last-known, reused stale with a one-time warn); the
/// host has no retained figure, so it substitutes `paper_portfolio_usd` —
/// fail-safe direction (a known, bounded denominator, never a fabricated zero),
/// but a real gap until a retained-balance tier lands.
pub fn drawdown_portfolio_usd(
    wallet_value_usd: Option<f64>,
    open_value_usd: f64,
    paper_portfolio_usd: f64,
) -> f64 {
    match wallet_value_usd {
        Some(v) => v + open_value_usd,
        None => paper_portfolio_usd,
    }
}

/// TS `readWalletSnapshot` valuation (adapter-service.ts:2952-2980): native
/// SOL + every SPL holding against ONE price map. An unpriced asset is
/// SKIPPED — fail-closed under-report, never a fallback price — and reported
/// in `skipped` so the tick can warn once per mint (TS
/// `warnUnpricedWalletMintOnce`). Both token programs' rows pass through
/// linearly: a mint held under both programs contributes its two amounts
/// independently (same sum as a merge). Zero amounts cannot occur — the
/// holdings parser drops them.
pub fn wallet_total_usd(
    lamports: u64,
    holdings: &[rpc::Holding],
    prices: &std::collections::HashMap<String, f64>,
) -> (f64, Vec<String>) {
    let mut total = 0.0;
    let mut skipped = Vec::new();
    if lamports > 0 {
        match prices.get(rpc::SOL_MINT) {
            Some(&p) => total += (lamports as f64 / rpc::LAMPORTS_PER_SOL) * p,
            None => skipped.push(rpc::SOL_MINT.to_string()),
        }
    }
    for h in holdings {
        match prices.get(&h.mint) {
            Some(&p) => {
                total += (h.amount_atomic as f64) * p / 10f64.powi(i32::from(h.decimals));
            }
            None => skipped.push(h.mint.clone()),
        }
    }
    (total, skipped)
}

/// Warn once per process per unpriced wallet mint (TS
/// `warnUnpricedWalletMintOnce`): price gaps repeat every tick, the log must
/// not. Lock poisoning silently drops the dedupe — worst case is a repeated
/// line, never a failed tick.
fn warn_unpriced_wallet_mint_once(mint: &str) {
    const WARNED_MAX_ENTRIES: usize = 1_024;
    static WARNED: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::LazyLock::new(Default::default);
    if let Ok(mut w) = WARNED.lock() {
        if w.contains(mint) {
            return;
        }
        if w.len() >= WARNED_MAX_ENTRIES {
            w.clear();
        }
        w.insert(mint.to_string());
        eprintln!("[prismd] wallet mint unpriced — skipped fail-closed: {mint}");
    }
}

/// Pure ring push — TS `pushBinHistory` (program.ts:5973-5976): append the
/// newest bin, evict oldest beyond `cap`. Chronological (oldest→newest) is
/// preserved, so drift is simply last − first and windows slice from the end.
pub fn push_bin_history(ring: &mut Vec<i64>, active_id: i64, cap: usize) {
    ring.push(active_id);
    while ring.len() > cap {
        ring.remove(0);
    }
}

/// Process-lifetime host `binHistory` — the TS in-memory `Map<pool, bins>`
/// (program.ts:5937) with the same per-process semantics: a fresh prismd
/// cold-starts empty exactly like a restarted TS engine, never seeded from
/// persisted rows. Mutex poisoning skips one tick's sample, never fails it.
static BIN_HISTORY: std::sync::LazyLock<
    std::sync::Mutex<std::collections::HashMap<String, Vec<i64>>>,
> = std::sync::LazyLock::new(Default::default);

/// Pure twin of the F7 pool-cooldown ENTER gate: ENTER may proceed iff no
/// cooldown row exists for the pool OR now >= cooldown_until. Mirrors
/// `checkEnterCooldownGate` (program.ts:11870-11906): active cooldown →
/// skip ENTER (observational hold here). `None` on missing clock leg →
/// proceed (fail-open).
pub fn pool_cooldown_free(cooldown_until_ms: Option<i64>, now_ms: Option<i64>) -> Option<bool> {
    let until = cooldown_until_ms?;
    let now = now_ms?;
    Some(now >= until)
}
/// Read-only pool cooldowns (`pool_cooldowns`: pool → until + reason).
/// Fail-open → empty (no rows = no pool cooled; missing table on old DBs =
/// empty, never blocks). Same connection pattern as the other readers.
fn read_pool_cooldowns(sqlite_path: &str) -> Vec<(String, i64, String)> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; cooldowns=[]");
            return Vec::new();
        }
    };
    let mut stmt =
        match conn.prepare("SELECT pool_address, cooldown_until, reason FROM pool_cooldowns") {
            Ok(s) => s,
            Err(e) => {
                eprintln!("[prismd] cooldowns query prep failed: {e}; cooldowns=[]");
                return Vec::new();
            }
        };
    let out: Vec<(String, i64, String)> = match stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, String>(2)?,
        ))
    }) {
        Ok(rows) => rows.flatten().collect(),
        Err(e) => {
            eprintln!("[prismd] cooldowns query failed: {e}; cooldowns=[]");
            Vec::new()
        }
    };
    out
}
/// Pure twin of gate 7's width arm: a PROPOSED rebalance band is well-formed
/// iff `upper > lower` and `upper - lower <= max_bins`. Mirrors
/// `checkRebalanceRangeGate`'s first two arms (risk-service.ts:264-278) on
/// integer bin ids exactly (no float bins — TS ids are integers);
/// containment needs a live active bin and lives at the tick, not here.
pub fn rebalance_range_invalid(
    lower: Option<i64>,
    upper: Option<i64>,
    max_bins: i64,
) -> Option<bool> {
    let (lo, hi) = (lower?, upper?);
    if hi <= lo {
        return Some(true);
    }
    Some(hi - lo > max_bins)
}
/// Pure twin of the F1 gas-aware rebalance gate: REBALANCE is justified iff
/// `gas_cost_usd <= position_daily_fees_usd * min_days`. Mirrors
/// `evaluateGasGate` (risk-service.ts:721-769): non-finite legs → refuse
/// (fail-closed); non-positive gas → refuse (config must be positive);
/// non-positive daily fees → refuse (zero-fee pools never justify gas).
/// `gas_cost_usd = rebalance_gas_cost_sol * sol_price_usd` is computed by the
/// caller (same product TS forms at program.ts:11497-11498).
/// `None` → never flags (fail-open on unknown); `Some(true)` = gas-justified.
pub fn gas_rebalance_justified(
    gas_cost_usd: Option<f64>,
    position_daily_fees_usd: Option<f64>,
    min_days_of_fees_paid_ahead: f64,
) -> Option<bool> {
    if !min_days_of_fees_paid_ahead.is_finite() {
        return None;
    }
    let (gas, fees) = (gas_cost_usd?, position_daily_fees_usd?);
    if !(gas.is_finite() && fees.is_finite()) {
        return None;
    }
    if gas <= 0.0 || fees <= 0.0 {
        return Some(false);
    }
    Some(gas <= fees * min_days_of_fees_paid_ahead)
}
/// Position share of pool TVL, capped at 100% (0 when unmeasurable).
/// Mirrors `resolvePositionSharePct` (program.ts:4656-4658): tvl or value
/// non-positive → 0; otherwise min(value/tvl, 1). Non-finite → 0.
pub fn position_share_pct(tvl_usd: f64, current_value_usd: f64) -> f64 {
    if !(tvl_usd.is_finite() && current_value_usd.is_finite()) {
        return 0.0;
    }
    if tvl_usd <= 0.0 || current_value_usd <= 0.0 {
        return 0.0;
    }
    (current_value_usd / tvl_usd).min(1.0)
}
/// Pure twin of the F4 OOR recovery gate: HOLD in expectation of recovery
/// iff `prob >= threshold`. Mirrors `estimateRecoveryProbability` +
/// `shouldHoldForRecovery` (strategy-service.ts:678-706): <2 history bins →
/// 0.5 (no signal); zero swing → drift<=0 ? 1 : 0; else mean|Δ| /
/// (mean|Δ| + drift), pinned [0,1]; hold iff >= threshold.
/// `recent_bins` newest-last (matches TS push order); `current_drift_bins`
/// = |active − center| in bins (program.ts:11532-11534). Non-finite legs →
pub fn recovery_hold(
    recent_bins: &[i64],
    current_drift_bins: f64,
    hold_threshold: f64,
) -> Option<bool> {
    if !current_drift_bins.is_finite() || !hold_threshold.is_finite() {
        return None;
    }
    if recent_bins.len() < 2 {
        return Some(0.5 >= hold_threshold);
    }
    let mut sum_abs: i64 = 0;
    for w in recent_bins.windows(2) {
        sum_abs += (w[1] - w[0]).abs();
    }
    let mean_abs = sum_abs as f64 / (recent_bins.len() - 1) as f64;
    if mean_abs <= 0.0 {
        return Some(if current_drift_bins <= 0.0 { 1.0 } else { 0.0 } >= hold_threshold);
    }
    let ratio = mean_abs / (mean_abs + current_drift_bins);
    Some(ratio.clamp(0.0, 1.0) >= hold_threshold)
}
/// Recovery probability alone (same math, no threshold) — logged so the
/// shadow line shows the prob TS compares against the hold threshold.
/// `None` on non-finite drift or <2 bins handled as 0.5 like TS.
pub fn recovery_probability(recent_bins: &[i64], current_drift_bins: f64) -> Option<f64> {
    if !current_drift_bins.is_finite() {
        return None;
    }
    if recent_bins.len() < 2 {
        return Some(0.5);
    }
    let mut sum_abs: i64 = 0;
    for w in recent_bins.windows(2) {
        sum_abs += (w[1] - w[0]).abs();
    }
    let mean_abs = sum_abs as f64 / (recent_bins.len() - 1) as f64;
    if mean_abs <= 0.0 {
        return Some(if current_drift_bins <= 0.0 { 1.0 } else { 0.0 });
    }
    Some((mean_abs / (mean_abs + current_drift_bins)).clamp(0.0, 1.0))
}
/// Pure twin of the agent-REBALANCE min-interval arm: REBALANCE may proceed
/// iff `now - last >= min_ms` OR the OOR grace expired. Mirrors
/// `evaluateAgentRebalanceCapitalGates` first arm (risk-service.ts:665-673):
/// grace bypasses the clock (program.ts:11628/13629). `None` on missing
/// clock leg → never flags (fail-open on unknown); `Some(true)` = cooled.
pub fn rebalance_interval_cooled(
    now_ms: Option<i64>,
    last_rebalance_at_ms: Option<i64>,
    min_interval_ms: i64,
    oor_grace_expired: bool,
) -> Option<bool> {
    if oor_grace_expired {
        return Some(true);
    }
    let (now, last) = (now_ms?, last_rebalance_at_ms?);
    Some(now.saturating_sub(last) >= min_interval_ms)
}
/// Pure twin of the F6 paper-validation gate: live ENTER needs `days >= min`
/// (or warns when unenforced). Mirrors `evaluatePaperValidation`
/// (risk-service.ts:950-982): paper mode → pass; days>=min → pass;
/// !enforce → warn-pass; else block. Returns (pass, warning): warning is
/// `Some(msg)` only on the warn-pass arm. `None` on missing/non-finite days
/// → never flags (fail-open on unknown).
pub fn paper_validation_pass(
    paper_trading: bool,
    paper_days: Option<f64>,
    min_days: f64,
    enforce: bool,
) -> Option<bool> {
    if paper_trading {
        return Some(true);
    }
    if !min_days.is_finite() {
        return None;
    }
    let days = paper_days?;
    if !days.is_finite() {
        return None;
    }
    if days >= min_days {
        return Some(true);
    }
    if !enforce {
        return Some(true);
    }
    Some(false)
}
/// Pure twin of the F3 fee-compound gate: compound iff net fees clear
/// min + buffer + gas. Mirrors `evaluateCompoundGate`
/// (risk-service.ts:793-838): non-finite legs → refuse (fail-closed);
/// net<=0 → refuse (nothing to compound); savings<=0 → refuse;
/// else approve. `None` → never flags (fail-open on unknown).
/// `Some(true)` = compound-approved.
/// PARKED (unit-tested only, no tick call): the gate needs the per-claim
/// `netFeesUsd` leg (live claim result, program.ts:15218) — `positions`
#[cfg_attr(not(test), allow(dead_code))]
pub fn compound_approved(
    net_fees_usd: Option<f64>,
    min_compound_fees_usd: f64,
    compound_gas_buffer_usd: f64,
    rebalance_gas_cost_usd: f64,
) -> Option<bool> {
    if !(min_compound_fees_usd.is_finite()
        && compound_gas_buffer_usd.is_finite()
        && rebalance_gas_cost_usd.is_finite())
    {
        return None;
    }
    let net = net_fees_usd?;
    if !net.is_finite() {
        return None;
    }
    if net <= 0.0 {
        return Some(false);
    }
    Some(net - (min_compound_fees_usd + compound_gas_buffer_usd + rebalance_gas_cost_usd) > 0.0)
}
/// Pure twin of the volatility-gate EXIT predicate: EXIT iff high-vol AND
/// drifted AND cooled. Mirrors `decidePhase2Exit` vol arm
/// (program.ts:11364-11398): `!isRunner && highVol(stddev>=thr) &&
/// driftPct>0.6 && (cooled||grace)`. Stddev = sample stddev over the
/// chain-fed binHistory ring (same math as `computeBinVolatilityStddev`,
/// strategy-service.ts:299-305); driftPct = |live-active-bin−center| /
/// halfWidth with `vol_bins[0]` = THIS tick's chain sample. Cooled/grace
/// reuse the interval legs with grace-first short-circuit (cooled=None+
/// grace=true fires, matching TS `||`). The wave-91 "expected divergence"
/// (persisted proxy, always one cycle behind) is RESOLVED in wave 95: the
/// host reads live bins through the same in-memory-ring mechanism as TS;
/// the only remaining bar delta is ring AGE (a fresh prismd process
/// cold-starts empty; a recorded TS side ran with a mature ring).
/// `None` on missing/non-finite legs (never flags without inputs).
pub fn vol_exit_fires(
    is_runner: bool,
    stddev: Option<f64>,
    threshold: f64,
    drift_pct: Option<f64>,
    cooled: Option<bool>,
    grace: bool,
) -> Option<bool> {
    if is_runner {
        return Some(false);
    }
    if !threshold.is_finite() {
        return None;
    }
    let (sd, dp) = (stddev?, drift_pct?);
    if !(sd.is_finite() && dp.is_finite()) {
        return None;
    }
    let high = sd >= threshold;
    // TS: (timeSinceRebal >= min || grace) — grace true fires even when the
    // clock leg is unknown. `cooled?` first would wrongly return None.
    let cooled_ok = if grace { true } else { cooled? };
    Some(high && dp > 0.6 && cooled_ok)
}
/// Sample stddev over bin ids (n-1 denominator). Mirrors
/// `computeBinVolatilityStddev` exactly: <2 bins → 0.0.
pub fn bin_volatility_stddev(bins: &[i64]) -> f64 {
    if bins.len() < 2 {
        return 0.0;
    }
    let mean = bins.iter().sum::<i64>() as f64 / bins.len() as f64;
    let var = bins
        .iter()
        .map(|b| (*b as f64 - mean) * (*b as f64 - mean))
        .sum::<f64>()
        / (bins.len() - 1) as f64;
    var.sqrt()
}
/// Pure twin of the entry-shape regime pick: trend → bidask, high-vol chop →
/// spot, calm → curve. Mirrors `recommendStrategy`
/// (strategy-service.ts:483-492): `|drift| >= max(3, 2σ)` → bidask;
/// else `σ >= thr` → spot; else curve (incl. cold start 0/0 → curve).
/// Non-finite legs → curve (matches TS: NaN poisons both comparisons
/// false → falls through to curve). No ENTRY_STRATEGY_TYPE leg on the host —
/// TS `resolveEntryStrategySpec` returns non-auto shapes as-is, so this
/// shadows the `auto` arm only (documented, never acts).
pub fn recommend_entry_strategy(stddev: f64, threshold: f64, net_drift_bins: f64) -> &'static str {
    if !(stddev.is_finite() && threshold.is_finite() && net_drift_bins.is_finite()) {
        return "curve";
    }
    if net_drift_bins.abs() >= 3.0_f64.max(2.0 * stddev) {
        return "bidask";
    }
    if stddev >= threshold {
        return "spot";
    }
    "curve"
}
/// Pure twin of `resolveRangeHalfWidth` (strategy-service.ts:429-467): base
/// tier/binStep + price-coverage floor + sigma-scale clamp. Base 0 → tier
/// 25/20/15; adaptive off / non-finite / σ<=0 → bounded base; else scale by
/// clamp(σ/2, 0.5, 2). Half-cap = min(floor(maxFull/2), 34); floor = min(5,
/// half-cap). Shadow-only, never acts.
pub fn resolve_range_half_width(
    bin_step: Option<i64>,
    configured_base_half_width: i64,
    adaptive_enabled: bool,
    volatility_stddev: f64,
    max_full_range_bins: i64,
    min_price_coverage_pct: f64,
) -> i64 {
    let step = bin_step.unwrap_or(0);
    let base = if configured_base_half_width > 0 {
        configured_base_half_width
    } else if step <= 10 {
        25
    } else if step <= 25 {
        20
    } else {
        15
    };
    let half_cap = (max_full_range_bins.max(1) / 2).clamp(1, 34);
    let effective_min = 5.min(half_cap);
    let coverage_width =
        if min_price_coverage_pct > 0.0 && min_price_coverage_pct.is_finite() && step > 0 {
            let unit = 1.0 + step as f64 / 10_000.0;
            ((1.0 + min_price_coverage_pct / 100.0).ln() / unit.ln()).ceil() as i64
        } else {
            0
        };
    let coverage_floor = if coverage_width > 0 {
        half_cap.min(coverage_width)
    } else {
        0
    };
    let effective_base = base.max(coverage_floor);
    if !adaptive_enabled || !volatility_stddev.is_finite() || volatility_stddev <= 0.0 {
        return half_cap.min(effective_min.max(effective_base));
    }
    let mult = (volatility_stddev / 2.0).clamp(0.5, 2.0);
    half_cap.min(effective_min.max((effective_base as f64 * mult).round() as i64))
}
/// Pure twins of the TA-exhaustion indicators (engine/ta-exhaustion.ts):
/// Wilder RSI(2), Bollinger upper (20, 2sd), MACD(12,26,9) histogram.
/// `None` on short history / non-finite junk (fail-open no-vote, like TS
/// TA_EXHAUSTION_MIN_POINTS floor). Closes newest-first (host order) —
/// each twin reverses to oldest-first internally. Shadow-only.
pub fn ta_rsi2(closes_newest_first: &[f64]) -> Option<f64> {
    if closes_newest_first.len() < 3 {
        return None;
    }
    if !closes_newest_first.iter().all(|v| v.is_finite()) {
        return None;
    }
    let closes: Vec<f64> = closes_newest_first.iter().rev().copied().collect();
    let period = 2usize;
    let (mut gain_sum, mut loss_sum) = (0.0, 0.0);
    for i in 1..=period {
        let diff = closes[i] - closes[i - 1];
        if diff > 0.0 {
            gain_sum += diff;
        } else {
            loss_sum -= diff;
        }
    }
    let (mut avg_gain, mut avg_loss) = (gain_sum / period as f64, loss_sum / period as f64);
    for i in period + 1..closes.len() {
        let diff = closes[i] - closes[i - 1];
        avg_gain = (avg_gain * (period - 1) as f64 + diff.max(0.0)) / period as f64;
        avg_loss = (avg_loss * (period - 1) as f64 + (-diff).max(0.0)) / period as f64;
    }
    if avg_loss == 0.0 {
        return Some(if avg_gain == 0.0 { 50.0 } else { 100.0 });
    }
    if avg_gain == 0.0 {
        return Some(0.0);
    }
    Some(100.0 - 100.0 / (1.0 + avg_gain / avg_loss))
}
/// Bollinger upper over the trailing 20 closes. `None` below 20 / on junk.
pub fn ta_bb_upper(closes_newest_first: &[f64]) -> Option<f64> {
    const N: usize = 20;
    if closes_newest_first.len() < N {
        return None;
    }
    // Newest-first storage → reverse to oldest-first, then take the
    // TRAILING 20 (latest closes), matching TS closes.slice(-n).
    let oldest: Vec<f64> = closes_newest_first.iter().rev().copied().collect();
    let window = &oldest[oldest.len() - N..];
    if !window.iter().all(|v| v.is_finite()) {
        return None;
    }
    let middle = window.iter().sum::<f64>() / N as f64;
    let var = window
        .iter()
        .map(|v| (v - middle) * (v - middle))
        .sum::<f64>()
        / N as f64;
    Some(middle + 2.0 * var.sqrt())
}
fn ta_ema(values: &[f64], period: usize) -> Vec<f64> {
    let mut ema = values[..period].iter().sum::<f64>() / period as f64;
    let mut out = vec![ema];
    let k = 2.0 / (period as f64 + 1.0);
    for v in &values[period..] {
        ema += k * (*v - ema);
        out.push(ema);
    }
    out
}
/// MACD histogram current + previous. `None` below 35 closes / on junk.
/// TS `TA_EXHAUSTION_MIN_POINTS` (ta-exhaustion.ts:22) — also sizes the
/// builder's trailing TA window (points × 2 scan intervals, 1h floor).
pub const TA_EXHAUSTION_MIN_POINTS: i64 = 35;
/// "First green" = current > 0 with previous <= 0 (checked at the tick).
pub fn ta_macd_hist(closes_newest_first: &[f64]) -> Option<(f64, f64)> {
    if closes_newest_first.len() < 35 {
        return None;
    }
    if !closes_newest_first.iter().all(|v| v.is_finite()) {
        return None;
    }
    let closes: Vec<f64> = closes_newest_first.iter().rev().copied().collect();
    let fast = ta_ema(&closes, 12);
    let slow = ta_ema(&closes, 26);
    let macd: Vec<f64> = slow
        .iter()
        .enumerate()
        .map(|(i, s)| fast[i + 14] - s)
        .collect();
    let signal = ta_ema(&macd, 9);
    let hist: Vec<f64> = signal
        .iter()
        .enumerate()
        .map(|(i, s)| macd[i + 8] - s)
        .collect();
    if hist.len() < 2 {
        return None;
    }
    Some((hist[hist.len() - 1], hist[hist.len() - 2]))
}

/// EP (Evil Panda) Supertrend twins — the entry gate's only indicator.
/// ATR = Wilder-smoothed true range over `period`; bands = midline ±
/// multiplier × ATR, midline = (high+low)/2 proxied by close (the host has
/// no OHLC, only `current_price` — documented proxy, same class as
/// vol_drift). `None` below `period + 1` closes or on junk (fail-open:
/// no signal, never an invented entry).
/// NO TS COUNTERPART: engine grep confirms zero `supertrend` surface, so there is
/// no parity target to mirror (recorded in the plan). Unbaked candidate screen
/// from a bootcamp spec — unit-tested only, no tick call yet (needs the closes
/// read path).
pub fn supertrend_atr(closes_newest_first: &[f64], period: usize) -> Option<f64> {
    if period == 0 || closes_newest_first.len() < period + 1 {
        return None;
    }
    if !closes_newest_first.iter().all(|v| v.is_finite()) {
        return None;
    }
    let closes: Vec<f64> = closes_newest_first.iter().rev().copied().collect();
    // True range proxied by |Δclose| (no high/low series available).
    let mut trs: Vec<f64> = Vec::with_capacity(closes.len() - 1);
    for w in closes.windows(2) {
        trs.push((w[1] - w[0]).abs());
    }
    if trs.len() < period {
        return None;
    }
    // Wilder seed = SMA of the first `period` TRs, then RMA smoothing.
    let mut atr = trs[..period].iter().sum::<f64>() / period as f64;
    for tr in &trs[period..] {
        atr = (atr * (period as f64 - 1.0) + tr) / period as f64;
    }
    Some(atr)
}

/// Supertrend direction over the newest closes: `Some(true)` = price above
/// the upper band (uptrend — EP's "break above" entry signal), `Some(false)`
/// = below the lower band, `None` on short/junk (fail-open no-signal).
/// Closes are NEWEST-FIRST (host order).
///
/// PROXY, not indicator parity (vol_drift class): real Supertrend ratchets
/// its band bar-to-bar, carrying the previous band forward as the new
/// baseline. This reads ONE fixed-offset band — midline = the close
/// `atr_period` bars back, upper/lower = midline ± multiplier × ATR — so it
/// reports "price above a fixed-offset band" rather than tracking a
/// ratcheting support/resistance. Directionally right for EP's
/// dump-harvest entry (it wants a strong rally above a recent band), and it
/// will fire on a sharp rally and stay silent in a slow grind. Documented
/// divergence, never claimed as tick-exact.
/// NO TS COUNTERPART — same as `supertrend_atr`: an unbaked candidate screen,
/// unit-tested only, no tick call yet. When wired it emits a
/// `decision ... supertrend_break_above` tally; nothing emits that today.
pub fn supertrend_break_above(
    closes_newest_first: &[f64],
    atr_period: usize,
    multiplier: f64,
) -> Option<bool> {
    let atr = supertrend_atr(closes_newest_first, atr_period)?;
    if !multiplier.is_finite() || multiplier <= 0.0 {
        return None;
    }
    let last = *closes_newest_first.first()?;
    if !last.is_finite() {
        return None;
    }
    // Midline proxy: the close one period back (rolling center).
    let mid = *closes_newest_first.get(atr_period)?;
    let upper = mid + multiplier * atr;
    let lower = mid - multiplier * atr;
    Some(last > upper && last > lower)
}

/// EP lane admission (screening): the two hard filters the bootcamp
/// specifies for pool selection — volatility score at or above the floor
/// AND base fee at or above the floor. `volatility_score` is the host's
/// bin σ (`bin_volatility_stddev`).
///
/// FAIL-OPEN on absent legs, matching the host's measured-vs-modeled
/// exclusion rule: a PRESENT-but-below-floor leg blocks, an ABSENT leg
/// never does. This direction is forced by the data, not preference —
/// `base_fee_pct` is datapi-response-only and never persisted
/// (`pool_snapshots` has no fee-pct column, only realized
/// `fees_24h_usd`), so a ledger-only read can never supply it. A
/// fail-closed fee leg would make this gate permanently `false` on every
/// real book — a screen that screens nothing. When the datapi read path
/// lands, the fee leg starts voting with no signature change.
/// NO TS COUNTERPART: engine grep confirms no `ep_lane` / `entry_probe` surface;
/// the only real fee-floor config is `launchScanMinBaseFeePct` (config-service.ts:383,
/// consumed by launch-gate.ts). Unbaked candidate screen — unit-tested only, no tick
/// call yet. When wired it emits a `decision ... ep_lane_admits` tally; nothing
/// emits that today.
pub fn ep_lane_admits(
    volatility_score: Option<f64>,
    vol_floor: f64,
    base_fee_pct: Option<f64>,
    fee_floor_pct: f64,
) -> bool {
    if !vol_floor.is_finite() || !fee_floor_pct.is_finite() {
        return false;
    }
    // Present legs vote; absent legs abstain (fail-open).
    if let Some(score) = volatility_score {
        if !score.is_finite() || score < vol_floor {
            return false;
        }
    }
    if let Some(fee) = base_fee_pct {
        if !fee.is_finite() || fee < fee_floor_pct {
            return false;
        }
    }
    true
}

/// EP exit bypass (bootcamp Part 3 + the user's "don't let PnL go negative
/// before TP" rule): fire when the TA-exhaustion confluence is present AND
/// the position is still in profit OR only marginally down — i.e. BEFORE the
/// trailing stop's own threshold would trigger. The bypass exists so a
/// position that has not yet reached the trailing threshold cannot round-trip
/// a winner into a loser on an exhaustion signal.
/// Legs: `ta_exhausted` (proven kernel verdict), `pnl_pct` (mark PnL as a
/// fraction of deposit), `max_drawdown_pct` (the deepest tolerated dip —
/// the user's adjustable SL, default 0.30). Fires iff confluence AND
/// `pnl_pct > -max_drawdown_pct`. `None` on any missing/non-finite leg
/// (fail-open: never fires without a verdict).
/// NO TS COUNTERPART — unbaked candidate screen, unit-tested only, no tick call yet
/// (needs the TA verdict + mark PnL legs, which the host does not read). When wired
/// it emits a `decision ... ep_exit_bypass` tally; nothing emits that today.
pub fn ep_exit_bypass(
    ta_exhausted: Option<bool>,
    pnl_pct: Option<f64>,
    max_drawdown_pct: f64,
) -> Option<bool> {
    if !max_drawdown_pct.is_finite() || max_drawdown_pct <= 0.0 {
        return None;
    }
    let exhausted = ta_exhausted?;
    let pnl = pnl_pct?;
    if !pnl.is_finite() {
        return None;
    }
    Some(exhausted && pnl > -max_drawdown_pct)
}

/// Static `/status` triple for the loopback listener: (code, reason, body).
/// Shape-only parity with the TS status surface (ok/service/mode); live
/// counts ride the per-tick stdout lines, not this socket.
fn status_json_body() -> (&'static str, &'static str, String) {
    (
        "200",
        "OK",
        r#"{"ok":true,"service":"prismd","mode":"shadow"}"#.to_string(),
    )
}
/// System One soft consult: fail-open. `Err` (or disabled) → `None` = "no opinion",
pub fn systemone_soft_gate(enabled: bool, fetched: Result<f64, &str>) -> Option<f64> {
    if !enabled {
        return None;
    }
    fetched.ok()
}

/// Decode a base58 string (Bitcoin alphabet) into bytes. Rejects any
/// character outside the alphabet and yields the canonical byte form with
/// leading-zero `'1'`s preserved as leading zero bytes.
pub fn base58_decode(s: &str) -> Result<Vec<u8>, String> {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let mut bytes: Vec<u8> = Vec::with_capacity(64);
    for c in s.bytes() {
        let Some(idx) = ALPHABET.iter().position(|&a| a == c) else {
            return Err(format!("invalid base58 character: {:?}", c as char));
        };
        let mut carry = idx as u32;
        for b in bytes.iter_mut() {
            carry += (*b as u32) * 58;
            *b = (carry & 0xff) as u8;
            carry >>= 8;
        }
        while carry > 0 {
            bytes.push((carry & 0xff) as u8);
            carry >>= 8;
        }
    }
    let leading_zeros = s.bytes().take_while(|&b| b == b'1').count();
    bytes.reverse();
    let mut out = vec![0u8; leading_zeros];
    out.extend_from_slice(&bytes);
    Ok(out)
}

/// Encode bytes as base58 with leading zero bytes mapped to `'1'`.
pub fn base58_encode(bytes: &[u8]) -> String {
    const ALPHABET: &[u8] = b"123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
    let leading_zeros = bytes.iter().take_while(|&&b| b == 0).count();
    let mut digits: Vec<u8> = Vec::new();
    for &byte in &bytes[leading_zeros..] {
        let mut carry = byte as u32;
        for d in digits.iter_mut() {
            carry += (*d as u32) << 8;
            *d = (carry % 58) as u8;
            carry /= 58;
        }
        while carry > 0 {
            digits.push((carry % 58) as u8);
            carry /= 58;
        }
    }
    let mut out = String::with_capacity(leading_zeros + digits.len());
    for _ in 0..leading_zeros {
        out.push('1');
    }
    for d in digits.iter().rev() {
        out.push(ALPHABET[*d as usize] as char);
    }
    out
}

/// Shared process-wide blocking HTTP client (BR26).
///
/// One `reqwest::blocking::Client` keeps the connection pool, keep-alive and
/// TLS sessions alive across every RPC / Data API / Gecko / Jupiter / System
/// One request instead of paying a fresh TLS handshake per call. Built with
/// reqwest's `gzip`, `brotli` and `zstd` features enabled, so requests
/// automatically negotiate `Accept-Encoding: gzip, br, zstd` and decompress
/// response bodies transparently. Per-call timeouts ride `RequestBuilder::timeout`.
pub fn shared_http_client() -> Result<&'static reqwest::blocking::Client, String> {
    static CLIENT: OnceLock<Result<reqwest::blocking::Client, String>> = OnceLock::new();
    crate::install_ring_provider();
    let entry = CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .pool_max_idle_per_host(8)
            .build()
            .map_err(|e| format!("client build: {e}"))
    });
    entry.as_ref().map_err(|e| e.clone())
}

/// Lean subprocess bridge: shells the `prism-kernels` CLI (compiled from
/// `native/lean/Main.lean` against `PrismFormal/Kernels.lean`), so the
/// binary needs no on-disk kernel sources at runtime. Mirrors
/// `bench/lean-parity-harness.ts`: spawn with kernel name + argv args,
/// parse stdout. Every entry point fails OPEN (`Err`/timeout collapses to
/// `None` at the call site) — a missing or slow kernels binary must never
/// block a tick.
mod lean {
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::sync::Mutex;
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
    /// Process-wide failure circuit breaker cooldown after a hung probe.
    const BREAKER_COOLDOWN: Duration = Duration::from_secs(60);
    static BREAKER_OPEN_UNTIL_MS: AtomicU64 = AtomicU64::new(0);
    static PROBE_LOCK: Mutex<()> = Mutex::new(());

    fn epoch_ms() -> u64 {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0)
    }

    fn breaker_open() -> bool {
        epoch_ms() < BREAKER_OPEN_UNTIL_MS.load(Ordering::Relaxed)
    }

    fn trip_breaker() {
        let until = epoch_ms().saturating_add(BREAKER_COOLDOWN.as_millis() as u64);
        BREAKER_OPEN_UNTIL_MS.store(until, Ordering::Relaxed);
    }

    #[cfg(test)]
    fn reset_breaker_for_test() {
        BREAKER_OPEN_UNTIL_MS.store(0, Ordering::Relaxed);
    }

    /// Run one kernel probe against the `prism-kernels` binary, bounded by
    /// `timeout`. On timeout the child is killed AND reaped synchronously (no
    /// zombies, no leaked threads) and the process-wide breaker trips so the
    /// rest of this tick's probes fail open immediately. The child env is
    /// scrubbed to PATH/HOME only so `.env` secrets (HELIUS_API_KEY,
    /// JUPITER_API_KEY, CLOUDFLARE_API_TOKEN, ...) never reach a subprocess.
    fn run_kernel_locked(
        lean_bin: &str,
        kernel: &str,
        args: &[&str],
        timeout: Duration,
    ) -> Result<String, String> {
        if breaker_open() {
            return Err("kernels probe circuit breaker open (cooldown)".to_string());
        }
        let mut cmd = Command::new(lean_bin);
        cmd.arg(kernel)
            .args(args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(path) = std::env::var_os("PATH") {
            cmd.env("PATH", path);
        }
        if let Some(home) = std::env::var_os("HOME") {
            cmd.env("HOME", home);
        }
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("spawn {}: {e}", crate::redact_url(lean_bin)))?;
        let deadline = Instant::now() + timeout;
        loop {
            match child.try_wait() {
                Ok(Some(_)) => break,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let _ = child.wait();
                        trip_breaker();
                        return Err(format!("kernels probe exceeded {timeout:?}"));
                    }
                    std::thread::sleep(Duration::from_millis(2));
                }
                Err(e) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("kernels wait failed: {e}"));
                }
            }
        }
        let out = child
            .wait_with_output()
            .map_err(|e| format!("kernels wait failed: {e}"))?;
        if out.status.success() {
            String::from_utf8(out.stdout)
                .map(|s| s.trim().to_string())
                .map_err(|e| format!("non-utf8 kernels output: {e}"))
        } else {
            Err(format!(
                "prism-kernels exited {:?}: {}",
                out.status.code(),
                String::from_utf8_lossy(&out.stderr)
            ))
        }
    }

    /// Serialize probes + breaker state so concurrent test/host callers see a
    /// consistent process-wide breaker.
    fn run_kernel(lean_bin: &str, kernel: &str, args: &[&str]) -> Result<String, String> {
        let _guard = PROBE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        run_kernel_locked(lean_bin, kernel, args, PROBE_TIMEOUT)
    }

    /// Run a Nat-valued kernel, e.g. `clamp_thr` with `["1392", "30", "300"]`.
    fn run_nat(lean_bin: &str, kernel: &str, args: &[&str]) -> Result<u64, String> {
        let out = run_kernel(lean_bin, kernel, args)?;
        out.parse::<u64>()
            .map_err(|_| format!("unparseable kernels Nat output: {out:?}"))
    }

    /// Run a Bool-valued kernel, e.g. `fee_exit_fires` with `["true", "true", "40"]`.
    fn run_bool(lean_bin: &str, kernel: &str, args: &[&str]) -> Result<bool, String> {
        match run_kernel(lean_bin, kernel, args)?.as_str() {
            "true" => Ok(true),
            "false" => Ok(false),
            other => Err(format!("unparseable kernels Bool output: {other:?}")),
        }
    }

    fn bool_arg(b: bool) -> &'static str {
        if b {
            "true"
        } else {
            "false"
        }
    }

    /// SHADOW-only: does the proven `K.drift_rejects` kernel say the
    /// [drift-gate] rejects a normal-lane ENTER at this drift? Mirrors
    /// `engine/strategy-service.ts` `driftGateRejected` (strict `<`; at-floor
    /// enters) + `engine/program.ts` `driftHardFloorReason` (normal lane only;
    /// runner/launch exempt at call site). Sign/magnitude split keeps Nat
    /// total: `neg=true, mag=m` means -m bins. `None` on any failure or
    /// non-finite/overflowing input; never acted on by this host.
    pub fn drift_rejects(lean_bin: &str, net_drift_bins: f64, floor_bins: f64) -> Option<bool> {
        if !net_drift_bins.is_finite() || !floor_bins.is_finite() {
            return None;
        }
        // TS floors are integers (default -8); round to whole bins so the
        // shadow matches the compared values exactly.
        let drift = net_drift_bins.round();
        let floor = floor_bins.round();
        let neg = drift < 0.0;
        let mag = drift.abs().clamp(0.0, u64::MAX as f64) as u64;
        let floor_mag = floor.abs().clamp(0.0, u64::MAX as f64) as u64;
        let mag_s = mag.to_string();
        let floor_s = floor_mag.to_string();
        match run_bool(
            lean_bin,
            "drift_rejects",
            &[bool_arg(neg), &mag_s, &floor_s],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean drift_rejects unavailable: {e}");
                None
            }
        }
    }

    /// Clamp an evolved `min_fee_il_ratio` into `[0.3, 3.0]` via the proven
    /// `K.clamp_thr` kernel (`native/lean/PrismFormal/Kernels.lean`; LAWS `band_runaway` /
    /// `band_cap_twenty` / `band_floor` / `band_passthrough`). Fixed-point
    /// x100 mapping matches `bench/lean-parity-harness.ts`. `None` on any
    /// failure — callers fall back to the host's own `clamp_fee_il`.
    pub fn clamp_fee_il(lean_bin: &str, ratio: f64) -> Option<f64> {
        if !ratio.is_finite() {
            return None;
        }
        let nat = (ratio * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        let lo = (super::FEE_IL_MIN * 100.0).round() as u64;
        let hi = (super::FEE_IL_MAX * 100.0).round() as u64;
        match run_nat(
            lean_bin,
            "clamp_thr",
            &[&nat.to_string(), &lo.to_string(), &hi.to_string()],
        ) {
            Ok(n) => Some(n as f64 / 100.0),
            Err(e) => {
                eprintln!("[prismd] lean clamp_fee_il unavailable, using native clamp: {e}");
                None
            }
        }
    }

    /// SHADOW-only: one full `K.evolve_thr` leg (lift target → nudge → band
    /// pin). Mirrors `engine/strategy-service.ts` `evolveThresholds` for a
    /// single threshold leg. `up` = lift direction, `lnum/lden` = lift
    /// fraction, `lo/hi` = absolute band. `None` on any failure or
    /// non-finite input; never acted on by this host.
    #[allow(clippy::too_many_arguments)]
    pub fn evolve_thr(
        lean_bin: &str,
        current: f64,
        up: bool,
        lift_num: f64,
        lift_den: f64,
        max_change_pct: f64,
        lo: f64,
        hi: f64,
    ) -> Option<f64> {
        for v in [current, lift_num, lift_den, max_change_pct, lo, hi] {
            if !v.is_finite() {
                return None;
            }
        }
        if lift_den == 0.0 {
            return None;
        }
        let nat = |v: f64| (v * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        let cur_s = nat(current).to_string();
        let ln_s = nat(lift_num).to_string();
        let ld_s = nat(lift_den).to_string();
        let mc_s = nat(max_change_pct).to_string();
        let lo_s = nat(lo).to_string();
        let hi_s = nat(hi).to_string();
        match run_nat(
            lean_bin,
            "evolve_thr",
            &[
                &cur_s,
                bool_arg(up),
                &ln_s,
                &ld_s,
                &mc_s,
                "100",
                &lo_s,
                &hi_s,
            ],
        ) {
            Ok(n) => Some(n as f64 / 100.0),
            Err(e) => {
                eprintln!("[prismd] lean evolve_thr unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: `K.fee_known` — datapi-only measured flag. Mirrors
    /// `computeMetrics` `feeIlRatioKnown: pool.statsSource === "datapi"`.
    /// Pure bool passthrough; the kernel call proves the wiring, the value
    /// is the host's own comparison. `None` only when prism-kernels is unavailable.
    pub fn fee_known(lean_bin: &str, datapi: bool) -> Option<bool> {
        match run_bool(lean_bin, "fee_known", &[bool_arg(datapi)]) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean fee_known unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does the proven `K.fee_exit_fires` kernel say the fee/IL
    /// EXIT gate fires for this `(known, mature, ratio)` triple? Mirrors the
    /// core predicate in `engine/program.ts` `checkFeeIlExit` (fee_il_ratio <
    /// 0.5, `feeIlRatioKnown`, position age >= `MIN_YIELD_EXIT_AGE_MS`) —
    /// NOT its hold-bias override, which stays TS-only. `None` on any
    /// failure or non-finite `ratio`; never acted on by this host.
    pub fn fee_exit_fires(lean_bin: &str, known: bool, mature: bool, ratio: f64) -> Option<bool> {
        if !ratio.is_finite() {
            return None;
        }
        let nat = (ratio * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        match run_bool(
            lean_bin,
            "fee_exit_fires",
            &[bool_arg(known), bool_arg(mature), &nat.to_string()],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean fee_exit_fires unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does the proven `K.enter_blocked` kernel say the
    /// [fee-il-gate] hard ENTER floor blocks this pool? Mirrors
    /// `engine/program.ts` `feeIlHardFloorReason` (program.ts:4695-4705):
    /// blocks iff IL protection on AND ratio known (datapi-only) AND
    /// ratio < evolved/banded floor. Observational only — this host does
    /// not admit candidates yet.
    pub fn enter_blocked(
        lean_bin: &str,
        il_on: bool,
        known: bool,
        ratio: f64,
        floor: f64,
    ) -> Option<bool> {
        if !ratio.is_finite() || !floor.is_finite() {
            return None;
        }
        let r = (ratio * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        let f = (floor * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        match run_bool(
            lean_bin,
            "enter_blocked",
            &[
                bool_arg(il_on),
                bool_arg(known),
                &r.to_string(),
                &f.to_string(),
            ],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean enter_blocked unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does the proven `K.capital_exit` kernel fire on this
    /// danger signal? Mirrors the economics-free half of
    /// `engine/position-loss-cap.ts` `isPositionLossCapBreached` (mark PnL ≤
    /// -(deposited × floorPct)): the host computes `danger` natively from the
    /// ledger (deposited/current/claimed, floorPct = min(maxLossPct,1)), the
    /// kernel proves confidence can never veto it (LAWS `capital_exit_free` /
    /// `capital_exit_quiet`). Observational only — never acted on.
    pub fn capital_exit(lean_bin: &str, danger: bool, confidence: f64) -> Option<bool> {
        if !confidence.is_finite() {
            return None;
        }
        let conf = (confidence * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        match run_bool(
            lean_bin,
            "capital_exit",
            &[bool_arg(danger), &conf.to_string()],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean capital_exit unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does `K.ta_exhausted` say the TA-exhaustion confluence
    /// fires for this `(rsi_overbought, above_bb_upper, macd_first_green)`
    /// triple? Mirrors the TA-exhaustion spec (`engine/ta-exhaustion.ts`
    /// target): RSI(2) overbought AND (close above BB-upper OR first
    /// MACD-green histogram). The TS side computes the three bools from
    /// `pool_snapshots.current_price` history; this wrapper takes them
    /// precomputed, so no F32 indicator math enters the host either. `None`
    /// only when prism-kernels is unavailable; never acted on. Proven by
    /// `Laws.lean` (`ta_overbought_fires` / `ta_single_signal_quiet` /
    /// `ta_cold_start_quiet`) and wired into the per-tick TA vote shadow.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn ta_exhausted(
        lean_bin: &str,
        rsi_overbought: bool,
        above_bb_upper: bool,
        macd_first_green: bool,
    ) -> Option<bool> {
        match run_bool(
            lean_bin,
            "ta_exhausted",
            &[
                bool_arg(rsi_overbought),
                bool_arg(above_bb_upper),
                bool_arg(macd_first_green),
            ],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean ta_exhausted unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does the proven `K.accrual_allowed` kernel say paper
    /// notional-fee accrual is allowed for this `(paper, onchain, datapi)`
    /// triple? Mirrors `engine/program.ts`'s `accruePaperPositionFees` guard
    /// (`config.paperTrading && pos.positionPubKey == null && pool.statsSource
    /// === "datapi"`, program.ts:10197-10202). Observational only — this host
    /// does not accrue or write anything.
    pub fn accrual_allowed(
        lean_bin: &str,
        paper: bool,
        onchain: bool,
        datapi: bool,
    ) -> Option<bool> {
        match run_bool(
            lean_bin,
            "accrual_allowed",
            &[bool_arg(paper), bool_arg(onchain), bool_arg(datapi)],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean accrual_allowed unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: what does `K.exit_order` pick for this `(tp_hit, ta_hit,
    /// loss_hit)` triple? Mirrors the `decidePositionExit` chain shape
    /// (TP-ladder → TA-exhaustion → loss-side → hold/scale-in,
    /// program.ts:10959-10970): 1n TP, 2n TA, 3n loss, 0n none. Takes branch
    /// verdicts precomputed — pure precedence, never wired into
    /// `checkDeterministicExits` (soak-untouched). DRY-RUN wired per-tick
    /// with tp stubbed false, the real TA vote, and stored loss legs (see
    /// tick); full wiring waits on the TP ladder verdict.
    pub fn exit_order(lean_bin: &str, tp_hit: bool, ta_hit: bool, loss_hit: bool) -> Option<u64> {
        match run_nat(
            lean_bin,
            "exit_order",
            &[bool_arg(tp_hit), bool_arg(ta_hit), bool_arg(loss_hit)],
        ) {
            Ok(n) => Some(n),
            Err(e) => {
                eprintln!("[prismd] lean exit_order unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does `K.loss_magnitude_fires` say the loss-cap class fires
    /// for this mark-PnL projection? Native twin of
    /// `engine/position-loss-cap.ts` `isPositionLossCapBreached` (mark PnL
    /// = current + fees + rewards − deposited ≤ -(deposited × min(pct,1))) —
    /// the SAME predicate `loss_cap_danger` computes natively; the kernel is
    /// the proven COMPARISON (at-or-below direction) both the live cap and the
    /// tighter-cap probe consult, with the direction pinned by law instead of
    /// by two Rust call sites. The floor magnitude is computed HERE in native
    /// f64 (deposited × min(pct,1)) — the host keeps f64 dollars, the kernel
    /// owns the comparison, not the arithmetic. USD legs → Nat cents (×100,
    /// round); `pnl_neg` projects `pnl < 0` (magnitude = |pnl|). `None` on
    /// non-finite/negative-floor legs (caller fail-open: the native
    /// `loss_cap_danger` still votes). Observational only — never acted on.
    pub fn loss_magnitude_fires(
        lean_bin: &str,
        pnl_usd: Option<f64>,
        deposited_usd: Option<f64>,
        max_loss_pct: f64,
    ) -> Option<bool> {
        let (pnl, dep) = (pnl_usd?, deposited_usd?);
        if !pnl.is_finite() || !dep.is_finite() || !max_loss_pct.is_finite() {
            return None;
        }
        // Floor computed natively in host f64 dollars. The kernel owns the proven
        // COMPARISON (at-or-below); arithmetic stays native f64 like
        // `loss_cap_danger` (position-loss-cap.ts:22-40).
        let floor_usd = dep * max_loss_pct.min(1.0);
        if !floor_usd.is_finite() || floor_usd < 0.0 {
            return None;
        }
        let neg = pnl < 0.0;
        let mag = (pnl.abs() * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        let floor_cents = (floor_usd * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        match run_bool(
            lean_bin,
            "loss_magnitude_fires",
            &[bool_arg(neg), &mag.to_string(), &floor_cents.to_string()],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean loss_magnitude_fires unavailable: {e}");
                None
            }
        }
    }

    /// SHADOW-only: does `K.dust_exit_fires` say the dust-cleanup arm fires?
    /// Mirrors `engine/program.ts` `isDustExit` (program.ts:4384-4386):
    /// threshold > 0 AND real mark STRICTLY below it. `floor_on` projects
    /// `dustExitUsd > 0` (TS `(dustExitUsd ?? 0) > 0`), so a disabled floor
    /// can never fire even with a $0 mark. `None` on non-finite legs
    /// (caller fail-open: dust never blocks). Observational only.
    pub fn dust_exit_fires(
        lean_bin: &str,
        floor_on: bool,
        mark_usd: Option<f64>,
        floor_usd: Option<f64>,
    ) -> Option<bool> {
        let (mark, floor) = (mark_usd?, floor_usd?);
        if !mark.is_finite() || !floor.is_finite() {
            return None;
        }
        let mark_cents = (mark * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        let floor_cents = (floor * 100.0).round().clamp(0.0, u64::MAX as f64) as u64;
        match run_bool(
            lean_bin,
            "dust_exit_fires",
            &[
                bool_arg(floor_on),
                &mark_cents.to_string(),
                &floor_cents.to_string(),
            ],
        ) {
            Ok(b) => Some(b),
            Err(e) => {
                eprintln!("[prismd] lean dust_exit_fires unavailable: {e}");
                None
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[cfg(unix)]
        #[test]
        fn timeout_kills_reaps_and_trips_fail_open_breaker() {
            use std::os::unix::fs::PermissionsExt;
            let unique = format!("{}-{}", std::process::id(), epoch_ms());
            let dir = std::env::temp_dir().join(format!("prismd-lean-timeout-{unique}"));
            std::fs::create_dir_all(&dir).expect("create scratch dir");
            let pidfile = dir.join("pid");
            let script = dir.join("hang.sh");
            // exec keeps one PID so kill targets the sleeping process itself.
            let body = format!(
                "#!/bin/sh\necho $$ > '{}'\nexec sleep 30\n",
                pidfile.display()
            );
            std::fs::write(&script, body).expect("write hanging stub");
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("chmod stub");
            let script_str = script.to_str().expect("utf8 path").to_string();

            let _guard = PROBE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
            reset_breaker_for_test();
            let start = Instant::now();
            let first = run_kernel_locked(&script_str, "any", &[], Duration::from_millis(1200));
            let err = first.expect_err("hanging probe must time out");
            assert!(err.contains("exceeded"), "{err}");
            assert!(
                start.elapsed() < Duration::from_secs(3),
                "timeout must be prompt"
            );
            assert!(breaker_open(), "timeout must trip the breaker");

            let second_start = Instant::now();
            let second = run_kernel_locked(&script_str, "any", &[], Duration::from_millis(1200));
            assert!(second.unwrap_err().contains("circuit breaker"));
            assert!(
                second_start.elapsed() < Duration::from_millis(200),
                "open breaker must fail open immediately"
            );

            let pid = std::fs::read_to_string(&pidfile)
                .expect("stub wrote pid")
                .trim()
                .to_string();
            let alive = Command::new("kill")
                .args(["-0", &pid])
                .status()
                .map(|s| s.success())
                .unwrap_or(false);
            assert!(!alive, "child pid {pid} must be killed and reaped");
            reset_breaker_for_test();
            drop(_guard);
            let _ = std::fs::remove_dir_all(&dir);
        }

        #[cfg(unix)]
        #[test]
        fn child_env_is_scrubbed_of_secrets() {
            use std::os::unix::fs::PermissionsExt;
            let unique = format!("{}-{}", std::process::id(), epoch_ms());
            let dir = std::env::temp_dir().join(format!("prismd-lean-env-{unique}"));
            std::fs::create_dir_all(&dir).expect("create scratch dir");
            let script = dir.join("env.sh");
            let body = "#!/bin/sh\nif [ -n \"$HELIUS_API_KEY$CLOUDFLARE_API_TOKEN$JUPITER_API_KEY$PRISM_ENV_SCRUB_TEST\" ]; then echo leak; exit 1; fi\necho clean\n";
            std::fs::write(&script, body).expect("write env stub");
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755))
                .expect("chmod stub");
            let script_str = script.to_str().expect("utf8 path").to_string();

            let previous = std::env::var_os("PRISM_ENV_SCRUB_TEST");
            // SAFETY: guarded by PROBE_LOCK; only this test sets/restores it.
            unsafe { std::env::set_var("PRISM_ENV_SCRUB_TEST", "topsecret-value") };
            let result = {
                let _guard = PROBE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
                reset_breaker_for_test();
                run_kernel_locked(&script_str, "any", &[], Duration::from_secs(2))
            };
            match previous {
                // SAFETY: same lock / restore inside the same test.
                Some(value) => unsafe { std::env::set_var("PRISM_ENV_SCRUB_TEST", value) },
                None => unsafe { std::env::remove_var("PRISM_ENV_SCRUB_TEST") },
            }
            assert_eq!(result.expect("stub runs"), "clean");
            let _ = std::fs::remove_dir_all(&dir);
        }
    }
}

/// Env-driven host config. Names mirror `engine/config-service.ts`
/// (TS stays authoritative):
/// - `SCAN_INTERVAL_MS`: default 600_000, fail-closed outside [10_000, 3_600_000].
/// - `SQLITE_DB_PATH` (canonical; legacy `SQLITE_PATH` fallback): default `prism.db`.
/// - `PAPER_PORTFOLIO_USD`: default 10_000, fail-closed below 1.
/// - `HELIUS_API_KEY`, `CLOUDFLARE_ACCOUNT_ID`, `CLOUDFLARE_API_TOKEN`,
///   `SYSTEMONE_TIMEOUT_MS`: passthrough only — read from env, never logged;
///   startup reports set/unset at most. The System One endpoint is derived
///   from `CLOUDFLARE_ACCOUNT_ID` (Cloudflare Clef-2 Workers AI REST).
/// - `SYSTEMONE_ENABLED`, `LEAN_BIN` (default `prism-kernels`): as before.
///
/// Absent = documented default; present-but-garbage = `Err` (fail-closed:
/// `main` exits non-zero rather than shadowing with a guessed value).
mod config {
    use std::env;

    pub const SCAN_INTERVAL_DEFAULT_MS: u64 = 600_000;
    pub const SCAN_INTERVAL_MIN_MS: u64 = 10_000;
    pub const SCAN_INTERVAL_MAX_MS: u64 = 3_600_000;
    /// Mirrors engine/config-service.ts validatedNumber("AGENT_HTTP_PORT", 0, 0, 65535).
    /// 0 = disabled (matches TS `if (port === 0) return`).
    pub const AGENT_HTTP_PORT_DEFAULT: u16 = 0;
    pub const AGENT_HTTP_PORT_MAX: u32 = 65_535;
    pub const PAPER_PORTFOLIO_DEFAULT_USD: f64 = 10_000.0;
    pub const PAPER_PORTFOLIO_MIN_USD: f64 = 1.0;
    pub const SQLITE_DEFAULT_PATH: &str = "prism.db";
    /// Mirrors engine/config-service.ts validatedNumber("VOLATILITY_LOOKBACK_SNAPSHOTS", 3, 12).
    pub const VOLATILITY_LOOKBACK_DEFAULT: i64 = 12;
    pub const VOLATILITY_LOOKBACK_MIN: i64 = 3;
    /// Mirrors engine/config-service.ts validatedNumber("VOLATILITY_EXIT_STDDEV", 0, 5).
    pub const VOLATILITY_EXIT_DEFAULT_STDDEV: f64 = 5.0;
    pub const VOLATILITY_EXIT_MIN_STDDEV: f64 = 0.0;
    /// Mirrors engine/config-service.ts validatedNumber("OOR_RECOVERY_LOOKBACK_CYCLES", 3, 10).
    pub const OOR_RECOVERY_LOOKBACK_DEFAULT: i64 = 10;
    pub const OOR_RECOVERY_LOOKBACK_MIN: i64 = 3;
    /// Mirrors engine/config-service.ts validatedNumber("OOR_RECOVERY_HOLD_THRESHOLD", 0, 0.6)
    /// + validatedNumber("OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD", 0, 0.2).
    ///   TS clamps out-of-band to min with a warn; host fails closed on
    ///   garbage/non-finite (absent -> fallback).
    /// + validatedNumber("COMPOUND_GAS_BUFFER_USD", 0, 0.05) — same clamp shape.
    ///
    /// PARKED with `compound_approved` (no tick call — needs per-claim leg).
    #[cfg_attr(not(test), allow(dead_code))]
    pub const MIN_COMPOUND_FEES_DEFAULT_USD: f64 = 0.5;
    #[cfg_attr(not(test), allow(dead_code))]
    pub const MIN_COMPOUND_FEES_MIN_USD: f64 = 0.0;
    #[cfg_attr(not(test), allow(dead_code))]
    pub const COMPOUND_GAS_BUFFER_DEFAULT_USD: f64 = 0.05;
    #[cfg_attr(not(test), allow(dead_code))]
    pub const COMPOUND_GAS_BUFFER_MIN_USD: f64 = 0.0;
    pub const OOR_RECOVERY_HOLD_DEFAULT: f64 = 0.6;
    pub const OOR_RECOVERY_HOLD_MIN: f64 = 0.0;
    pub const OOR_RECOVERY_FORCE_DEFAULT: f64 = 0.2;
    pub const OOR_RECOVERY_FORCE_MIN: f64 = 0.0;
    /// + validatedNumber("OOR_GRACE_PERIOD_CYCLES", 0, 3)
    /// + validatedNumber("PAPER_VALIDATION_MIN_DAYS", 0, 7).
    ///   TS clamps out-of-band to min with a warn; host fails closed on
    ///   garbage/non-finite (absent -> fallback).
    pub const MIN_REBALANCE_INTERVAL_DEFAULT_MS: i64 = 86_400_000;
    pub const MIN_REBALANCE_INTERVAL_MIN_MS: i64 = 0;
    pub const OOR_GRACE_PERIOD_DEFAULT_CYCLES: i64 = 3;
    pub const OOR_GRACE_PERIOD_MIN_CYCLES: i64 = 0;
    pub const PAPER_VALIDATION_MIN_DAYS_DEFAULT: f64 = 7.0;
    pub const PAPER_VALIDATION_MIN_DAYS_MIN: f64 = 0.0;
    /// Mirrors engine/config-service.ts validatedNumber("MAX_REBALANCE_RANGE_BINS", 1, 200, 200).
    /// Proposed-rebalance width cap (TS default = max = 200; min 1).
    pub const MAX_REBALANCE_RANGE_DEFAULT_BINS: i64 = 200;
    pub const MAX_REBALANCE_RANGE_MIN_BINS: i64 = 1;
    pub const MAX_REBALANCE_RANGE_MAX_BINS: i64 = 200;
    /// Mirrors engine/config-service.ts validatedNumber("STOP_LOSS_PCT", 0, 0.15).
    /// HOLD/REBALANCE drawdown veto (TS default 0.15; exact comparison has no
    /// disabled arm — pct 0 vetoes any loss).
    pub const STOP_LOSS_DEFAULT_PCT: f64 = 0.15;
    pub const STOP_LOSS_MIN_PCT: f64 = 0.0;
    /// Mirrors engine/config-service.ts validatedNumber("REBALANCE_GAS_COST_SOL", 0, 0.00003)
    /// + validatedNumber("SOL_PRICE_USD", 0, 150, 10_000)
    /// + validatedNumber("GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD", 0, 3).
    ///   TS clamps below-min to min and above-max to max with a warn (absent ->
    ///   fallback); the host fails closed on garbage/non-finite instead.
    pub const REBALANCE_GAS_COST_DEFAULT_SOL: f64 = 0.00003;
    pub const REBALANCE_GAS_COST_MIN_SOL: f64 = 0.0;
    pub const SOL_PRICE_DEFAULT_USD: f64 = 150.0;
    pub const SOL_PRICE_MIN_USD: f64 = 0.0;
    pub const SOL_PRICE_MAX_USD: f64 = 10_000.0;
    /// Mirrors `PUBLIC_SOLANA_RPC_URL` (config-service.ts:42) — the fallback
    /// when `SOLANA_RPC_URL` is absent. Live mode should set Helius.
    pub const PUBLIC_SOLANA_RPC_URL: &str = "https://api.mainnet-beta.solana.com";
    pub const GAS_AWARE_MIN_DAYS_DEFAULT: f64 = 3.0;
    pub const GAS_AWARE_MIN_DAYS_MIN: f64 = 0.0;
    /// Mirrors engine/config-service.ts validatedNumber("MAX_POSITION_LOSS_PCT", 0, 0.35, 1).
    /// NOTE: TS clamps to [0,1] with a warn and disables at ≤0; the host fails
    /// closed on garbage/non-finite instead (absent -> 0.35, same fallback).
    pub const MAX_POSITION_LOSS_DEFAULT_PCT: f64 = 0.35;
    pub const MAX_POSITION_LOSS_MAX_PCT: f64 = 1.0;
    /// Mirrors engine/config-service.ts validatedNumber("IL_DOMINANCE_EXIT_FACTOR", 1, 2)
    /// + validatedNumber("IL_DOMINANCE_MIN_USD", 0, 5). TS has no max arm (open
    ///   range above min); the host matches (min-only, fail-closed garbage).
    pub const IL_DOMINANCE_EXIT_FACTOR_DEFAULT: f64 = 2.0;
    pub const IL_DOMINANCE_EXIT_FACTOR_MIN: f64 = 1.0;
    pub const IL_DOMINANCE_MIN_DEFAULT_USD: f64 = 5.0;
    pub const IL_DOMINANCE_MIN_MIN_USD: f64 = 0.0;
    /// Mirrors engine/config-service.ts validatedNumber("DUST_EXIT_USD", 0, 5).
    /// Dust-cleanup EXIT arm (program.ts:4384-4386): real mark STRICTLY below
    /// the threshold and the threshold itself > 0. 0 disables (TS `(x ?? 0) > 0`).
    pub const DUST_EXIT_DEFAULT_USD: f64 = 5.0;
    pub const DUST_EXIT_MIN_USD: f64 = 0.0;
    /// Mirrors validatedNumber("EVOLUTION_INTERVAL", 1, 5, 100) — min closed
    /// outcomes before the evolution shadow consults (TS tryEvolveThresholds
    /// returns early below interval; program.ts:6032-6042).
    pub const EVOLUTION_INTERVAL_DEFAULT: i64 = 5;
    pub const EVOLUTION_INTERVAL_MIN: i64 = 1;
    /// Mirrors validatedNumber("EVOLUTION_MAX_CHANGE_PCT", 0.01, 0.2, 1.0) —
    /// the ±nudge cap per round (TS default 0.2).
    pub const EVOLUTION_MAX_CHANGE_DEFAULT_PCT: f64 = 0.2;
    pub const EVOLUTION_MAX_CHANGE_MIN_PCT: f64 = 0.01;
    pub const EVOLUTION_MAX_CHANGE_MAX_PCT: f64 = 1.0;
    /// Mirrors engine/config-service.ts validatedNumber("MAX_OPEN_POSITIONS", 1, 3).
    /// Portfolio-wide concurrent-position cap (TS default 3; soak unit runs 8).
    pub const MAX_OPEN_POSITIONS_DEFAULT: i64 = 3;
    pub const MAX_OPEN_POSITIONS_MIN: i64 = 1;
    /// Mirrors engine/config-service.ts validatedNumber("MAX_POSITIONS_PER_POOL", 1, 2).
    /// Per-pool concurrent-position cap (TS default 2; legacy single-position = 1).
    pub const MAX_POSITIONS_PER_POOL_DEFAULT: i64 = 2;
    pub const MAX_POSITIONS_PER_POOL_MIN: i64 = 1;
    /// Mirrors engine/config-service.ts REALIZED_PNL_HALT_* — the anti-bleed
    /// breaker: while trailing realized PnL over the last `window` closed
    /// positions nets below `threshold`, pause new ENTERs (EXIT/REBALANCE
    /// stay free). Enabled flag defaults false (fail-open: halt never fires
    /// unless explicitly armed).
    pub const REALIZED_PNL_HALT_WINDOW_DEFAULT: i64 = 100;
    pub const REALIZED_PNL_HALT_WINDOW_MIN: i64 = 1;
    pub const REALIZED_PNL_HALT_THRESHOLD_DEFAULT_USD: f64 = -20.0;
    /// Mirrors engine/config-service.ts POOL_PNL_KILL_SWITCH_* — the
    /// pool-local breaker: trailing realized PnL over the newest
    /// `min_closed` known closes on ONE pool below `threshold_usd` arms
    /// a per-pool ENTER cooldown (default 48h). Enabled flag defaults
    /// false (fail-open: never trips unless explicitly armed).
    pub const POOL_PNL_KILL_SWITCH_MIN_CLOSED_DEFAULT: i64 = 10;
    pub const POOL_PNL_KILL_SWITCH_MIN_CLOSED_MIN: i64 = 1;
    pub const POOL_PNL_KILL_SWITCH_THRESHOLD_DEFAULT_USD: f64 = -15.0;
    pub const POOL_PNL_KILL_SWITCH_COOLDOWN_DEFAULT_MS: i64 = 172_800_000;
    pub const POOL_PNL_KILL_SWITCH_COOLDOWN_MIN_MS: i64 = 1;
    pub const POOL_PNL_KILL_SWITCH_COOLDOWN_MAX_MS: i64 = 2_592_000_000;
    /// AX-X consecutive-loss breaker (TS validatedNumber max 100, default 0 =
    /// off): after N consecutive priced losing closes on one pool, the same
    /// persisted cooldown arms. Its cooldown defaults to the resolved
    /// trailing-sum cooldown in both TS and the shadow.
    pub const POOL_PNL_KILL_SWITCH_MAX_CONSEC_DEFAULT: i64 = 0;
    pub const POOL_PNL_KILL_SWITCH_MAX_CONSEC_MAX: i64 = 100;
    /// Mirrors engine/config-service.ts validatedNumber("MAX_PER_POOL_ALLOCATION_PCT", 0, 0.4, 1.0).
    /// Per-pool portfolio-share cap: aggregate currentValueUsd on one pool
    /// may not exceed this fraction of the portfolio (TS default 0.4).
    pub const MAX_PER_POOL_ALLOCATION_DEFAULT_PCT: f64 = 0.4;
    pub const MAX_PER_POOL_ALLOCATION_MIN_PCT: f64 = 0.0;
    pub const MAX_PER_POOL_ALLOCATION_MAX_PCT: f64 = 1.0;
    /// Mirrors engine/config-service.ts validatedNumber("MAX_ENTRY_SIZE_USD", ENTRY_SIZE_FLOOR_USD, ENTRY_SIZE_CAP_USD).
    /// Hard USD ceiling per conservative entry (TS default 500, floor 10).
    pub const MAX_ENTRY_SIZE_DEFAULT_USD: f64 = 500.0;
    pub const MAX_ENTRY_SIZE_MIN_USD: f64 = 10.0;
    /// Mirrors engine/config-service.ts validatedNumber("MIN_FEE_IL_RATIO", 0, 1.2, 10).
    /// NOTE: validatedNumber CLAMPS out-of-band values to [min,max] with a
    /// warn (absent/unparseable -> fallback); the host's numeric parsers
    /// fail-closed instead, so garbage MIN_FEE_IL_RATIO exits 2 rather than
    /// shadowing against a guessed floor. Direction is the same: absent=1.2.
    pub const MIN_FEE_IL_RATIO_DEFAULT: f64 = 1.2;
    pub const MIN_FEE_IL_RATIO_MIN: f64 = 0.0;
    pub const MIN_FEE_IL_RATIO_MAX: f64 = 10.0;
    /// Mirrors engine/config-service.ts:1308 validatedNumber("VOLUME_AUTH_THRESHOLD", 0, 0.7, 1) — the
    /// config-seed fallback for the auth evolution leg.
    pub const VOLUME_AUTH_DEFAULT: f64 = 0.7;
    pub const VOLUME_AUTH_MIN: f64 = 0.0;
    pub const VOLUME_AUTH_MAX: f64 = 1.0;
    /// Mirrors engine/config-service.ts:1317 validatedNumber("MIN_BIN_UTILIZATION", 0, 0.3, 1) — the
    /// config-seed fallback for the util evolution leg.
    pub const MIN_BIN_UTIL_DEFAULT: f64 = 0.3;
    pub const MIN_BIN_UTIL_MIN: f64 = 0.0;
    pub const MIN_BIN_UTIL_MAX: f64 = 1.0;
    /// Mirrors engine/config-service.ts:1934 validatedNumber("DISCOVERY_MIN_TVL_USD", 0, 1_000_000)
    /// — the screener/discovery TVL floor (NOT MIN_POOL_TVL_USD). TS clamps
    /// below-min to 0 with a warn; the host fails closed on out-of-band
    /// (house rule, same as VOLUME_AUTH above). Absent = 1,000,000.
    pub const DISCOVERY_MIN_TVL_DEFAULT: f64 = 1_000_000.0;
    pub const DISCOVERY_MIN_TVL_MIN: f64 = 0.0;
    /// Mirrors engine/config-service.ts:1935 validatedNumber("DISCOVERY_MIN_FEE_RATIO", 0, 1.5)
    /// — the annualized fee/TVL floor (`fees24h×365/tvl`) the screener
    /// ranks/filters candidates on. No max arm in TS (open range). Absent = 1.5.
    pub const DISCOVERY_MIN_FEE_RATIO_DEFAULT: f64 = 1.5;
    pub const DISCOVERY_MIN_FEE_RATIO_MIN: f64 = 0.0;
    /// Mirrors engine/config-service.ts:2338-2343 `METEORA_POOLS_URL`
    /// (Config.string + default) — the discovery LIST endpoint. Kept
    /// VERBATIM including empty (TS only defaults on absence; an empty
    /// string makes the fetch fail → discovery falls back, exactly as TS).
    pub const DEFAULT_METEORA_POOLS_URL: &str =
        "https://dlmm.datapi.meteora.ag/pools?page=1&page_size=1000&filter_by=is_blacklisted=false&sort_by=tvl:desc";
    pub const MIN_YIELD_EXIT_AGE_DEFAULT_MS: i64 = 43_200_000;
    pub const MIN_YIELD_EXIT_AGE_MIN_MS: i64 = 0;
    pub const MIN_YIELD_EXIT_AGE_MAX_MS: i64 = 172_800_000;
    /// Mirrors engine/config-service.ts validatedNumber("MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS", -100, -8, 0).
    /// NOTE: TS clamps out-of-band to [-100,0] with a warn; the host fails
    /// closed instead (garbage/out-of-band -> exit 2).
    pub const MAX_NEGATIVE_DRIFT_DEFAULT_BINS: f64 = -8.0;
    pub const MAX_NEGATIVE_DRIFT_MIN_BINS: f64 = -100.0;
    pub const MAX_NEGATIVE_DRIFT_MAX_BINS: f64 = 0.0;
    #[derive(Debug)]
    pub struct Config {
        pub sqlite_path: String,
        pub scan_interval_ms: u64,
        pub paper_portfolio_usd: f64,
        pub systemone_enabled: bool,
        pub cloudflare_account_id: String,
        pub cloudflare_api_token: String,
        pub systemone_timeout_ms: u64,
        pub lean_bin: String,
        pub min_yield_exit_age_ms: i64,
        pub paper_trading: bool,
        pub il_protection_enabled: bool,
        pub min_fee_il_ratio: f64,
        pub max_negative_drift_bins: f64,
        pub volatility_lookback_snapshots: i64,
        pub volatility_exit_stddev: f64,
        pub oor_recovery_lookback_cycles: i64,
        pub max_position_loss_pct: f64,
        pub evolution_interval: i64,
        pub evolution_max_change_pct: f64,
        pub volume_auth_threshold: f64,
        pub min_bin_utilization: f64,
        pub enable_pool_discovery: bool,
        pub discovery_min_tvl_usd: f64,
        pub discovery_min_fee_ratio: f64,
        pub meteora_pools_url: String,
        pub max_open_positions: i64,
        pub max_positions_per_pool: i64,
        pub stop_loss_pct: f64,
        pub max_per_pool_allocation_pct: f64,
        pub max_entry_size_usd: f64,
        pub realized_pnl_halt_enabled: bool,
        pub realized_pnl_halt_window: i64,
        pub realized_pnl_halt_threshold_usd: f64,
        pub pool_pnl_kill_switch_enabled: bool,
        pub pool_pnl_kill_switch_min_closed_positions: i64,
        pub pool_pnl_kill_switch_threshold_usd: f64,
        pub pool_pnl_kill_switch_cooldown_ms: i64,
        pub pool_pnl_kill_switch_max_consec_losses: i64,
        pub pool_pnl_kill_switch_consec_cooldown_ms: i64,
        pub max_rebalance_range_bins: i64,
        pub rebalance_gas_cost_sol: f64,
        pub sol_price_usd: f64,
        pub gas_aware_min_days: f64,
        pub oor_recovery_hold_threshold: f64,
        pub oor_recovery_force_threshold: f64,
        pub min_rebalance_interval_ms: i64,
        pub oor_grace_period_cycles: i64,
        pub paper_validation_min_days: f64,
        pub paper_validation_enforce: bool,
        pub il_dominance_exit_factor: f64,
        pub il_dominance_min_usd: f64,
        pub dust_exit_usd: f64,
        pub agent_http_port: u16,
        /// Solana JSON-RPC endpoint. Explicit `SOLANA_RPC_URL` wins; blank +
        /// `HELIUS_API_KEY` derives the Helius URL (`resolve_solana_rpc_url`,
        /// the TS `resolvePrimaryRpcUrl` twin); else public mainnet-beta.
        /// Used every tick (bin arrays, wallet) in paper mode too.
        pub solana_rpc_url: String,
        /// Meteora Data API base URL (default `https://dlmm.datapi.meteora.ag`)
        /// — feeds the tick's live statsSource tier; the `--datapi-probe` CLI
        /// reads the same env var directly.
        pub meteora_data_api_url: String,
        /// Days of `prismd_pool_history` rows to keep (host mirror of TS's
        /// `SNAPSHOT_RETENTION_DAYS`, validatedNumber(1, 14): default 14,
        /// min 1). The host prunes on every write — an indexed no-op delete
        /// most ticks — where TS sweeps once per day; same cutoff, less state.
        pub snapshot_retention_days: i64,
        /// GeckoTerminal tier master switch (wave 98; default ON — TS's
        /// `GECKO_TERMINAL_ENABLED !== false`). Off → a datapi miss falls
        /// straight to legs-None (fail-open, no gas verdict).
        pub gecko_terminal_enabled: bool,
        /// GeckoTerminal API base (default `https://api.geckoterminal.com/api/v2`,
        /// TS DEFAULT_BASE_URL). Keyless; paced to 28 req/min in `mod gecko`.
        pub gecko_base_url: String,
        /// Wallet pubkey (base58, 32 bytes). Empty = walletless, exactly like
        /// TS `adapter.hasWallet() === false`: live execution is a no-op and
        /// the wallet balance read is skipped. Validated on load — a junk
        /// address must fail closed at config time, not produce an RPC error
        /// every tick.
        pub wallet_pubkey: String,
        /// Jupiter price API key — sent as `x-api-key` on the primary price
        /// host; empty = keyless (the lite fallback needs no key). Passthrough:
        /// startup reports set/unset, never the value.
        pub jupiter_api_key: String,
        pub ticks: Option<u64>,
    }

    /// Parse-or-default for `SCAN_INTERVAL_MS`; `Err` on garbage/out-of-band.
    pub fn parse_scan_interval_ms(raw: Option<&str>) -> Result<u64, String> {
        let Some(s) = raw else {
            return Ok(SCAN_INTERVAL_DEFAULT_MS);
        };
        let v: u64 = s
            .trim()
            .parse()
            .map_err(|_| format!("SCAN_INTERVAL_MS={s:?} is not a number"))?;
        if (SCAN_INTERVAL_MIN_MS..=SCAN_INTERVAL_MAX_MS).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "SCAN_INTERVAL_MS={v} outside [{SCAN_INTERVAL_MIN_MS}, {SCAN_INTERVAL_MAX_MS}]"
            ))
        }
    }

    /// Parse-or-default for `AGENT_HTTP_PORT`; `Err` on garbage/out-of-band.
    /// Absent -> 0 (disabled, matching TS). Only feeds the local status listener.
    pub fn parse_agent_http_port(raw: Option<&str>) -> Result<u16, String> {
        let Some(s) = raw else {
            return Ok(AGENT_HTTP_PORT_DEFAULT);
        };
        let v: u32 = s
            .trim()
            .parse()
            .map_err(|_| format!("AGENT_HTTP_PORT={s:?} is not a number"))?;
        if v <= AGENT_HTTP_PORT_MAX {
            Ok(v as u16)
        } else {
            Err(format!(
                "AGENT_HTTP_PORT={v} outside [0, {AGENT_HTTP_PORT_MAX}]"
            ))
        }
    }
    /// Parse-or-default for `PAPER_PORTFOLIO_USD`; `Err` on garbage or < 1.
    pub fn parse_paper_portfolio_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(PAPER_PORTFOLIO_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("PAPER_PORTFOLIO_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= PAPER_PORTFOLIO_MIN_USD {
            Ok(v)
        } else {
            Err(format!(
                "PAPER_PORTFOLIO_USD={s:?} must be finite and >= {PAPER_PORTFOLIO_MIN_USD}"
            ))
        }
    }

    /// Trim-or-empty for Cloudflare credential env vars (`CLOUDFLARE_ACCOUNT_ID`,
    /// `CLOUDFLARE_API_TOKEN`); absent/blank resolves to empty = no credentials.
    pub fn parse_cloudflare_credential(raw: Option<&str>) -> String {
        raw.map(str::trim).unwrap_or_default().to_string()
    }

    /// Mirrors engine/config-service.ts validatedNumber("SYSTEMONE_TIMEOUT_MS", 1_000, 10_000, 60_000).
    pub fn parse_systemone_timeout_ms(raw: Option<&str>) -> Result<u64, String> {
        let Some(value) = raw else {
            return Ok(10_000);
        };
        let parsed: u64 = value
            .trim()
            .parse()
            .map_err(|_| format!("SYSTEMONE_TIMEOUT_MS={value:?} is not a number"))?;
        if (1_000..=60_000).contains(&parsed) {
            Ok(parsed)
        } else {
            Err("SYSTEMONE_TIMEOUT_MS must be between 1000 and 60000".into())
        }
    }

    /// `PAPER_TRADING`: true unless explicitly set to a recognized false
    /// value. Mirrors `Config.boolean("PAPER_TRADING").pipe(Effect.orElseSucceed(() => true))`
    /// in engine/config-service.ts — paper trading is the fail-safe default;
    /// absent or garbage both resolve to true, matching `orElseSucceed`.
    pub fn parse_paper_trading(raw: Option<&str>) -> bool {
        !matches!(
            raw.map(str::trim).map(str::to_lowercase).as_deref(),
            Some("false") | Some("0") | Some("no")
        )
    }

    /// Canonical `SQLITE_DB_PATH`, legacy `SQLITE_PATH` fallback, else default.
    /// Empty values are skipped (an explicit empty canonical falls to legacy).
    pub fn resolve_sqlite_path(db_path: Option<&str>, legacy: Option<&str>) -> String {
        [db_path, legacy]
            .into_iter()
            .flatten()
            .map(str::trim)
            .find(|s| !s.is_empty())
            .map(str::to_string)
            .unwrap_or_else(|| SQLITE_DEFAULT_PATH.into())
    }

    /// `IL_PROTECTION_ENABLED`: true unless explicitly set to a recognized
    /// false value. Mirrors `Config.boolean("IL_PROTECTION_ENABLED").pipe(
    /// Effect.orElseSucceed(() => true))` — protection is the fail-safe
    /// default; absent or garbage both resolve to true.
    pub fn parse_il_protection_enabled(raw: Option<&str>) -> bool {
        !matches!(
            raw.map(str::trim).map(str::to_lowercase).as_deref(),
            Some("false") | Some("0") | Some("no")
        )
    }

    fn flag(k: &str) -> bool {
        matches!(env::var(k).as_deref(), Ok("1") | Ok("true"))
    }
    /// Parse-or-default for `MIN_FEE_IL_RATIO`; `Err` on garbage/out-of-band.
    /// Absent -> 1.2, matching validatedNumber's fallback. NOTE: TS clamps
    /// out-of-band to [0,10] with a warn; this host fails closed instead
    /// (documented at the consts above).
    pub fn parse_min_fee_il_ratio(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MIN_FEE_IL_RATIO_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MIN_FEE_IL_RATIO={s:?} is not a number"))?;
        if v.is_finite() && (MIN_FEE_IL_RATIO_MIN..=MIN_FEE_IL_RATIO_MAX).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "MIN_FEE_IL_RATIO={v} outside [{MIN_FEE_IL_RATIO_MIN}, {MIN_FEE_IL_RATIO_MAX}]"
            ))
        }
    }

    /// Parse-or-default for `MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS`; `Err` on
    /// garbage/out-of-band. Absent -> -8, matching validatedNumber's
    /// fallback. NOTE: TS clamps to [-100,0]; this host fails closed.
    pub fn parse_max_negative_drift_bins(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MAX_NEGATIVE_DRIFT_DEFAULT_BINS);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS={s:?} is not a number"))?;
        if v.is_finite() && (MAX_NEGATIVE_DRIFT_MIN_BINS..=MAX_NEGATIVE_DRIFT_MAX_BINS).contains(&v)
        {
            Ok(v)
        } else {
            Err(format!(
                "MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS={v} outside [{MAX_NEGATIVE_DRIFT_MIN_BINS}, {MAX_NEGATIVE_DRIFT_MAX_BINS}]"
            ))
        }
    }

    /// Parse-or-default for `VOLATILITY_LOOKBACK_SNAPSHOTS` / `OOR_RECOVERY_LOOKBACK_CYCLES`.
    /// Absent -> TS fallback (12 / 10); garbage/below-min -> `Err` (host fails
    /// closed where TS validatedNumber falls back — same direction documented
    /// at the IL-floor consts). Only feeds the drift shadow's ring cap.
    pub fn parse_volatility_lookback(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(VOLATILITY_LOOKBACK_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("VOLATILITY_LOOKBACK_SNAPSHOTS={s:?} is not a number"))?;
        if v >= VOLATILITY_LOOKBACK_MIN {
            Ok(v)
        } else {
            Err(format!(
                "VOLATILITY_LOOKBACK_SNAPSHOTS={v} below min {VOLATILITY_LOOKBACK_MIN}"
            ))
        }
    }
    /// Parse-or-default for `VOLATILITY_EXIT_STDDEV`. Absent -> TS fallback
    /// 5; garbage/non-finite/below-min -> `Err` (host fails closed where TS
    /// validatedNumber falls back). Only feeds the vol-EXIT shadow.
    pub fn parse_volatility_exit_stddev(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(VOLATILITY_EXIT_DEFAULT_STDDEV);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("VOLATILITY_EXIT_STDDEV={s:?} is not a number"))?;
        if v.is_finite() && v >= VOLATILITY_EXIT_MIN_STDDEV {
            Ok(v)
        } else {
            Err(format!(
                "VOLATILITY_EXIT_STDDEV={v} below min {VOLATILITY_EXIT_MIN_STDDEV}"
            ))
        }
    }

    pub fn parse_oor_recovery_lookback(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(OOR_RECOVERY_LOOKBACK_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("OOR_RECOVERY_LOOKBACK_CYCLES={s:?} is not a number"))?;
        if v >= OOR_RECOVERY_LOOKBACK_MIN {
            Ok(v)
        } else {
            Err(format!(
                "OOR_RECOVERY_LOOKBACK_CYCLES={v} below min {OOR_RECOVERY_LOOKBACK_MIN}"
            ))
        }
    }
    /// Parse-or-default for `MIN_REBALANCE_INTERVAL_MS` /
    /// `OOR_GRACE_PERIOD_CYCLES` / `PAPER_VALIDATION_MIN_DAYS`. Absent -> TS
    /// fallbacks (86400000 / 3 / 7); garbage/below-min -> `Err`. Only feed
    /// the interval + paper shadows.
    pub fn parse_min_rebalance_interval_ms(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(MIN_REBALANCE_INTERVAL_DEFAULT_MS);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MIN_REBALANCE_INTERVAL_MS={s:?} is not a number"))?;
        if v >= MIN_REBALANCE_INTERVAL_MIN_MS {
            Ok(v)
        } else {
            Err(format!(
                "MIN_REBALANCE_INTERVAL_MS={v} below min {MIN_REBALANCE_INTERVAL_MIN_MS}"
            ))
        }
    }
    pub fn parse_oor_grace_period_cycles(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(OOR_GRACE_PERIOD_DEFAULT_CYCLES);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("OOR_GRACE_PERIOD_CYCLES={s:?} is not a number"))?;
        if v >= OOR_GRACE_PERIOD_MIN_CYCLES {
            Ok(v)
        } else {
            Err(format!(
                "OOR_GRACE_PERIOD_CYCLES={v} below min {OOR_GRACE_PERIOD_MIN_CYCLES}"
            ))
        }
    }
    pub fn parse_paper_validation_min_days(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(PAPER_VALIDATION_MIN_DAYS_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("PAPER_VALIDATION_MIN_DAYS={s:?} is not a number"))?;
        if v.is_finite() && v >= PAPER_VALIDATION_MIN_DAYS_MIN {
            Ok(v)
        } else {
            Err(format!(
                "PAPER_VALIDATION_MIN_DAYS={v} must be finite and >= {PAPER_VALIDATION_MIN_DAYS_MIN}"
            ))
        }
    }
    /// Parse-or-default for `OOR_RECOVERY_HOLD_THRESHOLD` /
    /// `OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD`. Absent -> TS fallbacks
    /// (0.6 / 0.2); garbage/non-finite/below-min -> `Err`. Only feed the
    /// recovery shadow.
    pub fn parse_oor_recovery_hold(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(OOR_RECOVERY_HOLD_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("OOR_RECOVERY_HOLD_THRESHOLD={s:?} is not a number"))?;
        if v.is_finite() && v >= OOR_RECOVERY_HOLD_MIN {
            Ok(v)
        } else {
            Err(format!(
                "OOR_RECOVERY_HOLD_THRESHOLD={v} must be finite and >= {OOR_RECOVERY_HOLD_MIN}"
            ))
        }
    }
    pub fn parse_oor_recovery_force(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(OOR_RECOVERY_FORCE_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD={s:?} is not a number"))?;
        if v.is_finite() && v >= OOR_RECOVERY_FORCE_MIN {
            Ok(v)
        } else {
            Err(format!(
                "OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD={v} must be finite and >= {OOR_RECOVERY_FORCE_MIN}"
            ))
        }
    }
    /// Parse-or-default for `MIN_COMPOUND_FEES_USD` / `COMPOUND_GAS_BUFFER_USD`.
    /// Absent -> TS fallbacks (0.5 / 0.05); garbage/non-finite/below-min ->
    /// `Err`. PARKED with `compound_approved` (no tick call).
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn parse_min_compound_fees_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MIN_COMPOUND_FEES_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MIN_COMPOUND_FEES_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= MIN_COMPOUND_FEES_MIN_USD {
            Ok(v)
        } else {
            Err(format!(
                "MIN_COMPOUND_FEES_USD={v} must be finite and >= {MIN_COMPOUND_FEES_MIN_USD}"
            ))
        }
    }
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn parse_compound_gas_buffer_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(COMPOUND_GAS_BUFFER_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("COMPOUND_GAS_BUFFER_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= COMPOUND_GAS_BUFFER_MIN_USD {
            Ok(v)
        } else {
            Err(format!(
                "COMPOUND_GAS_BUFFER_USD={v} must be finite and >= {COMPOUND_GAS_BUFFER_MIN_USD}"
            ))
        }
    }
    /// Parse-or-default for `MAX_REBALANCE_RANGE_BINS`. Absent -> 200 (TS
    /// fallback = max); garbage/out-of-[1,200] -> `Err`. Only feeds the
    /// band-health shadow's width arm.
    pub fn parse_max_rebalance_range_bins(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(MAX_REBALANCE_RANGE_DEFAULT_BINS);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MAX_REBALANCE_RANGE_BINS={s:?} is not a number"))?;
        if (MAX_REBALANCE_RANGE_MIN_BINS..=MAX_REBALANCE_RANGE_MAX_BINS).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "MAX_REBALANCE_RANGE_BINS={v} outside [{MAX_REBALANCE_RANGE_MIN_BINS}, {MAX_REBALANCE_RANGE_MAX_BINS}]"
            ))
        }
    }
    /// Parse-or-default for `REBALANCE_GAS_COST_SOL` / `SOL_PRICE_USD` /
    /// `GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD`. Absent -> TS fallbacks
    /// (0.00003 / 150 / 3); garbage/non-finite/below-min (or above-max for SOL)
    /// -> `Err`. Only feed the gas shadow.
    pub fn parse_rebalance_gas_cost_sol(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(REBALANCE_GAS_COST_DEFAULT_SOL);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("REBALANCE_GAS_COST_SOL={s:?} is not a number"))?;
        if v.is_finite() && v >= REBALANCE_GAS_COST_MIN_SOL {
            Ok(v)
        } else {
            Err(format!(
                "REBALANCE_GAS_COST_SOL={v} must be finite and >= {REBALANCE_GAS_COST_MIN_SOL}"
            ))
        }
    }
    pub fn parse_sol_price_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(SOL_PRICE_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("SOL_PRICE_USD={s:?} is not a number"))?;
        if v.is_finite() && (SOL_PRICE_MIN_USD..=SOL_PRICE_MAX_USD).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "SOL_PRICE_USD={v} outside [{SOL_PRICE_MIN_USD}, {SOL_PRICE_MAX_USD}]"
            ))
        }
    }
    /// Parse-or-default for `SOLANA_RPC_URL`. Absent or whitespace-only ->
    /// TS's public mainnet-beta fallback. No scheme validation: a wrong URL is
    /// an ops-visible one-line RPC failure, not a silent misroute.
    /// TS `resolvePrimaryRpcUrl` twin (config-service.ts:983): an explicit
    /// `SOLANA_RPC_URL` wins; otherwise a present `HELIUS_API_KEY` derives the
    /// Helius URL (verify's exact tier — its config file leaves the URL at
    /// public while the key is set); neither → the public fallback.
    pub fn parse_solana_rpc_url(raw: Option<&str>) -> String {
        resolve_solana_rpc_url(raw, std::env::var("HELIUS_API_KEY").ok().as_deref())
    }

    /// Pure core of `parse_solana_rpc_url` (explicit key → unit-testable
    /// without env mutation; the wrapper passes the live process key).
    pub fn resolve_solana_rpc_url(raw: Option<&str>, helius_key: Option<&str>) -> String {
        if let Some(s) = raw.map(str::trim) {
            if !s.is_empty() {
                return s.to_string();
            }
        }
        match helius_key.map(str::trim) {
            Some(k) if !k.is_empty() => {
                format!("https://mainnet.helius-rpc.com/?api-key={k}")
            }
            _ => PUBLIC_SOLANA_RPC_URL.to_string(),
        }
    }

    /// Parse-or-default for `METEORA_DATA_API_URL` (absent or whitespace-only
    /// → the TS default, same shape as the RPC URL). A bad URL surfaces as a
    /// per-pool fetch failure → unknown measured flags, never a config exit.
    pub fn parse_data_api_url(raw: Option<&str>) -> String {
        match raw.map(str::trim) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => crate::datapi::DEFAULT_BASE_URL.to_string(),
        }
    }

    /// Parse-or-default for `SNAPSHOT_RETENTION_DAYS` — mirror of TS
    /// `validatedNumber("SNAPSHOT_RETENTION_DAYS", 1, 14)`: default 14,
    /// reject sub-1 and garbage (host fail-closed convention). No upper
    /// bound — the writer's cutoff saturates, so an oversized value degrades
    /// to pruning NOTHING, never everything (pinned by the writer test).
    pub fn parse_snapshot_retention_days(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
            return Ok(14);
        };
        let v: i64 = s
            .parse()
            .map_err(|_| format!("SNAPSHOT_RETENTION_DAYS={s:?} is not a number"))?;
        if v < 1 {
            return Err(format!("SNAPSHOT_RETENTION_DAYS={v} below min 1"));
        }
        Ok(v)
    }

    /// Parse-or-default for `GECKO_TERMINAL_API_URL` (absent/whitespace →
    /// the TS default `mod gecko::DEFAULT_BASE_URL`, same URL shape).
    pub fn parse_gecko_base_url(raw: Option<&str>) -> String {
        match raw.map(str::trim) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => crate::gecko::DEFAULT_BASE_URL.to_string(),
        }
    }

    /// `GECKO_TERMINAL_ENABLED`: ON unless explicitly set to a recognized
    /// false value — TS's `GECKO_TERMINAL_ENABLED !== false` (default-on
    /// tier); absent/garbage both resolve to true.
    pub fn parse_gecko_enabled(raw: Option<&str>) -> bool {
        !matches!(
            raw.map(str::trim).map(str::to_lowercase).as_deref(),
            Some("false") | Some("0") | Some("no")
        )
    }

    /// Parse-or-default for the wallet pubkey. Absent/empty -> "" = walletless
    /// (TS `hasWallet()` false: live execution no-ops, balance read skipped).
    /// Non-empty MUST be a valid base58 32-byte address — TS fails closed on an
    /// invalid key at load, and a junk address would otherwise produce an RPC
    /// error every single tick. Base58 alphabet excludes 0/O/I/l; the decoded
    /// length must be exactly 32 bytes.
    pub fn parse_wallet_pubkey(raw: Option<&str>) -> Result<String, String> {
        let s = raw.map(str::trim).unwrap_or("");
        if s.is_empty() {
            return Ok(String::new());
        }
        if !is_base58_pubkey(s) {
            return Err(format!(
                "WALLET_PUBKEY={s:?} is not a valid base58 32-byte address"
            ));
        }
        Ok(s.to_string())
    }

    /// Base58 decode + exact 32-byte length check. The alphabet check is the
    /// cheap rejection; the length check is what rules out a well-formed but
    /// wrong-size string (TS's `PublicKey` constructor throws for both).
    fn is_base58_pubkey(s: &str) -> bool {
        crate::base58_decode(s).is_ok_and(|bytes| bytes.len() == 32)
    }

    pub fn parse_gas_aware_min_days(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(GAS_AWARE_MIN_DAYS_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD={s:?} is not a number"))?;
        if v.is_finite() && v >= GAS_AWARE_MIN_DAYS_MIN {
            Ok(v)
        } else {
            Err(format!(
                "GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD={v} must be finite and >= {GAS_AWARE_MIN_DAYS_MIN}"
            ))
        }
    }

    /// Parse-or-default for `EVOLUTION_INTERVAL` / `EVOLUTION_MAX_CHANGE_PCT`.
    /// Absent -> TS fallbacks (5 / 0.2); garbage/below-min/above-max -> `Err`.
    pub fn parse_evolution_interval(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(EVOLUTION_INTERVAL_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("EVOLUTION_INTERVAL={s:?} is not a number"))?;
        if v >= EVOLUTION_INTERVAL_MIN {
            Ok(v)
        } else {
            Err(format!(
                "EVOLUTION_INTERVAL={v} below min {EVOLUTION_INTERVAL_MIN}"
            ))
        }
    }

    /// Parse-or-default for `MAX_OPEN_POSITIONS`. Absent -> 3 (TS fallback);
    /// garbage/below-1 -> `Err` (host fails closed where TS validatedNumber
    /// falls back). Only feeds the open-capacity shadow log.
    pub fn parse_max_open_positions(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(MAX_OPEN_POSITIONS_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MAX_OPEN_POSITIONS={s:?} is not a number"))?;
        if v >= MAX_OPEN_POSITIONS_MIN {
            Ok(v)
        } else {
            Err(format!(
                "MAX_OPEN_POSITIONS={v} below min {MAX_OPEN_POSITIONS_MIN}"
            ))
        }
    }

    /// Parse-or-default for `MAX_POSITIONS_PER_POOL`. Absent -> 2 (TS
    /// fallback); garbage/below-1 -> `Err` (same fail-closed shape as
    /// `parse_max_open_positions`). Only feeds the pool-capacity shadow log.
    pub fn parse_max_positions_per_pool(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(MAX_POSITIONS_PER_POOL_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MAX_POSITIONS_PER_POOL={s:?} is not a number"))?;
        if v >= MAX_POSITIONS_PER_POOL_MIN {
            Ok(v)
        } else {
            Err(format!(
                "MAX_POSITIONS_PER_POOL={v} below min {MAX_POSITIONS_PER_POOL_MIN}"
            ))
        }
    }
    /// Parse-or-default for `MAX_PER_POOL_ALLOCATION_PCT`. Absent -> 0.4 (TS
    /// fallback); garbage/non-finite/out-of-[0,1] -> `Err` (same fail-closed
    /// shape as the other pct parsers). Only feeds the allocation shadow.
    pub fn parse_max_per_pool_allocation_pct(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MAX_PER_POOL_ALLOCATION_DEFAULT_PCT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MAX_PER_POOL_ALLOCATION_PCT={s:?} is not a number"))?;
        if v.is_finite()
            && (MAX_PER_POOL_ALLOCATION_MIN_PCT..=MAX_PER_POOL_ALLOCATION_MAX_PCT).contains(&v)
        {
            Ok(v)
        } else {
            Err(format!(
                "MAX_PER_POOL_ALLOCATION_PCT={v} outside [{MAX_PER_POOL_ALLOCATION_MIN_PCT}, {MAX_PER_POOL_ALLOCATION_MAX_PCT}]"
            ))
        }
    }
    /// Parse-or-default for `MAX_ENTRY_SIZE_USD`. Absent -> 500 (TS fallback
    /// to ENTRY_SIZE_CAP_USD); garbage/non-finite/below-floor-10 -> `Err`.
    /// Only feeds the allocation shadow's headroom math.
    pub fn parse_max_entry_size_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MAX_ENTRY_SIZE_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MAX_ENTRY_SIZE_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= MAX_ENTRY_SIZE_MIN_USD {
            Ok(v)
        } else {
            Err(format!(
                "MAX_ENTRY_SIZE_USD={v} must be finite and >= {MAX_ENTRY_SIZE_MIN_USD}"
            ))
        }
    }
    /// Parse-or-default for `REALIZED_PNL_HALT_WINDOW`. Absent -> 100 (TS
    /// fallback); garbage/below-1 -> `Err`. Only feeds the halt shadow.
    pub fn parse_realized_pnl_halt_window(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(REALIZED_PNL_HALT_WINDOW_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("REALIZED_PNL_HALT_WINDOW={s:?} is not a number"))?;
        if v >= REALIZED_PNL_HALT_WINDOW_MIN {
            Ok(v)
        } else {
            Err(format!(
                "REALIZED_PNL_HALT_WINDOW={v} below min {REALIZED_PNL_HALT_WINDOW_MIN}"
            ))
        }
    }
    /// Parse-or-default for `REALIZED_PNL_HALT_THRESHOLD_USD`. Absent -> -20
    /// (TS fallback); garbage/non-finite -> `Err`. Any finite value wires
    /// through (TS clamps only the low end at -MAX_SAFE_INTEGER). Only feeds
    /// the halt shadow.
    pub fn parse_realized_pnl_halt_threshold_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(REALIZED_PNL_HALT_THRESHOLD_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("REALIZED_PNL_HALT_THRESHOLD_USD={s:?} is not a number"))?;
        if v.is_finite() {
            Ok(v)
        } else {
            Err(format!(
                "REALIZED_PNL_HALT_THRESHOLD_USD={s:?} is not finite"
            ))
        }
    }
    /// Parse-or-default for `POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS`.
    /// Absent -> 10 (TS fallback); garbage/below-1 -> `Err` (host
    /// fail-closed shape; TS clamps to 1 via validatedNumber, and
    /// `find_pool_pnl_kill_switch_trips` re-floors at 1 regardless).
    pub fn parse_pool_pnl_kill_switch_min_closed_positions(
        raw: Option<&str>,
    ) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(POOL_PNL_KILL_SWITCH_MIN_CLOSED_DEFAULT);
        };
        let v: i64 = s.parse().map_err(|_| {
            format!("POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS={s:?} is not a number")
        })?;
        if v >= POOL_PNL_KILL_SWITCH_MIN_CLOSED_MIN {
            Ok(v)
        } else {
            Err(format!(
                "POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS={v} below min {}",
                POOL_PNL_KILL_SWITCH_MIN_CLOSED_MIN
            ))
        }
    }
    /// Parse-or-default for `POOL_PNL_KILL_SWITCH_THRESHOLD_USD`. Absent
    /// -> -15 (TS fallback); garbage/non-finite -> `Err`. Positive
    /// values clamp to 0, mirroring TS `validatedNumber(..., -15, 0)`
    /// max clamp (bench pins "5" -> 0).
    pub fn parse_pool_pnl_kill_switch_threshold_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(POOL_PNL_KILL_SWITCH_THRESHOLD_DEFAULT_USD);
        };
        let v: f64 = s
            .parse()
            .map_err(|_| format!("POOL_PNL_KILL_SWITCH_THRESHOLD_USD={s:?} is not a number"))?;
        if v.is_finite() {
            Ok(v.min(0.0))
        } else {
            Err(format!(
                "POOL_PNL_KILL_SWITCH_THRESHOLD_USD={s:?} is not finite"
            ))
        }
    }
    /// Parse-or-default for `POOL_PNL_KILL_SWITCH_COOLDOWN_MS`. Absent
    /// -> 48h (TS fallback); garbage/below-1 -> `Err`; above the TS 30d
    /// max it clamps (bench pins 999999999999 -> 2592000000).
    pub fn parse_pool_pnl_kill_switch_cooldown_ms(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(POOL_PNL_KILL_SWITCH_COOLDOWN_DEFAULT_MS);
        };
        let v: i64 = s
            .parse()
            .map_err(|_| format!("POOL_PNL_KILL_SWITCH_COOLDOWN_MS={s:?} is not a number"))?;
        if v >= POOL_PNL_KILL_SWITCH_COOLDOWN_MIN_MS {
            Ok(v.min(POOL_PNL_KILL_SWITCH_COOLDOWN_MAX_MS))
        } else {
            Err(format!(
                "POOL_PNL_KILL_SWITCH_COOLDOWN_MS={v} below min {}",
                POOL_PNL_KILL_SWITCH_COOLDOWN_MIN_MS
            ))
        }
    }
    /// Parse-or-default for `POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES`.
    /// Absent -> 0 (off, the TS default); garbage/below-0 -> `Err`
    /// (file-style fail-closed); above the TS 100 max it clamps.
    pub fn parse_pool_pnl_kill_switch_max_consec_losses(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(POOL_PNL_KILL_SWITCH_MAX_CONSEC_DEFAULT);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES={s:?} is not a number"))?;
        if v >= 0 {
            Ok(v.min(POOL_PNL_KILL_SWITCH_MAX_CONSEC_MAX))
        } else {
            Err(format!(
                "POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES={v} below min 0"
            ))
        }
    }
    /// Parse-or-default for `POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS`.
    /// Absent -> `fallback` (the caller passes the resolved trailing cooldown,
    /// matching TS). Garbage /
    /// below-1 -> `Err`; above the TS 30d max it clamps.
    pub fn parse_pool_pnl_kill_switch_consec_cooldown_ms(
        raw: Option<&str>,
        fallback: i64,
    ) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(fallback);
        };
        let v: i64 = s.trim().parse().map_err(|_| {
            format!("POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS={s:?} is not a number")
        })?;
        if v >= POOL_PNL_KILL_SWITCH_COOLDOWN_MIN_MS {
            Ok(v.min(POOL_PNL_KILL_SWITCH_COOLDOWN_MAX_MS))
        } else {
            Err(format!(
                "POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS={v} below min {}",
                POOL_PNL_KILL_SWITCH_COOLDOWN_MIN_MS
            ))
        }
    }
    /// Parse-or-default for `STOP_LOSS_PCT`. Absent -> 0.15 (TS fallback);
    /// garbage/non-finite/below-0 -> `Err` (same fail-closed shape as the
    /// other pct parsers; exact TS comparison has no disabled arm — pct 0
    /// vetoes any loss). Only feeds the stop-loss shadow.
    pub fn parse_stop_loss_pct(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(STOP_LOSS_DEFAULT_PCT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("STOP_LOSS_PCT={s:?} is not a number"))?;
        if v.is_finite() && v >= STOP_LOSS_MIN_PCT {
            Ok(v)
        } else {
            Err(format!(
                "STOP_LOSS_PCT={v} must be finite and >= {STOP_LOSS_MIN_PCT}"
            ))
        }
    }
    pub fn parse_evolution_max_change_pct(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(EVOLUTION_MAX_CHANGE_DEFAULT_PCT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("EVOLUTION_MAX_CHANGE_PCT={s:?} is not a number"))?;
        if v.is_finite()
            && (EVOLUTION_MAX_CHANGE_MIN_PCT..=EVOLUTION_MAX_CHANGE_MAX_PCT).contains(&v)
        {
            Ok(v)
        } else {
            Err(format!(
                "EVOLUTION_MAX_CHANGE_PCT={v} outside [{EVOLUTION_MAX_CHANGE_MIN_PCT}, {EVOLUTION_MAX_CHANGE_MAX_PCT}]"
            ))
        }
    }
    /// Parse-or-default for `VOLUME_AUTH_THRESHOLD`; `Err` on garbage/out-of-band.
    /// Absent -> 0.7, matching validatedNumber's fallback.
    pub fn parse_volume_auth_threshold(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(VOLUME_AUTH_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("VOLUME_AUTH_THRESHOLD={s:?} is not a number"))?;
        if v.is_finite() && (VOLUME_AUTH_MIN..=VOLUME_AUTH_MAX).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "VOLUME_AUTH_THRESHOLD={v} outside [{VOLUME_AUTH_MIN}, {VOLUME_AUTH_MAX}]"
            ))
        }
    }
    /// Parse-or-default for `DISCOVERY_MIN_TVL_USD`; `Err` on garbage/below-min.
    /// Absent -> 1,000,000, matching validatedNumber's fallback. NOTE: TS
    /// clamps a negative to 0 with a warn; the host fails closed instead
    /// (house rule — same substitution as the parsers above). No max arm
    /// (TS: `validatedNumber(name, 0, 1_000_000)`), the host matches.
    pub fn parse_discovery_min_tvl_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(DISCOVERY_MIN_TVL_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("DISCOVERY_MIN_TVL_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= DISCOVERY_MIN_TVL_MIN {
            Ok(v)
        } else {
            Err(format!(
                "DISCOVERY_MIN_TVL_USD={v} outside [{DISCOVERY_MIN_TVL_MIN}, ∞)"
            ))
        }
    }
    /// Parse-or-default for `DISCOVERY_MIN_FEE_RATIO`; `Err` on garbage/below-min.
    /// Absent -> 1.5, matching validatedNumber's fallback; open range above
    /// (TS has no max arm), the host matches.
    pub fn parse_discovery_min_fee_ratio(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(DISCOVERY_MIN_FEE_RATIO_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("DISCOVERY_MIN_FEE_RATIO={s:?} is not a number"))?;
        if v.is_finite() && v >= DISCOVERY_MIN_FEE_RATIO_MIN {
            Ok(v)
        } else {
            Err(format!(
                "DISCOVERY_MIN_FEE_RATIO={v} outside [{DISCOVERY_MIN_FEE_RATIO_MIN}, ∞)"
            ))
        }
    }
    /// `METEORA_POOLS_URL` — verbatim, NO trim/default-on-empty (TS
    /// `Config.string` only substitutes on absence; see the const doc).
    pub fn parse_meteora_pools_url(raw: Option<&str>) -> String {
        raw.map(str::to_string)
            .unwrap_or_else(|| DEFAULT_METEORA_POOLS_URL.to_string())
    }
    /// Parse-or-default for `IL_DOMINANCE_EXIT_FACTOR`; `Err` on garbage/below-min.
    /// Absent -> 2, matching validatedNumber("IL_DOMINANCE_EXIT_FACTOR", 1, 2).
    /// TS has no max arm (open range); the host matches (min-only).
    pub fn parse_il_dominance_factor(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(IL_DOMINANCE_EXIT_FACTOR_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("IL_DOMINANCE_EXIT_FACTOR={s:?} is not a number"))?;
        if v.is_finite() && v >= IL_DOMINANCE_EXIT_FACTOR_MIN {
            Ok(v)
        } else {
            Err(format!(
                "IL_DOMINANCE_EXIT_FACTOR={v} must be finite and >= {IL_DOMINANCE_EXIT_FACTOR_MIN}"
            ))
        }
    }
    /// Parse-or-default for `IL_DOMINANCE_MIN_USD`; `Err` on garbage/below-min.
    /// Absent -> 5, matching validatedNumber("IL_DOMINANCE_MIN_USD", 0, 5).
    pub fn parse_il_dominance_min(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(IL_DOMINANCE_MIN_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("IL_DOMINANCE_MIN_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= IL_DOMINANCE_MIN_MIN_USD {
            Ok(v)
        } else {
            Err(format!(
                "IL_DOMINANCE_MIN_USD={v} must be finite and >= {IL_DOMINANCE_MIN_MIN_USD}"
            ))
        }
    }
    /// Parse-or-default for `DUST_EXIT_USD`; `Err` on garbage/below-min.
    /// Absent -> 5, matching validatedNumber("DUST_EXIT_USD", 0, 5). Feeds the
    /// dust-cleanup shadow arm only.
    pub fn parse_dust_exit_usd(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(DUST_EXIT_DEFAULT_USD);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("DUST_EXIT_USD={s:?} is not a number"))?;
        if v.is_finite() && v >= DUST_EXIT_MIN_USD {
            Ok(v)
        } else {
            Err(format!(
                "DUST_EXIT_USD={v} must be finite and >= {DUST_EXIT_MIN_USD}"
            ))
        }
    }
    /// Parse-or-default for `MIN_BIN_UTILIZATION`; `Err` on garbage/out-of-band.
    /// Absent -> 0.3, matching validatedNumber's fallback.
    pub fn parse_min_bin_utilization(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MIN_BIN_UTIL_DEFAULT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MIN_BIN_UTILIZATION={s:?} is not a number"))?;
        if v.is_finite() && (MIN_BIN_UTIL_MIN..=MIN_BIN_UTIL_MAX).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "MIN_BIN_UTILIZATION={v} outside [{MIN_BIN_UTIL_MIN}, {MIN_BIN_UTIL_MAX}]"
            ))
        }
    }
    /// non-finite / above 1. Absent -> 0.35, matching validatedNumber's
    /// fallback. NOTE: TS clamps to [0,1] with a warn and disables at ≤0;
    /// the host keeps the disable-at-≤0 semantics (returns the value as-is,
    /// caller treats ≤0 as disabled) but fails closed on garbage instead.
    pub fn parse_max_position_loss_pct(raw: Option<&str>) -> Result<f64, String> {
        let Some(s) = raw else {
            return Ok(MAX_POSITION_LOSS_DEFAULT_PCT);
        };
        let v: f64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MAX_POSITION_LOSS_PCT={s:?} is not a number"))?;
        if v.is_finite() && v <= MAX_POSITION_LOSS_MAX_PCT {
            Ok(v)
        } else {
            Err(format!(
                "MAX_POSITION_LOSS_PCT={v} must be finite and <= {MAX_POSITION_LOSS_MAX_PCT}"
            ))
        }
    }

    pub fn parse_min_yield_exit_age_ms(raw: Option<&str>) -> Result<i64, String> {
        let Some(s) = raw else {
            return Ok(MIN_YIELD_EXIT_AGE_DEFAULT_MS);
        };
        let v: i64 = s
            .trim()
            .parse()
            .map_err(|_| format!("MIN_YIELD_EXIT_AGE_MS={s:?} is not a number"))?;
        if (MIN_YIELD_EXIT_AGE_MIN_MS..=MIN_YIELD_EXIT_AGE_MAX_MS).contains(&v) {
            Ok(v)
        } else {
            Err(format!(
                "MIN_YIELD_EXIT_AGE_MS={v} outside [{MIN_YIELD_EXIT_AGE_MIN_MS}, {MIN_YIELD_EXIT_AGE_MAX_MS}]"
            ))
        }
    }

    impl Config {
        pub fn from_env() -> Result<Self, String> {
            let pool_pnl_kill_switch_cooldown_ms = parse_pool_pnl_kill_switch_cooldown_ms(
                env::var("POOL_PNL_KILL_SWITCH_COOLDOWN_MS").ok().as_deref(),
            )?;
            let pool_pnl_kill_switch_consec_cooldown_ms =
                parse_pool_pnl_kill_switch_consec_cooldown_ms(
                    env::var("POOL_PNL_KILL_SWITCH_CONSEC_COOLDOWN_MS")
                        .ok()
                        .as_deref(),
                    pool_pnl_kill_switch_cooldown_ms,
                )?;
            Ok(Config {
                sqlite_path: resolve_sqlite_path(
                    env::var("SQLITE_DB_PATH").ok().as_deref(),
                    env::var("SQLITE_PATH").ok().as_deref(),
                ),
                scan_interval_ms: parse_scan_interval_ms(
                    env::var("SCAN_INTERVAL_MS").ok().as_deref(),
                )?,
                paper_portfolio_usd: parse_paper_portfolio_usd(
                    env::var("PAPER_PORTFOLIO_USD").ok().as_deref(),
                )?,
                systemone_enabled: flag("SYSTEMONE_ENABLED"),
                cloudflare_account_id: parse_cloudflare_credential(
                    env::var("CLOUDFLARE_ACCOUNT_ID").ok().as_deref(),
                ),
                cloudflare_api_token: parse_cloudflare_credential(
                    env::var("CLOUDFLARE_API_TOKEN").ok().as_deref(),
                ),
                systemone_timeout_ms: parse_systemone_timeout_ms(
                    env::var("SYSTEMONE_TIMEOUT_MS").ok().as_deref(),
                )?,
                lean_bin: env::var("LEAN_BIN").unwrap_or_else(|_| "prism-kernels".into()),
                min_yield_exit_age_ms: parse_min_yield_exit_age_ms(
                    env::var("MIN_YIELD_EXIT_AGE_MS").ok().as_deref(),
                )?,
                paper_trading: parse_paper_trading(env::var("PAPER_TRADING").ok().as_deref()),
                il_protection_enabled: parse_il_protection_enabled(
                    env::var("IL_PROTECTION_ENABLED").ok().as_deref(),
                ),
                min_fee_il_ratio: parse_min_fee_il_ratio(
                    env::var("MIN_FEE_IL_RATIO").ok().as_deref(),
                )?,
                max_negative_drift_bins: parse_max_negative_drift_bins(
                    env::var("MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS")
                        .ok()
                        .as_deref(),
                )?,
                volatility_lookback_snapshots: parse_volatility_lookback(
                    env::var("VOLATILITY_LOOKBACK_SNAPSHOTS").ok().as_deref(),
                )?,
                volatility_exit_stddev: parse_volatility_exit_stddev(
                    env::var("VOLATILITY_EXIT_STDDEV").ok().as_deref(),
                )?,
                oor_recovery_lookback_cycles: parse_oor_recovery_lookback(
                    env::var("OOR_RECOVERY_LOOKBACK_CYCLES").ok().as_deref(),
                )?,
                max_position_loss_pct: parse_max_position_loss_pct(
                    env::var("MAX_POSITION_LOSS_PCT").ok().as_deref(),
                )?,
                evolution_interval: parse_evolution_interval(
                    env::var("EVOLUTION_INTERVAL").ok().as_deref(),
                )?,
                evolution_max_change_pct: parse_evolution_max_change_pct(
                    env::var("EVOLUTION_MAX_CHANGE_PCT").ok().as_deref(),
                )?,
                volume_auth_threshold: parse_volume_auth_threshold(
                    env::var("VOLUME_AUTH_THRESHOLD").ok().as_deref(),
                )?,
                min_bin_utilization: parse_min_bin_utilization(
                    env::var("MIN_BIN_UTILIZATION").ok().as_deref(),
                )?,
                // House `flag()` accepts "1"|"true"; TS Config.boolean accepts
                // only "true" — equivalent for every shipped .env (all use
                // `true`), same contract as the existing flag() booleans.
                enable_pool_discovery: flag("ENABLE_POOL_DISCOVERY"),
                discovery_min_tvl_usd: parse_discovery_min_tvl_usd(
                    env::var("DISCOVERY_MIN_TVL_USD").ok().as_deref(),
                )?,
                discovery_min_fee_ratio: parse_discovery_min_fee_ratio(
                    env::var("DISCOVERY_MIN_FEE_RATIO").ok().as_deref(),
                )?,
                meteora_pools_url: parse_meteora_pools_url(
                    env::var("METEORA_POOLS_URL").ok().as_deref(),
                ),
                max_open_positions: parse_max_open_positions(
                    env::var("MAX_OPEN_POSITIONS").ok().as_deref(),
                )?,
                max_positions_per_pool: parse_max_positions_per_pool(
                    env::var("MAX_POSITIONS_PER_POOL").ok().as_deref(),
                )?,
                stop_loss_pct: parse_stop_loss_pct(env::var("STOP_LOSS_PCT").ok().as_deref())?,
                max_per_pool_allocation_pct: parse_max_per_pool_allocation_pct(
                    env::var("MAX_PER_POOL_ALLOCATION_PCT").ok().as_deref(),
                )?,
                max_entry_size_usd: parse_max_entry_size_usd(
                    env::var("MAX_ENTRY_SIZE_USD").ok().as_deref(),
                )?,
                realized_pnl_halt_enabled: flag("REALIZED_PNL_HALT_ENABLED"),
                realized_pnl_halt_window: parse_realized_pnl_halt_window(
                    env::var("REALIZED_PNL_HALT_WINDOW").ok().as_deref(),
                )?,
                realized_pnl_halt_threshold_usd: parse_realized_pnl_halt_threshold_usd(
                    env::var("REALIZED_PNL_HALT_THRESHOLD_USD").ok().as_deref(),
                )?,
                pool_pnl_kill_switch_enabled: flag("POOL_PNL_KILL_SWITCH_ENABLED"),
                pool_pnl_kill_switch_min_closed_positions:
                    parse_pool_pnl_kill_switch_min_closed_positions(
                        env::var("POOL_PNL_KILL_SWITCH_MIN_CLOSED_POSITIONS")
                            .ok()
                            .as_deref(),
                    )?,
                pool_pnl_kill_switch_threshold_usd: parse_pool_pnl_kill_switch_threshold_usd(
                    env::var("POOL_PNL_KILL_SWITCH_THRESHOLD_USD")
                        .ok()
                        .as_deref(),
                )?,
                pool_pnl_kill_switch_cooldown_ms,
                pool_pnl_kill_switch_max_consec_losses:
                    parse_pool_pnl_kill_switch_max_consec_losses(
                        env::var("POOL_PNL_KILL_SWITCH_MAX_CONSEC_LOSSES")
                            .ok()
                            .as_deref(),
                    )?,
                pool_pnl_kill_switch_consec_cooldown_ms,
                max_rebalance_range_bins: parse_max_rebalance_range_bins(
                    env::var("MAX_REBALANCE_RANGE_BINS").ok().as_deref(),
                )?,
                rebalance_gas_cost_sol: parse_rebalance_gas_cost_sol(
                    env::var("REBALANCE_GAS_COST_SOL").ok().as_deref(),
                )?,
                sol_price_usd: parse_sol_price_usd(env::var("SOL_PRICE_USD").ok().as_deref())?,
                solana_rpc_url: parse_solana_rpc_url(env::var("SOLANA_RPC_URL").ok().as_deref()),
                meteora_data_api_url: parse_data_api_url(
                    env::var("METEORA_DATA_API_URL").ok().as_deref(),
                ),
                snapshot_retention_days: parse_snapshot_retention_days(
                    env::var("SNAPSHOT_RETENTION_DAYS").ok().as_deref(),
                )?,
                gecko_terminal_enabled: parse_gecko_enabled(
                    env::var("GECKO_TERMINAL_ENABLED").ok().as_deref(),
                ),
                gecko_base_url: parse_gecko_base_url(
                    env::var("GECKO_TERMINAL_API_URL").ok().as_deref(),
                ),
                wallet_pubkey: parse_wallet_pubkey(env::var("WALLET_PUBKEY").ok().as_deref())?,
                jupiter_api_key: env::var("JUPITER_API_KEY")
                    .unwrap_or_default()
                    .trim()
                    .to_string(),
                gas_aware_min_days: parse_gas_aware_min_days(
                    env::var("GAS_AWARE_MIN_DAYS_OF_FEES_PAID_AHEAD")
                        .ok()
                        .as_deref(),
                )?,
                oor_recovery_hold_threshold: parse_oor_recovery_hold(
                    env::var("OOR_RECOVERY_HOLD_THRESHOLD").ok().as_deref(),
                )?,
                oor_recovery_force_threshold: parse_oor_recovery_force(
                    env::var("OOR_RECOVERY_FORCE_REBALANCE_THRESHOLD")
                        .ok()
                        .as_deref(),
                )?,
                min_rebalance_interval_ms: parse_min_rebalance_interval_ms(
                    env::var("MIN_REBALANCE_INTERVAL_MS").ok().as_deref(),
                )?,
                oor_grace_period_cycles: parse_oor_grace_period_cycles(
                    env::var("OOR_GRACE_PERIOD_CYCLES").ok().as_deref(),
                )?,
                paper_validation_min_days: parse_paper_validation_min_days(
                    env::var("PAPER_VALIDATION_MIN_DAYS").ok().as_deref(),
                )?,
                paper_validation_enforce: flag("PAPER_VALIDATION_ENFORCE"),
                il_dominance_exit_factor: parse_il_dominance_factor(
                    env::var("IL_DOMINANCE_EXIT_FACTOR").ok().as_deref(),
                )?,
                il_dominance_min_usd: parse_il_dominance_min(
                    env::var("IL_DOMINANCE_MIN_USD").ok().as_deref(),
                )?,
                dust_exit_usd: parse_dust_exit_usd(env::var("DUST_EXIT_USD").ok().as_deref())?,
                agent_http_port: parse_agent_http_port(
                    env::var("AGENT_HTTP_PORT").ok().as_deref(),
                )?,
                ticks: None,
            })
        }
    }
}

/// System One advisory client (Cloudflare Clef-2 via Workers AI REST).
/// Shadow-only: every failure collapses to `None`, and no score can veto
/// ENTER or EXIT. Mirrors `engine/systemone-service.ts`: endpoint derived
/// from the Cloudflare account id, Bearer token auth, and the REST
/// `{result:{answers}}` envelope (direct `{answers}` also accepted).
mod systemone {
    use serde_json::{json, Value};
    use std::time::Duration;

    /// Clef-2 model id, mirroring `SYSTEMONE_MODEL` in engine/systemone-service.ts.
    pub const SYSTEMONE_MODEL: &str = "clef-2";

    /// Workers AI REST endpoint for Clef-2, mirroring `systemOneEndpoint` in TS.
    pub fn systemone_endpoint(account_id: &str) -> String {
        format!(
            "https://api.cloudflare.com/client/v4/accounts/{}/ai/run/@cf/cloudflare/{SYSTEMONE_MODEL}",
            account_id.trim()
        )
    }

    /// Advisory score consult: `Some(score)` in [0,1], or `None` = no opinion.
    pub trait SystemOneClient {
        fn consult(&self, positions: i64) -> Option<f64>;
    }

    pub struct HttpSystemOne {
        enabled: bool,
        endpoint: String,
        api_token: String,
        max_positions: i64,
        timeout: Duration,
    }

    impl HttpSystemOne {
        /// Build from Cloudflare credentials; the endpoint is derived from
        /// `account_id`. Missing credentials (blank account id or token)
        /// leave the client disabled — `consult` is a no-op `None`, never HTTP.
        pub fn new(
            enabled: bool,
            account_id: &str,
            api_token: &str,
            timeout_ms: u64,
            max_positions: i64,
        ) -> Self {
            let endpoint = if account_id.trim().is_empty() {
                String::new()
            } else {
                systemone_endpoint(account_id)
            };
            Self::with_endpoint(enabled, &endpoint, api_token, timeout_ms, max_positions)
        }

        /// Build against an explicit endpoint (loopback test stubs, mirroring
        /// the TS injectable-fetch seam). Same credential gating as `new`.
        pub fn with_endpoint(
            enabled: bool,
            endpoint: &str,
            api_token: &str,
            timeout_ms: u64,
            max_positions: i64,
        ) -> Self {
            Self {
                enabled,
                endpoint: endpoint.trim().to_string(),
                api_token: api_token.trim().to_string(),
                max_positions,
                timeout: Duration::from_millis(timeout_ms),
            }
        }
    }

    fn stress_score(body: Value) -> Option<f64> {
        // Workers AI REST wraps the model output in `result`; the binding
        // returns it directly. Accept both envelopes (TS parseSystemOneBody).
        let result = body
            .get("result")
            .filter(|value| value.is_object())
            .unwrap_or(&body);
        let answers = result.get("answers")?.as_object()?;
        let answer = answers.get("regime_stress")?.as_object()?;
        let score = answer.get("noul")?.as_f64()?;
        (score.is_finite() && (0.0..=1.0).contains(&score)).then_some(score)
    }

    impl SystemOneClient for HttpSystemOne {
        fn consult(&self, positions: i64) -> Option<f64> {
            if !self.enabled
                || self.api_token.is_empty()
                || self.endpoint.is_empty()
                || positions >= self.max_positions
            {
                return None;
            }
            let client = crate::shared_http_client().ok()?;
            // Same four questions/criteria as engine/systemone-service.ts.
            // The Rust shadow only has portfolio-level state to send and
            // consumes the regime_stress noul, exactly as before.
            let body = json!({
                "model": SYSTEMONE_MODEL,
                "state": { "portfolio": { "openPositions": positions } },
                "questions": {
                    "deposit_pick": {
                        "type": "choice",
                        "instructions": "Which DLMM deposit distribution best fits this pool regime?",
                        "criteria": {
                            "spot": "Uniform distribution; high-volatility chop or no clear trend",
                            "curve": "Concentrated around the active bin; calm/mean-reverting",
                            "bidask": "Edge-weighted; dominant directional trend",
                        },
                    },
                    "toxic_flow": {
                        "type": "noul",
                        "instructions": "Is current volume toxic directional flow LPs should avoid (rather than organic fee-rich trading)?",
                    },
                    "recovery_hold": {
                        "type": "noul",
                        "instructions": "If out of range, is near-term mean reversion back into range likely enough to hold rather than rebalance?",
                    },
                    "regime_stress": {
                        "type": "noul",
                        "instructions": "Is this pool in systemic stress (manipulation, drain, spike shape) where new capital should pause?",
                    },
                }
            });
            let response = client
                .post(&self.endpoint)
                .timeout(self.timeout)
                .bearer_auth(&self.api_token)
                .json(&body)
                .send()
                .ok()?;
            if !response.status().is_success() {
                return None;
            }
            stress_score(response.json().ok()?)
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use std::io::{Read, Write};
        use std::net::TcpListener;
        use std::thread;

        fn serve_once(status: &str, body: &str) -> String {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let address = listener.local_addr().expect("address");
            let status = status.to_string();
            let body = body.to_string();
            thread::spawn(move || {
                let (mut socket, _) = listener.accept().expect("accept");
                let mut request = [0u8; 4096];
                let read = socket.read(&mut request).expect("read");
                let request = String::from_utf8_lossy(&request[..read]);
                assert!(request.starts_with("POST "));
                assert!(request
                    .to_lowercase()
                    .contains("authorization: bearer secret"));
                let content_length = request
                    .lines()
                    .find_map(|line| {
                        let (name, value) = line.split_once(':')?;
                        name.eq_ignore_ascii_case("content-length")
                            .then(|| value.trim().parse::<usize>().ok())
                            .flatten()
                    })
                    .unwrap_or(0);
                let header_end = request.find("\r\n\r\n").expect("header end");
                let received = request.len() - header_end - 4;
                let mut full_request = request.into_owned();
                if received < content_length {
                    let mut remaining = vec![0u8; content_length - received];
                    socket.read_exact(&mut remaining).expect("read body");
                    full_request.push_str(&String::from_utf8_lossy(&remaining));
                }
                // Clef-2 body: model id + the four-question set (TS parity).
                assert!(full_request.contains("\"clef-2\""), "body: {full_request}");
                assert!(
                    full_request.contains("deposit_pick"),
                    "body: {full_request}"
                );
                assert!(full_request.contains("toxic_flow"), "body: {full_request}");
                assert!(
                    full_request.contains("recovery_hold"),
                    "body: {full_request}"
                );
                assert!(
                    full_request.contains("regime_stress"),
                    "body: {full_request}"
                );
                write!(
                    socket,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
                .expect("write");
            });
            format!("http://{}", address)
        }

        #[test]
        fn http_consult_parses_rest_envelope_and_fails_open() {
            // Workers AI REST envelope: {result:{answers:{...}}}
            let url = serve_once(
                "200 OK",
                r#"{"result":{"answers":{"regime_stress":{"noul":0.72}}}}"#,
            );
            let client = HttpSystemOne::with_endpoint(true, &url, "secret", 1_000, 3);
            assert_eq!(client.consult(1), Some(0.72));
            assert_eq!(client.consult(3), None);

            // Direct envelope (no result wrapper) still parses.
            let url = serve_once("200 OK", r#"{"answers":{"regime_stress":{"noul":0.5}}}"#);
            let client = HttpSystemOne::with_endpoint(true, &url, "secret", 1_000, 3);
            assert_eq!(client.consult(1), Some(0.5));

            let invalid = serve_once(
                "200 OK",
                r#"{"result":{"answers":{"regime_stress":{"noul":2}}}}"#,
            );
            let client = HttpSystemOne::with_endpoint(true, &invalid, "secret", 1_000, 3);
            assert_eq!(client.consult(1), None);

            let limited = serve_once("429 Too Many Requests", "{}");
            let client = HttpSystemOne::with_endpoint(true, &limited, "secret", 1_000, 3);
            assert_eq!(client.consult(1), None);
        }

        #[test]
        fn endpoint_derives_from_account_id() {
            assert_eq!(
                systemone_endpoint("acct123"),
                "https://api.cloudflare.com/client/v4/accounts/acct123/ai/run/@cf/cloudflare/clef-2"
            );
            assert_eq!(
                systemone_endpoint("  acct123  "),
                systemone_endpoint("acct123")
            );
        }

        #[test]
        fn disabled_or_missing_credentials_never_calls_http() {
            // Disabled flag.
            let client = HttpSystemOne::new(false, "acct", "secret", 10, 3);
            assert_eq!(client.consult(1), None);
            // Missing account id (endpoint cannot be derived).
            let client = HttpSystemOne::new(true, "", "secret", 10, 3);
            assert_eq!(client.consult(1), None);
            // Missing API token.
            let client = HttpSystemOne::new(true, "acct", "", 10, 3);
            assert_eq!(client.consult(1), None);
            // Blank-whitespace credentials trim to missing.
            let client = HttpSystemOne::new(true, "  ", "  ", 10, 3);
            assert_eq!(client.consult(1), None);
        }
    }
}

/// Minimal `KEY=VALUE` loader for `.env` + paper profile env files.
/// Existing env wins (profile file never overrides an exported var).
fn load_env_file(path: &Path) {
    let Ok(text) = std::fs::read_to_string(path) else {
        return;
    };
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') || !line.contains('=') {
            continue;
        }
        let Some((k, v)) = line.split_once('=') else {
            continue;
        };
        let (k, v) = (k.trim(), v.trim().trim_matches('"'));
        if !k.is_empty() && env::var_os(k).is_none() {
            unsafe { env::set_var(k, v) };
        }
    }
}

/// Read-only positions count. Fail-open → 0 with a log line (paper shadow only).
fn positions_count(sqlite_path: &str) -> i64 {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; count=0");
            return 0;
        }
    };
    match conn.query_row("SELECT COUNT(*) FROM positions", [], |r| r.get(0)) {
        Ok(n) => n,
        Err(e) => {
            eprintln!("[prismd] positions count failed: {e}; count=0");
            0
        }
    }
}

/// Read-only OPEN positions count (not paper-exited, closed, or pending verification) — the denominator TS
/// enforces MAX_OPEN_POSITIONS against. Fail-open → 0 like `positions_count`
/// (which stays untouched for the existing tick log).
fn open_positions_count(sqlite_path: &str) -> i64 {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; open=0");
            return 0;
        }
    };
    match conn.query_row(
        "SELECT COUNT(*) FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL",
        [],
        |r| r.get(0),
    ) {
        Ok(n) => n,
        Err(e) => {
            eprintln!("[prismd] open positions count failed: {e}; open=0");
            0
        }
    }
}

/// Read-only per-pool OPEN counts (active rows grouped by pool) — the
/// denominator TS enforces MAX_POSITIONS_PER_POOL against. Fail-open → empty
/// (shadow logs nothing per-pool). Same connection pattern as the counters.
fn open_positions_per_pool(sqlite_path: &str) -> Vec<(String, i64)> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; per-pool=[]");
            return Vec::new();
        }
    };
    let mut stmt = match conn.prepare(
        "SELECT pool_address, COUNT(*) FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL GROUP BY pool_address",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] per-pool query prep failed: {e}; per-pool=[]");
            return Vec::new();
        }
    };
    let out: Vec<(String, i64)> =
        match stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            Ok(rows) => rows.flatten().collect(),
            Err(e) => {
                eprintln!("[prismd] per-pool query failed: {e}; per-pool=[]");
                Vec::new()
            }
        };
    out
}

/// Read-only per-pool OPEN exposure (`SUM(current_value_usd)`, `closed_at IS
/// NULL` grouped by pool) — the numerator TS enforces
/// MAX_PER_POOL_ALLOCATION_PCT against (aggregate currentValueUsd per pool
/// vs portfolio × pct). Fail-open → empty. NULL sums coerce to 0.0.
fn open_exposure_per_pool(sqlite_path: &str) -> Vec<(String, f64)> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; exposure=[]");
            return Vec::new();
        }
    };
    let mut stmt = match conn.prepare(
        "SELECT pool_address, COALESCE(SUM(current_value_usd), 0.0) FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL GROUP BY pool_address",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] exposure query prep failed: {e}; exposure=[]");
            return Vec::new();
        }
    };
    let out: Vec<(String, f64)> =
        match stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, f64>(1)?))) {
            Ok(rows) => rows.flatten().collect(),
            Err(e) => {
                eprintln!("[prismd] exposure query failed: {e}; exposure=[]");
                Vec::new()
            }
        };
    out
}

/// One closed position's contribution to the rolling halt window — mirror
/// of TS `ClosedRealizedPnlEntry` (engine/pnl-halt.ts). `closed_at` is the
/// `COALESCE(closed_at, paper_exited_at)` ms epoch (`None` = unknown
/// timestamp, which TS cannot prove post-baseline).
struct ClosedRealizedPnlEntry {
    realized_pnl_usd: Option<f64>,
    closed_at: Option<i64>,
}

/// Bound for closed-ledger scans (`read_closed_realized_pnl`,
/// `read_closed_pool_pnl_observations`): newest-first rows; enough for the
/// rolling halt window + per-pool kill-switch history without unbounded scans.
const CLOSED_LEDGER_READ_LIMIT: i64 = 5_000;

/// Native half of the rolling-PnL halt (gate 2a): trailing realized PnL over
/// the last `window` closed positions nets below `threshold` → halt new
/// ENTERs (EXIT/REBALANCE stay free). Mirrors TS
/// `rollingRealizedPnlHaltedFromCloses` ordering exactly: baseline filter
/// (closes at/before `since_closed_at_ms` excluded; unknown `closed_at`
/// excluded only while a baseline is active), then null/non-finite realized
/// filter, then take the most-recent `window` KNOWN values — unknowns never
/// consume window slots. Window = max(1, window); empty known window →
/// false (fail-open cold start). `None` baseline = legacy whole-ledger
/// window (an i64 baseline is always finite, matching TS `baselineSince`).
/// Pure on inputs — the tick feeds it rows from `read_closed_realized_pnl`
/// + the override baseline from `read_realized_pnl_halt_baseline` below.
fn rolling_realized_pnl_halted(
    closes: &[ClosedRealizedPnlEntry],
    window: i64,
    threshold_usd: f64,
    since_closed_at_ms: Option<i64>,
) -> bool {
    let w = window.max(1) as usize;
    let known: Vec<f64> = closes
        .iter()
        .filter(|c| match since_closed_at_ms {
            None => true,
            Some(baseline) => c.closed_at.is_some_and(|t| t > baseline),
        })
        .filter_map(|c| c.realized_pnl_usd)
        .filter(|v| v.is_finite())
        .take(w)
        .collect();
    if known.is_empty() {
        return false;
    }
    known.iter().sum::<f64>() < threshold_usd
}

/// Parse the persisted override baseline (ms epoch text) — mirror of TS
/// `parseRealizedPnlHaltOverrideBaseline`: absent/blank/non-numeric/
/// non-positive/non-finite → `None` (no override; a corrupt metadata value
/// must never silently widen/narrow the halt window). TS parses via
/// `Number(...)`; the f64→i64 cast is exact for integer-ms timestamps.
fn parse_realized_pnl_halt_override_baseline(raw: Option<&str>) -> Option<i64> {
    let trimmed = raw?.trim();
    if trimmed.is_empty() {
        return None;
    }
    let v: f64 = trimmed.parse().ok()?;
    if v.is_finite() && v > 0.0 {
        Some(v as i64)
    } else {
        None
    }
}

/// Read-only closed realized PnL + close time, newest-first (matches
/// `getClosedPositions`: `closed_at/paper_exited_at IS NOT NULL` ordered by
/// `COALESCE(closed_at, paper_exited_at) DESC`; TS feeds the halt
/// `closedAt ?? paperExitedAt`, the same coalesce). Fail-open → empty (= no
/// halt, cold start never freezes). NULL realized → None (filtered by the
/// math like TS filters null/undefined/non-finite).
fn read_closed_realized_pnl(sqlite_path: &str) -> Vec<ClosedRealizedPnlEntry> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; halt-pnl=[]");
            return Vec::new();
        }
    };
    let mut stmt = match conn.prepare(
        "SELECT realized_pnl_usd, COALESCE(closed_at, paper_exited_at) FROM positions WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL) AND entry_overhead_usd > 0 ORDER BY COALESCE(closed_at, paper_exited_at) DESC LIMIT ?1",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] halt-pnl query prep failed: {e}; halt-pnl=[]");
            return Vec::new();
        }
    };
    let out: Vec<ClosedRealizedPnlEntry> =
        match stmt.query_map(rusqlite::params![CLOSED_LEDGER_READ_LIMIT], |r| {
            Ok(ClosedRealizedPnlEntry {
                realized_pnl_usd: r.get::<_, Option<f64>>(0)?,
                closed_at: r.get::<_, Option<i64>>(1)?,
            })
        }) {
            Ok(rows) => rows.flatten().collect(),
            Err(e) => {
                eprintln!("[prismd] halt-pnl query failed: {e}; halt-pnl=[]");
                Vec::new()
            }
        };
    out
}

/// Read-only operator-override baseline (`metadata.
/// realized_pnl_halt_override_at`, written by `prism resume --pnl-halt`) —
/// mirror of the TS read in `evaluateCycleRealizedPnlHalt`. Fail-open →
/// `None` (missing/unreadable/corrupt baseline = legacy whole-ledger
/// window, never silently widened/narrowed).
fn read_realized_pnl_halt_baseline(sqlite_path: &str) -> Option<i64> {
    let conn = open_read(sqlite_path).ok()?;
    let raw: String = conn
        .query_row(
            "SELECT value FROM metadata WHERE key = 'realized_pnl_halt_override_at'",
            [],
            |r| r.get(0),
        )
        .ok()?;
    parse_realized_pnl_halt_override_baseline(Some(&raw))
}

/// One closed position feeding the pool kill switch — mirror of TS
/// `PoolPnlObservation` (engine/pool-pnl-kill-switch.ts). Rows arrive
/// newest-first from `read_closed_pool_pnl_observations` (TS
/// `getClosedPositions` ordering).
struct PoolPnlObservation {
    position_id: String,
    pool_address: String,
    realized_pnl_usd: Option<f64>,
}

/// A tripped pool — mirror of TS `PoolPnlKillSwitchTrip`.
struct PoolPnlKillSwitchTrip {
    pool_address: String,
    position_ids: Vec<String>,
    realized_pnl_usd: f64,
}

/// Mirror of TS `findPoolPnlKillSwitchTrips`: group by pool (first-seen
/// order, like the TS Map), drop null/non-finite realized values BEFORE
/// taking the newest `max(1, min_closed_positions)` known closes
/// (unknowns never consume window slots — the AX-M filter-first rule),
/// trip when their sum is strictly below `threshold_usd`. Fails open on
/// incomplete ledger data: fewer than N known closes never trips.
fn find_pool_pnl_kill_switch_trips(
    observations: &[PoolPnlObservation],
    min_closed_positions: i64,
    threshold_usd: f64,
) -> Vec<PoolPnlKillSwitchTrip> {
    let n = min_closed_positions.max(1) as usize;
    let mut by_pool: Vec<(String, Vec<&PoolPnlObservation>)> = Vec::new();
    for observation in observations {
        match by_pool
            .iter_mut()
            .find(|(pool, _)| pool == &observation.pool_address)
        {
            Some((_, list)) => list.push(observation),
            None => by_pool.push((observation.pool_address.clone(), vec![observation])),
        }
    }
    let mut trips = Vec::new();
    for (pool_address, pool_observations) in by_pool {
        let known: Vec<&PoolPnlObservation> = pool_observations
            .into_iter()
            .filter(|o| o.realized_pnl_usd.is_some_and(|v| v.is_finite()))
            .collect();
        if known.len() < n {
            continue;
        }
        let trailing = &known[..n];
        let realized_pnl_usd: f64 = trailing.iter().filter_map(|o| o.realized_pnl_usd).sum();
        if realized_pnl_usd < threshold_usd {
            trips.push(PoolPnlKillSwitchTrip {
                pool_address,
                position_ids: trailing
                    .iter()
                    .map(|observation| observation.position_id.clone())
                    .collect(),
                realized_pnl_usd,
            });
        }
    }
    trips
}

/// Mirror of TS `findConsecutiveLossTrips` (AX-X): per-pool streak of
/// consecutive PRICED losing closes from the newest backward. Unknown /
/// non-finite realized values are filtered BEFORE counting (they neither
/// count nor break the streak — same valued-only invariant as the
/// trailing-sum mirror above); a priced non-loss (>= 0) resets. Trips at
/// `max_consec_losses` or more; `<= 0` disables.
fn find_consecutive_loss_trips(
    observations: &[PoolPnlObservation],
    max_consec_losses: i64,
) -> Vec<PoolPnlKillSwitchTrip> {
    if max_consec_losses <= 0 {
        return Vec::new();
    }
    let need = max_consec_losses as usize;
    let mut by_pool: Vec<(String, Vec<&PoolPnlObservation>)> = Vec::new();
    for observation in observations {
        match by_pool
            .iter_mut()
            .find(|(pool, _)| pool == &observation.pool_address)
        {
            Some((_, list)) => list.push(observation),
            None => by_pool.push((observation.pool_address.clone(), vec![observation])),
        }
    }
    let mut trips = Vec::new();
    for (pool_address, pool_observations) in by_pool {
        let mut streak_ids: Vec<String> = Vec::new();
        let mut streak_pnl = 0.0_f64;
        for observation in pool_observations {
            let Some(value) = observation.realized_pnl_usd else {
                continue;
            };
            if !value.is_finite() {
                continue;
            }
            if value >= 0.0 {
                break;
            }
            streak_ids.push(observation.position_id.clone());
            streak_pnl += value;
        }
        if streak_ids.len() >= need {
            trips.push(PoolPnlKillSwitchTrip {
                pool_address,
                position_ids: streak_ids,
                realized_pnl_usd: streak_pnl,
            });
        }
    }
    trips
}

/// Mirror of TS `shouldSkipKillSwitchRearm` (engine/program.ts): skip
/// when the persisted cooldown already carries this exact observation
/// marker (same trailing window — an expired cooldown must not re-arm
/// forever from the unchanged stale ledger), or already runs at least
/// to `desired_until`. `existing` is (reason, cooldown_until).
fn should_skip_kill_switch_rearm(
    existing: Option<(&str, i64)>,
    observation_marker: &str,
    desired_until: i64,
) -> bool {
    let Some((reason, until)) = existing else {
        return false;
    };
    if reason.starts_with(observation_marker) {
        return true;
    }
    until >= desired_until
}

/// Built cooldown row — mirror of TS `buildKillSwitchCooldown` return.
struct KillSwitchCooldown {
    pool_address: String,
    cooldown_until: i64,
    reason: String,
    consecutive_oor_exits: i64,
}

/// Mirror of TS `buildKillSwitchCooldown` (engine/program.ts): until is
/// max(existing, desired); the reason pins the observation marker plus
/// the trailing window; the OOR counter carries through unchanged.
/// `existing` is (cooldown_until, consecutive_oor_exits). TS's
/// `thresholdUsd ?? -15` tail is unreachable here: the host config
/// always resolves a concrete threshold (default -15).
fn build_kill_switch_cooldown(
    pool_address: &str,
    trip_position_ids_len: usize,
    trip_realized_pnl_usd: f64,
    existing: Option<(i64, i64)>,
    desired_until: i64,
    threshold_usd: f64,
    observation_marker: &str,
) -> KillSwitchCooldown {
    let (existing_until, consecutive_oor_exits) = existing.unwrap_or((0, 0));
    KillSwitchCooldown {
        pool_address: pool_address.to_string(),
        cooldown_until: existing_until.max(desired_until),
        reason: format!(
            "{observation_marker} trailing {trip_position_ids_len} known closes \
             net ${trip_realized_pnl_usd:.2} below ${threshold_usd:.2}"
        ),
        consecutive_oor_exits,
    }
}

/// Read-only closed-position observations for the kill switch,
/// newest-first (same source + ordering as `read_closed_realized_pnl` /
/// TS `getClosedPositions`). Fail-open → empty (no trips), matching the
/// TS per-cycle read's `Effect.catch(() => [])`.
fn read_closed_pool_pnl_observations(sqlite_path: &str) -> Vec<PoolPnlObservation> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; pool-pnl=[]");
            return Vec::new();
        }
    };
    let mut stmt = match conn.prepare(
        "SELECT position_id, pool_address, realized_pnl_usd FROM positions WHERE (closed_at IS NOT NULL OR paper_exited_at IS NOT NULL) AND entry_overhead_usd > 0 ORDER BY COALESCE(closed_at, paper_exited_at) DESC LIMIT ?1",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] pool-pnl query prep failed: {e}; pool-pnl=[]");
            return Vec::new();
        }
    };
    let out: Vec<PoolPnlObservation> =
        match stmt.query_map(rusqlite::params![CLOSED_LEDGER_READ_LIMIT], |r| {
            Ok(PoolPnlObservation {
                position_id: r.get::<_, String>(0)?,
                pool_address: r.get::<_, String>(1)?,
                realized_pnl_usd: r.get::<_, Option<f64>>(2)?,
            })
        }) {
            Ok(rows) => rows.flatten().collect(),
            Err(e) => {
                eprintln!("[prismd] pool-pnl query failed: {e}; pool-pnl=[]");
                Vec::new()
            }
        };
    out
}

/// Live evolution state: current banded floors from `metadata` (TS
/// `getEvolvedThresholds`: `evolved_min_fee_il_ratio` /
/// `evolved_volume_auth_threshold` / `evolved_min_bin_utilization`; absent any
/// row → `None` = fall back to config floors) + closed-outcome count from
/// `signal_snapshots` (TS `getClosedPositionOutcomes`: outcome recorded, any
/// ENTER/HOLD action). Fail-open → `None`/0, matching the TS early-return
/// below `evolutionInterval` (program.ts:6032-6042).
struct EvolveState {
    fee_floor: Option<f64>,
    auth_floor: Option<f64>,
    util_floor: Option<f64>,
    outcome_count: i64,
}

fn read_evolve_state(sqlite_path: &str) -> EvolveState {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; evolve=none");
            return EvolveState {
                fee_floor: None,
                auth_floor: None,
                util_floor: None,
                outcome_count: 0,
            };
        }
    };
    let meta = |k: &str| -> Option<f64> {
        conn.query_row("SELECT value FROM metadata WHERE key = ?1", [&k], |r| {
            r.get::<_, String>(0)
        })
        .ok()?
        .trim()
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite())
    };
    let outcome_count: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM signal_snapshots WHERE outcome_recorded_at IS NOT NULL AND outcome_pnl_usd IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .unwrap_or(0);
    EvolveState {
        fee_floor: meta("evolved_min_fee_il_ratio"),
        auth_floor: meta("evolved_volume_auth_threshold"),
        util_floor: meta("evolved_min_bin_utilization"),
        outcome_count,
    }
}
/// Read-only paper-days accumulator (`metadata.paperTradingDaysAccumulated`,
/// program.ts:5980-6013) — the F6 validation gate's days leg. Fail-open →
/// `None` (missing/unparseable/non-finite → unknown, never flags).
fn read_paper_days(sqlite_path: &str) -> Option<f64> {
    let conn = open_read(sqlite_path).ok()?;
    let raw: String = conn
        .query_row(
            "SELECT value FROM metadata WHERE key = 'paperTradingDaysAccumulated'",
            [],
            |r| r.get(0),
        )
        .ok()?;
    let v: f64 = raw.trim().parse().ok()?;
    if v.is_finite() {
        Some(v)
    } else {
        None
    }
}

/// Host-owned ledger writes enabled? Default OFF so a plain
/// `prismd --ticks N` against a live book stays byte-identical (the
/// twin-copy discipline); twin runs opt in. Non-empty value required —
/// `PRISMD_HOST_LEDGER=""` does not silently enable writes. Gates BOTH
/// host-owned writers: `prismd_shadow_log` decision rows and
/// `prismd_pool_history` price rows (wave 99).
fn host_ledger_writes_enabled() -> bool {
    env::var_os("PRISMD_HOST_LEDGER").is_some_and(|v| !v.is_empty())
}

/// Append one tick's per-pool price rows — the host-owned price history for
/// the flag-gated twin/compare path only (wave 99; the live drift anchor +
/// TA window read TS `pool_snapshots` since the read-only retarget, so this
/// writer feeds nothing live). Host-owned table, additive, nothing in the TS
/// engine reads it — the wave-88 cutover contract. Gated at the call site by
/// `host_ledger_writes_enabled()`; fail-open like the shadow seam (a history
/// that cannot write never fails the tick). Pools without a price this tick
/// are simply absent — the window tolerates gaps like any cold start.
/// Bounded by `retention_days` (TS SNAPSHOT_RETENTION_DAYS, default 14):
/// every write also prunes rows older than the cutoff — an indexed no-op on
/// most ticks, where TS sweeps once per day; same retention, less state.
fn write_pool_history(sqlite_path: &str, rows: &[(String, f64)], retention_days: i64) {
    let conn = match open_write(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] pool-history open failed: {e} (dropped)");
            return;
        }
    };
    if let Err(e) = conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS prismd_pool_history (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             pool_address TEXT NOT NULL,
             timestamp INTEGER NOT NULL,
             current_price REAL NOT NULL
         );
         CREATE INDEX IF NOT EXISTS idx_prismd_pool_history_pool_ts
             ON prismd_pool_history(pool_address, timestamp);",
    ) {
        eprintln!("[prismd] pool-history create failed: {e} (dropped)");
        return;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut stmt = match conn.prepare(
        "INSERT INTO prismd_pool_history (pool_address, timestamp, current_price) VALUES (?1, ?2, ?3)",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] pool-history prepare failed: {e} (dropped)");
            return;
        }
    };
    let mut warned = false;
    for (pool, price) in rows {
        if let Err(e) = stmt.execute(rusqlite::params![pool, now_ms, price]) {
            if !warned {
                eprintln!("[prismd] pool-history insert failed: {e} (remaining rows dropped)");
                warned = true;
            }
        }
    }
    // Retention sweep: TS prunes pool_snapshots once per day; the host
    // prunes on every write — indexed, a no-op on healthy ticks, no
    // bookkeeping state to go stale (advisory-bounded mirror).
    let cutoff = now_ms.saturating_sub(retention_days.max(1).saturating_mul(86_400_000));
    if let Err(e) = conn.execute(
        "DELETE FROM prismd_pool_history WHERE timestamp < ?1",
        rusqlite::params![cutoff],
    ) {
        eprintln!("[prismd] pool-history prune failed: {e} (rows age one more day)");
    }
    harden_sqlite_permissions(Path::new(sqlite_path));
}

/// Host-owned shadow log retention: 14 days + 50k rows max, pruned on write.
const SHADOW_LOG_RETENTION_MS: i64 = 14 * 86_400_000;
const SHADOW_LOG_MAX_ROWS: i64 = 50_000;

fn prune_shadow_log(conn: &rusqlite::Connection, now_ms: i64) -> rusqlite::Result<()> {
    let cutoff = now_ms.saturating_sub(SHADOW_LOG_RETENTION_MS);
    conn.execute(
        "DELETE FROM prismd_shadow_log WHERE created_at < ?1",
        rusqlite::params![cutoff],
    )?;
    conn.execute(
        "DELETE FROM prismd_shadow_log WHERE id <= (SELECT id FROM prismd_shadow_log ORDER BY id DESC LIMIT 1 OFFSET ?1)",
        rusqlite::params![SHADOW_LOG_MAX_ROWS],
    )?;
    Ok(())
}

/// WRITE SEAM (first non-shadow host capability): persist one shadow
/// observation row so a `prismd` run leaves an auditable trace without
/// touching any TS-owned table. Table is host-owned (`prismd_shadow_log`),
/// created on demand, and NOTHING in the TS engine reads it — the cutover
/// contract is that the host may accumulate its own ledger before it is
/// allowed to write TS tables. Shadow-only: the tick calls this with its
/// own computed verdicts; it never gates an ENTER/EXIT.
/// Fail-open: any error is logged once and dropped (a shadow that cannot
/// write must never fail the tick).
fn write_shadow_observation(sqlite_path: &str, tick: u64, decision: &str) {
    let conn = match open_write(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] shadow-log open failed: {e} (dropped)");
            return;
        }
    };
    if let Err(e) = conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS prismd_shadow_log (
             id INTEGER PRIMARY KEY AUTOINCREMENT,
             tick INTEGER NOT NULL,
             decision TEXT NOT NULL,
             created_at INTEGER NOT NULL
         );",
    ) {
        eprintln!("[prismd] shadow-log create failed: {e} (dropped)");
        return;
    }
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    if let Err(e) = conn.execute(
        "INSERT INTO prismd_shadow_log (tick, decision, created_at) VALUES (?1, ?2, ?3)",
        rusqlite::params![tick as i64, decision, now_ms],
    ) {
        eprintln!("[prismd] shadow-log insert failed: {e} (dropped)");
    }
    if let Err(e) = prune_shadow_log(&conn, now_ms) {
        eprintln!("[prismd] shadow-log prune failed: {e} (bounded on next write)");
    }
    harden_sqlite_permissions(Path::new(sqlite_path));
}
/// Native half of the evolution shadow: mean-normalized winner-vs-loser lift
/// for one signal. Mirrors `engine/strategy-service.ts` `computeSignalLift`
/// (winners pnl>0 vs losers pnl≤0; 0 when either side empty; range-normalized
/// by max(|winMean|,|loseMean|,1e-9)). `None` on empty/non-finite — the Lean
/// `evolve_thr up` flag simply stays false and the leg holds.
fn signal_lift(signals: &[(f64, f64)]) -> Option<f64> {
    let (mut sw, mut nw, mut sl, mut nl) = (0.0, 0i64, 0.0, 0i64);
    for (v, pnl) in signals {
        if !v.is_finite() || !pnl.is_finite() {
            return None;
        }
        if *pnl > 0.0 {
            sw += v;
            nw += 1;
        } else {
            sl += v;
            nl += 1;
        }
    }
    if nw == 0 || nl == 0 {
        return None;
    }
    let (wm, lm) = (sw / nw as f64, sl / nl as f64);
    Some((wm - lm) / wm.abs().max(lm.abs()).max(1e-9))
}

/// predicate in `engine/program.ts` `checkFeeIlExit` (program.ts:10788-10792)
/// — NOT its hold-bias override, which stays TS-only. `ratio` comes from the
/// tick's HOST-COMPUTED `ratios` map (wave 100: chain BinArray concentration,
/// stats-map fees/TVL, and the host's own price-history drift anchor via
/// `compute_fee_il_ratio`; `None` when any input is cold, exactly TS's
/// fall-throughs). TS-written `signal_snapshots.fee_il_ratio` is no longer
/// read. `known` comes from the tick's live
/// datapi `stats_by_pool` map — presence = datapi answered this tick — and the
/// host observes its own statsSource, never
/// TS-persisted `pool_snapshots.stats_source` (wave 94).
struct FeeIlShadow {
    position_id: String,
    pool_address: String,
    /// "datapi answered for this pool THIS tick" — the measured-fee flag
    /// (`feeIlRatioKnown`/the accrual gate are datapi-only in TS; absent
    /// from the map → false, unknown).
    known: bool,
    mature: bool,
    ratio: Option<f64>,
    /// `position_pubkey IS NOT NULL` — mirrors `pos.positionPubKey != null`,
    /// the "onchain" leg of the paper-accrual guard (program.ts:10197-10202).
    onchain: bool,
    /// Net active-bin drift in bins (last − first over the pool's chain-fed
    /// ring); `None` when the ring is absent or has fewer than 2 samples
    /// (cold start → TS `netDriftBins = 0`, never rejects). Exact mirror of
    /// `resolvePoolDriftMetrics` (program.ts:9811-9832): TS's in-memory
    /// binHistory — wave 95 retired the persisted-snapshot proxy.
    net_drift_bins: Option<f64>,
    /// Ledger mark-PnL inputs for the loss-cap shadow (all `None` when the
    /// row lacks them → `danger=None`, never fires). Mirrors
    /// `engine/position-loss-cap.ts` `positionMarkPnlUsd` (current + claimed
    /// fees + rewards − deposited; deposited must be > 0).
    deposited_usd: Option<f64>,
    current_value_usd: Option<f64>,
    fees_claimed_usd: Option<f64>,
    rewards_claimed_usd: Option<f64>,
    /// IL-dominance shadow inputs (program.ts:10264-10297): entry X/Y USD +
    /// entry price (HODL benchmark legs) + OOR clock. `None` when the row
    /// lacks them → skip (fail-open, never fires).
    entry_amount_x_usd: Option<f64>,
    entry_amount_y_usd: Option<f64>,
    entry_price_usd: Option<f64>,
    out_of_range_since: Option<i64>,
    /// Band legs for the band-health shadow (gate-7 shape without a
    /// proposal): stored `lower_bin_id` / `upper_bin_id` per open position
    /// (`None` when the row lacks them → skipped). The ACTIVE side of every
    /// containment/drift check comes from the chain-fed ring at the tick
    /// (TS `pool.activeBinId`), never from the position row — its stored
    /// `active_bin_id` was set once at entry/rebalance and never refreshed.
    lower_bin_id: Option<i64>,
    upper_bin_id: Option<i64>,
    /// Gas-gate shadow inputs (F1): pool TVL + 24h fees from the tick's
    /// datapi map (wave 97 — same measured read that drives `known`;
    /// `None` when the fetch failed → `daily=None`, never flags; TS would
    /// fall through to gecko here, wave 98). Position share × pool fees =
    /// position daily fees, mirroring program.ts:11494-11500.
    pool_tvl_usd: Option<f64>,
    pool_fees_24h_usd: Option<f64>,
    /// Range-width shadow inputs: `pool_config.bin_step` + `current_price`
    /// from the same datapi map (wave 97; `None`/absent → tier/coverage
    /// fall back, never acts) — measured, not the persisted latest row.
    pool_bin_step: Option<i64>,
    pool_current_price: Option<f64>,
    /// TA-exhaustion shadow input: up to 35 newest TS `pool_snapshots`
    /// `current_price` closes, newest-first (RSI/BB/MACD need ordered
    /// history; short/empty → TA no-vote, fail-open like TS's
    /// TA_EXHAUSTION_MIN_POINTS floor). Pure read-only — the same rows TS's
    /// own `readTaCloses` feeds its indicator (program.ts:10646).
    ta_closes_newest_first: Option<Vec<f64>>,
    /// Recovery-gate shadow input (F4): up to `oor_recovery_lookback` newest
    /// chain-sampled bins for the position's pool, newest-first → reversed to
    /// oldest-first at the tick (matches TS push order). `None`/short →
    /// prob 0.5, never holds alone (fail-open). Windowed from the same
    /// chain-fed ring as drift (program.ts:11670-11678).
    recovery_bins_newest_first: Option<Vec<i64>>,
    /// Vol-window shadow input: up to the `volatilityLookback` newest
    /// chain-sampled bins for the position's pool, newest-first (stddev is
    /// order-free; its FIRST element is also this tick's live active bin).
    /// `None`/short → stddev 0.0, never fires alone (fail-open). Same ring
    /// as drift, sliced to max(2, volatilityLookback) like TS
    /// (program.ts:9824-9828).
    vol_bins_newest_first: Option<Vec<i64>>,
    /// per open position (grace = count >= OOR_GRACE_PERIOD_CYCLES, like TS
    /// program.ts:11628). `None`/0-clock → cold start, never blocks.
    last_rebalance_at_ms: Option<i64>,
    oor_cycle_count: Option<i64>,
}
/// `bin_rings`: the tick's chain-fed per-pool binHistory rings (chrono,
/// pre-capped at TS `binHistoryCap = max(volatilityLookback, oorRecovery, 2)`
/// — program.ts:5931-5935 — at push). Wave 95 replaced the three
/// `pool_snapshots.active_bin_id` queries: every bin-history leg now derives
/// from the host's OWN live samples, TS's in-memory mechanism. Absent pool /
/// short ring → `None` = cold start (TS matches: <2 points → no drift,
/// empty → no windows → fail-open defaults).
#[allow(clippy::too_many_arguments)]
fn fee_il_shadows_capped(
    sqlite_path: &str,
    min_yield_exit_age_ms: i64,
    bin_rings: &std::collections::HashMap<String, Vec<i64>>,
    recovery_lookback: i64,
    vol_lookback: i64,
    stats_by_pool: &std::collections::HashMap<String, PoolStatEntry>,
    ratios: &std::collections::HashMap<String, f64>,
    scan_interval_ms: u64,
) -> Vec<FeeIlShadow> {
    let conn = match open_read(sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] sqlite open {sqlite_path} failed: {e}; fee_il_shadows=[]");
            return Vec::new();
        }
    };
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut stmt = match conn.prepare(
        "SELECT position_id, pool_address, timestamp, position_pubkey, deposited_usd, current_value_usd, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd, lower_bin_id, upper_bin_id, last_rebalance_at, oor_cycle_count FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL",
    ) {
        Ok(s) => s,
        Err(e) => {
            eprintln!("[prismd] fee_il_shadows query prep failed: {e}; fee_il_shadows=[]");
            return Vec::new();
        }
    };
    let rows = match stmt.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, i64>(2)?,
            r.get::<_, Option<String>>(3)?,
            r.get::<_, Option<f64>>(4)?,
            r.get::<_, Option<f64>>(5)?,
            r.get::<_, Option<f64>>(6)?,
            r.get::<_, Option<f64>>(7)?,
            r.get::<_, Option<i64>>(8)?,
            r.get::<_, Option<i64>>(9)?,
            r.get::<_, Option<i64>>(10)?,
            r.get::<_, Option<i64>>(11)?,
        ))
    }) {
        Ok(r) => r,
        Err(e) => {
            eprintln!("[prismd] fee_il_shadows query failed: {e}; fee_il_shadows=[]");
            return Vec::new();
        }
    };
    rows.flatten()
        .map(
            |(position_id, pool_address, ts, position_pubkey, deposited_usd, current_value_usd, fees_claimed_usd, rewards_claimed_usd, lower_bin_id, upper_bin_id, last_rebalance_at_ms, oor_cycle_count)| {
            // Host-computed ratio (wave 100) — no signal_snapshots read.
            let ratio = ratios.get(&pool_address).copied();
            // IL-dominance legs (program.ts:10264-10297): entry X/Y + entry
            // price + OOR clock, tolerant side query — pre-v16 rows or old DBs
            // without the columns read NULL → None legs, never break the tick.
            let (entry_amount_x_usd, entry_amount_y_usd, entry_price_usd, out_of_range_since): (
                Option<f64>,
                Option<f64>,
                Option<f64>,
                Option<i64>,
            ) = conn
                .query_row(
                    "SELECT entry_amount_x_usd, entry_amount_y_usd, entry_price_usd, out_of_range_since FROM positions WHERE position_id = ?1",
                    [&position_id],
                    |r| {
                        Ok((
                            r.get(0).ok(),
                            r.get(1).ok(),
                            r.get(2).ok(),
                            r.get(3).ok(),
                        ))
                    },
                )
                .unwrap_or((None, None, None, None));
            // Tolerant: empty on DB error → TA no-vote (fail-open).
            // TA closes: TS's own `pool_snapshots.current_price` newest-first
            // — the `readTaCloses` twin (program.ts:10646): trailing window
            // max(1h, 35×2 scan intervals) over MEASURED sources only
            // (datapi/geckoterminal — heuristic rows never vote); stale async
            // ticks are excluded by `timestamp >= cutoff`, so a frozen book
            // no-votes exactly where TS's `taWindowMs` ends. Short/empty →
            // None → TA no-vote, fail-open like TS's short-floor.
            let ta_window_ms: i64 = TA_EXHAUSTION_MIN_POINTS
                .saturating_mul(2)
                .saturating_mul(scan_interval_ms as i64)
                .max(3_600_000);
            let ta_closes_newest_first: Option<Vec<f64>> = (|| {
                let mut stmt = conn
                    .prepare(
                        "SELECT current_price FROM pool_snapshots WHERE pool_address = ?1 AND timestamp >= ?2 AND stats_source IN ('datapi','geckoterminal') ORDER BY timestamp DESC LIMIT 35",
                    )
                    .ok()?;
                let closes: Vec<f64> = stmt
                    .query_map(
                        rusqlite::params![pool_address, now_ms.saturating_sub(ta_window_ms)],
                        |r| r.get(0),
                    )
                    .ok()?
                    .flatten()
                    .collect();
                if closes.is_empty() { None } else { Some(closes) }
            })();
            // Bin-history legs derive from the host's OWN chain-fed rings
            // (wave 95) — TS's in-memory binHistory mechanism, pre-capped at
            // push. Absent/short → None = cold start (TS matches: <2 points
            // → no drift; empty → no windows → fail-open defaults).
            let ring: Option<&Vec<i64>> = bin_rings.get(&pool_address);
            let net_drift_bins: Option<f64> = ring.and_then(|r| {
                if r.len() >= 2 {
                    Some((r[r.len() - 1] - r[0]) as f64)
                } else {
                    None
                }
            });
            let window = |n: i64| -> Option<Vec<i64>> {
                let r = ring?;
                if r.is_empty() {
                    return None;
                }
                let start = r.len().saturating_sub(n.max(2) as usize);
                Some(r[start..].iter().rev().copied().collect())
            };
            let recovery_bins_newest_first = window(recovery_lookback);
            let vol_bins_newest_first = window(vol_lookback);
            // Precomputed: field-init order would move `pool_address` into
            // the struct before later fields could borrow it. One map read
            // feeds EVERY stat leg — `known` requires `measured` (datapi
            // presence ONLY: a gecko-overlay entry carries legs but must
            // never set the datapi-only flag), legs fail open on absent
            // pools. bin_step prefers the chain value (TS's source).
            let stats = stats_by_pool.get(&pool_address);
            let known = stats.is_some_and(|e| e.measured);
            let pool_tvl_usd = stats.map(|s| s.tvl_usd);
            let pool_fees_24h_usd = stats.map(|s| s.fees_24h_usd);
            let pool_bin_step = stats.and_then(|s| s.bin_step);
            let pool_current_price = stats.and_then(|s| s.current_price);
            FeeIlShadow {
                position_id,
                pool_address,
                known,
                mature: now_ms.saturating_sub(ts) >= min_yield_exit_age_ms,
                onchain: position_pubkey.is_some(),
                ratio,
                net_drift_bins,
                deposited_usd,
                current_value_usd,
                fees_claimed_usd,
                rewards_claimed_usd,
                entry_amount_x_usd,
                entry_amount_y_usd,
                entry_price_usd,
                out_of_range_since,
                lower_bin_id,
                upper_bin_id,
                pool_tvl_usd,
                pool_fees_24h_usd,
                pool_bin_step,
                pool_current_price,
                ta_closes_newest_first,
                recovery_bins_newest_first,
                vol_bins_newest_first,
                last_rebalance_at_ms,
                oor_cycle_count,
            }
        })
        .collect()
}

fn tick(cfg: &config::Config, n: u64) {
    use crate::systemone::SystemOneClient;
    let count = positions_count(&cfg.sqlite_path);
    // System One soft consult. Full-book and disabled/missing-credential cases skip HTTP.
    let systemone: Option<f64> = systemone::HttpSystemOne::new(
        cfg.systemone_enabled,
        &cfg.cloudflare_account_id,
        &cfg.cloudflare_api_token,
        cfg.systemone_timeout_ms,
        cfg.max_open_positions,
    )
    .consult(count);
    // EXIT path stays ungated regardless of soft signals.
    debug_assert!(exit_approved());
    println!("[prismd] tick={n} positions={count} systemone={systemone:?} exit_free=true");
    // Rolling-PnL halt shadow (gate 2a): computed ONCE per tick from the
    // closed-position ledger like TS `evaluateCycleRealizedPnlHalt` — while
    // halted, TS pauses every new-capital ENTER (EXIT/REBALANCE stay free).
    // Fail-open: disabled flag → false; DB failure → empty → false (cold
    // start never freezes). Observational only — never blocks.
    let halt_closes = read_closed_realized_pnl(&cfg.sqlite_path);
    let halt_baseline = read_realized_pnl_halt_baseline(&cfg.sqlite_path);
    let halted = cfg.realized_pnl_halt_enabled
        && rolling_realized_pnl_halted(
            &halt_closes,
            cfg.realized_pnl_halt_window,
            cfg.realized_pnl_halt_threshold_usd,
            halt_baseline,
        );
    println!(
        "[prismd] halt enabled={} window={} threshold_usd={} closed={} halted={halted} (observational)",
        cfg.realized_pnl_halt_enabled, cfg.realized_pnl_halt_window, cfg.realized_pnl_halt_threshold_usd, halt_closes.len()
    );
    // Open-capacity shadow: would TS admit one more ENTER this tick? `open`
    // counts only active rows (the same rows the TS cap enforces
    // against); `at_capacity = open >= max`. Observational only — the host
    // admits no candidates yet, so this never blocks anything.
    let open = open_positions_count(&cfg.sqlite_path);
    let at_capacity = open >= cfg.max_open_positions;
    println!(
        "[prismd] capacity open={open} max={} at_capacity={at_capacity} (observational)",
        cfg.max_open_positions
    );
    // Per-pool capacity shadow: the fullest pool answers headroom the same
    // way TS enforces MAX_POSITIONS_PER_POOL (at most one ENTER per pool per
    // cycle, up to the per-pool cap). Observational only — never blocks.
    let mut per_pool = open_positions_per_pool(&cfg.sqlite_path);
    per_pool.sort_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
    // Aggregates over ALL pools (not just the fullest): `pools` answers how
    // many distinct pools hold open positions, `capped` how many sit at the
    // per-pool cap — the pass-bar's pool-level compare without grepping
    // per-pool lines. Observational only — never blocks.
    let pools = per_pool.len() as i64;
    let capped = per_pool
        .iter()
        .filter(|(_, c)| *c >= cfg.max_positions_per_pool)
        .count() as i64;
    if let Some((pool, n)) = per_pool.first() {
        println!(
            "[prismd] pool-capacity pools={pools} capped={capped} pool={pool} open={n} max={} at_capacity={} (observational)",
            cfg.max_positions_per_pool,
            *n >= cfg.max_positions_per_pool
        );
    }
    // Per-pool allocation shadow: mirrors gate 6's aggregate exposure check
    // (checkPositionSizeGate: existingPoolExposureUsd vs portfolio × pct).
    // Answers the fullest pool's share and headroom for a MAX_ENTRY_SIZE_USD
    // ENTER — the same `maxSize` math TS clamps sizing with. Observational
    // only — never blocks (TS owns sizing until parity green).
    let exposure = open_exposure_per_pool(&cfg.sqlite_path);
    if let Some((pool, pool_exposure)) = exposure
        .iter()
        .max_by(|a, b| a.1.partial_cmp(&b.1).unwrap_or(std::cmp::Ordering::Equal))
    {
        let cap_value = cfg.paper_portfolio_usd * cfg.max_per_pool_allocation_pct;
        let headroom = (cap_value - pool_exposure).max(0.0);
        let share = if cfg.paper_portfolio_usd > 0.0 {
            pool_exposure / cfg.paper_portfolio_usd
        } else {
            0.0
        };
        println!(
            "[prismd] allocation pool={pool} exposure_usd={pool_exposure:.2} share={share:.4} cap_pct={} cap_usd={cap_value:.2} headroom_usd={headroom:.2} max_entry_usd={} (observational)",
            cfg.max_per_pool_allocation_pct, cfg.max_entry_size_usd
        );
    }
    // Pool-cooldown shadow (F7): ENTER may proceed iff no cooldown row OR
    // now >= cooldown_until (program.ts:11870-11906). Read once per tick;
    // per-pool verdicts logged, cooled count rolled into the decision line.
    // Observational only — never blocks (TS owns ENTER until parity green).
    let tick_now_cool_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let cooldowns = read_pool_cooldowns(&cfg.sqlite_path);
    let mut cooldown_hold_shadow = 0i64;
    for (pool, until, reason) in &cooldowns {
        let free = pool_cooldown_free(Some(*until), Some(tick_now_cool_ms));
        println!(
            "[prismd] cooldown pool={pool} until={until} reason={reason} free={free:?} (observational)"
        );
        if free == Some(false) {
            cooldown_hold_shadow += 1;
        }
    }
    // Pool PnL kill-switch shadow (AX-Q): mirror of TS
    // `runPoolPnlKillSwitch` — per-pool trailing realized PnL over the
    // newest `min_closed` KNOWN closes below threshold arms a pool
    // cooldown (default 48h) that the ENTER gate then consumes. TS runs
    // it right after the rolling-halt eval and persists via
    // `db.setPoolCooldown`; the shadow computes + logs here (same tick,
    // before the paper-enter verdict below consumes it) but does NOT
    // write `pool_cooldowns`: every shadow handle on TS-owned tables is
    // read-only by design (host writes stay on `prismd_*` behind
    // PRISMD_HOST_LEDGER), so a plain shadow tick never mutates the live
    // book and never double-arms beside the TS engine. Wiring gap: in
    // shadow-standalone runs the armed cooldown is re-derived each tick
    // (`now + cooldown_ms`, rolling) instead of expiring from the
    // persisted row; co-running with TS, TS writes the row, the
    // rearm-skip below reads it back, and expiry matches. Fail-open:
    // disabled or unreadable ledger → no trips, same as TS.
    let closed_pool_observations =
        if cfg.pool_pnl_kill_switch_enabled || cfg.pool_pnl_kill_switch_max_consec_losses > 0 {
            read_closed_pool_pnl_observations(&cfg.sqlite_path)
        } else {
            Vec::new()
        };
    let killswitch_trips = if cfg.pool_pnl_kill_switch_enabled {
        find_pool_pnl_kill_switch_trips(
            &closed_pool_observations,
            cfg.pool_pnl_kill_switch_min_closed_positions,
            cfg.pool_pnl_kill_switch_threshold_usd,
        )
    } else {
        Vec::new()
    };
    let mut killswitch_cooldowns: Vec<(String, i64)> = Vec::new();
    for trip in &killswitch_trips {
        let existing = cooldowns
            .iter()
            .find(|(pool, _, _)| pool == &trip.pool_address)
            .map(|(_, until, reason)| (*until, reason.as_str()));
        let marker = format!(
            "[pool-pnl-kill-switch] {}",
            trip.position_ids
                .first()
                .map(String::as_str)
                .unwrap_or("unknown")
        );
        let desired_until = tick_now_cool_ms.saturating_add(cfg.pool_pnl_kill_switch_cooldown_ms);
        if should_skip_kill_switch_rearm(
            existing.map(|(until, reason)| (reason, until)),
            &marker,
            desired_until,
        ) {
            continue;
        }
        // `consecutive_oor_exits` is not selected by `read_pool_cooldowns`
        // and the shadow never persists the built row, so 0 is
        // observational here; TS preserves the persisted count on write.
        let cooldown = build_kill_switch_cooldown(
            &trip.pool_address,
            trip.position_ids.len(),
            trip.realized_pnl_usd,
            existing.map(|(until, _)| (until, 0)),
            desired_until,
            cfg.pool_pnl_kill_switch_threshold_usd,
            &marker,
        );
        println!(
            "[prismd] pool-kill-switch pool={} until={} trailing_usd={:.2} closes={} oor={} reason={} (observational)",
            cooldown.pool_address,
            cooldown.cooldown_until,
            trip.realized_pnl_usd,
            trip.position_ids.len(),
            cooldown.consecutive_oor_exits,
            cooldown.reason
        );
        killswitch_cooldowns.push((cooldown.pool_address, cooldown.cooldown_until));
    }
    // AX-X consecutive-loss shadow: separate priced-loss streak counter
    // arming the same observational cooldown set (distinct marker, its own
    // cooldown horizon — mirrors TS `runPoolPnlKillSwitch` consec arm).
    let consec_trips = if cfg.pool_pnl_kill_switch_max_consec_losses > 0 {
        find_consecutive_loss_trips(
            &closed_pool_observations,
            cfg.pool_pnl_kill_switch_max_consec_losses,
        )
    } else {
        Vec::new()
    };
    for trip in &consec_trips {
        let existing = cooldowns
            .iter()
            .find(|(pool, _, _)| pool == &trip.pool_address)
            .map(|(_, until, reason)| (*until, reason.as_str()));
        let first_id = trip
            .position_ids
            .first()
            .map(String::as_str)
            .unwrap_or("unknown");
        let marker = format!("[pool-pnl-kill-switch-consec] {first_id}");
        let desired_until =
            tick_now_cool_ms.saturating_add(cfg.pool_pnl_kill_switch_consec_cooldown_ms);
        if should_skip_kill_switch_rearm(
            existing.map(|(until, reason)| (reason, until)),
            &marker,
            desired_until,
        ) {
            continue;
        }
        let cooldown_until = existing
            .map(|(until, _)| until)
            .unwrap_or(0)
            .max(desired_until);
        let reason = format!(
            "{marker} {} consecutive priced losses net ${:.2} (max {})",
            trip.position_ids.len(),
            trip.realized_pnl_usd,
            cfg.pool_pnl_kill_switch_max_consec_losses
        );
        println!(
            "[prismd] pool-kill-switch-consec pool={} until={} streak={} net_usd={:.2} reason={} (observational)",
            trip.pool_address,
            cooldown_until,
            trip.position_ids.len(),
            trip.realized_pnl_usd,
            reason
        );
        killswitch_cooldowns.push((trip.pool_address.clone(), cooldown_until));
    }
    println!(
        "[prismd] pool-kill-switch enabled={} min_closed={} threshold_usd={} cooldown_ms={} trips={} armed={} (observational)",
        cfg.pool_pnl_kill_switch_enabled,
        cfg.pool_pnl_kill_switch_min_closed_positions,
        cfg.pool_pnl_kill_switch_threshold_usd,
        cfg.pool_pnl_kill_switch_cooldown_ms,
        killswitch_trips.len(),
        killswitch_cooldowns.len()
    );
    // Discovery/screener (wave 101): the host builds its OWN candidate
    // universe per tick — TS `loadDiscoveryPools` runs once per cycle before
    // the per-pool loop (program.ts:6140), same relative position here.
    // Shadow-only: the top-3 candidates are logged (TS's exact console
    // lines); the ENTER gate chain does not consume them yet (next wave).
    let candidates = if discovery::should_discover(cfg.enable_pool_discovery, cfg.paper_trading) {
        discovery::run(cfg)
    } else {
        Vec::new()
    };
    // Fee/IL EXIT + paper-accrual + ENTER-floor + drift shadows:
    // observational only, mirror checkFeeIlExit / accruePaperPositionFees /
    // feeIlHardFloorReason / driftHardFloorReason core predicates against
    // real SQLite data (positions + latest snapshots). Never acts — this
    // host admits no candidates yet.
    // Drift ring cap mirrors TS binHistoryCap = max(volatilityLookback,
    // oorRecovery, 2) (program.ts:5931-5935); normal-lane only (runner/launch
    // exempt at the TS call site).
    let bin_history_cap = cfg
        .volatility_lookback_snapshots
        .max(cfg.oor_recovery_lookback_cycles)
        .max(2);
    // Decision-summary counters: how many open positions would each shadow
    // leg flag this tick? Option legs count only Some(true) (None =
    // unknown/absent → not counted).
    let mut exit_shadow = 0i64;
    let mut enter_blocked_shadow = 0i64;
    let mut danger_shadow = 0i64;
    let mut drift_rejects_shadow = 0i64;
    let mut capital_exits_shadow = 0i64;
    let mut stop_loss_shadow = 0i64;
    let mut band_health_shadow = 0i64;
    let mut gas_hold_shadow = 0i64;
    let mut recovery_hold_shadow = 0i64;
    let mut interval_hold_shadow = 0i64;
    let mut vol_exit_shadow = 0i64;
    let mut exit_order_loss_shadow = 0i64;
    let mut il_dominance_shadow = 0i64;
    // StatsSource tier (wave 94): the host observes its OWN measured-stats
    // flag per open pool through the memoized datapi read (30s cache, retry +
    // backoff inside) instead of trusting TS-persisted
    // `pool_snapshots.stats_source`. `known` = "datapi answered THIS tick" —
    // exactly TS's datapi-only condition (geckoterminal/heuristic never set
    // `feeIlRatioKnown` nor the accrual gate); outage → false, the same
    // fall-through TS reports below datapi. One distinct-pool query + one
    // HTTP per pool per tick; a pool absent from the map reads unknown.
    let open_pools: Vec<String> = match open_read(&cfg.sqlite_path) {
        Ok(conn) => conn
            .prepare("SELECT DISTINCT pool_address FROM positions WHERE paper_exited_at IS NULL AND closed_at IS NULL")
            .and_then(|mut stmt| {
                let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
                rows.collect::<Result<Vec<_>, _>>()
            })
            .unwrap_or_else(|e| {
                eprintln!("[prismd] open-pool query failed: {e}; measured flags unknown");
                Vec::new()
            }),
        Err(e) => {
            eprintln!(
                "[prismd] sqlite open for statsSource tier failed: {e}; measured flags unknown"
            );
            Vec::new()
        }
    };
    // Chain state per open pool (waves 95 + 98): ONE `getAccountInfo` →
    // `(active_id, bin_step)`. active_id feeds the host's OWN binHistory
    // ring — TS's in-memory Map mechanism (program.ts:5937/5973), same
    // per-process semantics (cold start, never seeded from persisted rows);
    // bin_step is TS's actual binStep source (adapter-service.ts:3729) and
    // the base of the gecko tier's modeled fee. A failed read skips this
    // tick's sample (warned) but keeps the pool's prior history.
    let mut chain_bin_steps: std::collections::HashMap<String, Option<i64>> =
        std::collections::HashMap::new();
    // Network reads happen WITHOUT holding BIN_HISTORY; the mutex is taken
    // only for the cheap local push/prune below. Closed pools are pruned from
    // the map so it tracks only currently-open pools.
    let open_pool_set: std::collections::HashSet<&str> =
        open_pools.iter().map(String::as_str).collect();
    let mut chain_samples: Vec<(String, Option<i32>)> = Vec::with_capacity(open_pools.len());
    for p in &open_pools {
        match rpc::get_lb_pair_state(&cfg.solana_rpc_url, p, Duration::from_secs(10)) {
            Ok((id, bin_step)) => {
                chain_bin_steps.insert(p.clone(), Some(i64::from(bin_step)));
                chain_samples.push((p.clone(), Some(id)));
            }
            Err(e) => {
                eprintln!("[prismd] lbPair read failed for {p}: {e} (ring keeps prior samples)");
                chain_bin_steps.insert(p.clone(), None);
                chain_samples.push((p.clone(), None));
            }
        }
    }
    let bin_rings: std::collections::HashMap<String, Vec<i64>> = {
        let mut out = std::collections::HashMap::new();
        match BIN_HISTORY.lock() {
            Ok(mut history) => {
                history.retain(|pool, _| open_pool_set.contains(pool.as_str()));
                for (p, sample) in &chain_samples {
                    if let Some(id) = sample {
                        push_bin_history(
                            history.entry(p.clone()).or_default(),
                            i64::from(*id),
                            bin_history_cap as usize,
                        );
                    }
                    if let Some(r) = history.get(p.as_str()) {
                        out.insert(p.clone(), r.clone());
                    }
                }
            }
            Err(_) => eprintln!("[prismd] bin-history lock poisoned; rings unavailable"),
        }
        out
    };
    // Stats pipeline (waves 94/97/98): datapi → gecko → none, one memoized
    // GET each (datapi 30s cache + retry; gecko 2.1s claim-slot paced).
    // `PoolStatEntry.measured` is DATAPI PRESENCE ONLY — `known`/accrual are
    // datapi-only in TS, so the gecko overlay feeds the gas/shape legs but
    // can never set measured. Gecko needs the chain bin_step (fee model +
    // TS's binStep source); a chain-failed pool gets no gecko either (both
    // warned above). Total outage → legs None = fail-open (TS fabricates a
    // heuristic here — documented divergence; never a fabricated verdict).
    let stats_by_pool: std::collections::HashMap<String, PoolStatEntry> = open_pools
        .iter()
        .filter_map(|p| {
            let chain_bs = chain_bin_steps.get(p).copied().flatten();
            if let Some(s) =
                datapi::get_pool_stats(&cfg.meteora_data_api_url, p, Duration::from_secs(10))
            {
                return Some((p.clone(), PoolStatEntry::from_datapi(s, chain_bs)));
            }
            if !cfg.gecko_terminal_enabled {
                return None;
            }
            match chain_bs {
                Some(bs) => {
                    let base_fee_rate = 0.0025 + (bs as f64) / 10_000.0;
                    gecko::get_pool_stats(
                        &cfg.gecko_base_url,
                        p,
                        base_fee_rate,
                        Duration::from_secs(10),
                    )
                    .map(|g| (p.clone(), PoolStatEntry::from_gecko(g, chain_bs)))
                }
                None => {
                    eprintln!("[prismd] gecko skipped for {p}: chain bin_step unknown (fee model)");
                    None
                }
            }
        })
        .collect();
    // Fee/IL ratio is HOST-COMPUTED since wave 100 — chain BinArray
    // (concentration) + stats map (tvl/fees/price) + TS's own `pool_snapshots`
    // price history (24h fee-window drift anchor, read-only). The window ends
    // at the PREVIOUS cycle — the host writes nothing; TS's per-cycle rows
    // are the latest — exactly TS's `previousSnapshot` (scan-set.ts:22).
    // Cold inputs fall where TS does:
    // no stats → no ratio; no bin array → concentration 1; window < 1h →
    // binStep proxy. The builder's last `signal_snapshots.fee_il_ratio`
    // read retires here (outcome rows stay TS-written for signal-lift).
    let now_ms_tick = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let mut ratios: std::collections::HashMap<String, f64> = std::collections::HashMap::new();
    for p in &open_pools {
        let Some(entry) = stats_by_pool.get(p.as_str()) else {
            continue;
        };
        let active_id = bin_rings.get(p.as_str()).and_then(|r| r.last().copied());
        let slots = active_id.and_then(|a| {
            rpc::get_bin_array_with_ttl(
                &cfg.solana_rpc_url,
                p,
                a,
                Duration::from_secs(10),
                rpc::resolve_bin_window_cache_ttl(cfg.scan_interval_ms),
            )
            .map(|(_, s)| s)
        });
        // Unknown array (TS reservesKnown=false) → empty → concentration 1.
        let concentration =
            concentration_multiplier(slots.as_deref().unwrap_or(&[]), active_id.unwrap_or(0));
        let window = read_pool_price_window(&cfg.sqlite_path, p, now_ms_tick);
        let drift = snapshot_price_drift(&window).map(|(price, ts)| PriceDrift {
            previous_price: price,
            previous_timestamp_ms: ts,
        });
        // TS: binArray.binStep ?? pool.binStep ?? 10; price 0 suppresses the
        // drift arm (host None → 0.0 → same guard).
        let bin_step = entry.bin_step.unwrap_or(10);
        ratios.insert(
            p.clone(),
            compute_fee_il_ratio(
                entry.tvl_usd,
                entry.fees_24h_usd,
                entry.current_price.unwrap_or(0.0),
                now_ms_tick,
                bin_step,
                concentration,
                drift,
            ),
        );
    }
    // Host-ledger writes (wave 99, flag-gated): append this tick's price
    // rows for the twin/compare path only — the live drift anchor + TA
    // window read TS `pool_snapshots` (read-only). Gated so direct
    // `prismd --ticks` stays byte-identical; pools without a price this
    // tick produce no row (window tolerates gaps).
    if host_ledger_writes_enabled() {
        let price_rows: Vec<(String, f64)> = stats_by_pool
            .iter()
            .filter_map(|(p, e)| e.current_price.map(|price| (p.clone(), price)))
            .collect();
        if !price_rows.is_empty() {
            write_pool_history(&cfg.sqlite_path, &price_rows, cfg.snapshot_retention_days);
        }
    }
    let shadows = fee_il_shadows_capped(
        &cfg.sqlite_path,
        cfg.min_yield_exit_age_ms,
        &bin_rings,
        cfg.oor_recovery_lookback_cycles,
        cfg.volatility_lookback_snapshots,
        &stats_by_pool,
        &ratios,
        cfg.scan_interval_ms,
    );
    // Drawdown inputs: spot legs per open position (deposited/current only —
    // `toRiskPosition` is spot-only). Collected up front so the book-level
    // veto sees every row even though the per-position loop borrows `shadows`.
    let drawdown_legs: Vec<(Option<f64>, Option<f64>)> = shadows
        .iter()
        .map(|s| (s.deposited_usd, s.current_value_usd))
        .collect();
    // Live-mode wallet value: TS `readWalletSnapshot` semantics
    // (adapter-service.ts:2890-2980), once per tick — native lamports + every
    // SPL holding across BOTH token programs, valued in ONE Jupiter v3 batch.
    // Paper mode skips the RPC entirely — TS uses `paperPortfolioUsd` there.
    // Failure ladder mirrors TS modulo the host's no-retain divergence: a
    // failed lamports read → `None` (config portfolio); SPL enumeration
    // failure degrades to native-only + one warn per tick (TS :2921-2934 — a
    // degraded read under-reports, never over-reports); a price outage yields
    // an empty map → skip-everything → measured $0 (TS `catch → {}` :2549).
    // `Some(0.0)` is therefore MEASURED in both the empty-wallet and
    // price-outage cases — never the config figure. Walletless live skips the
    // chain read exactly like paper mode (TS uses `paperPortfolioUsd` for both
    // and never touches the chain — AGENTS "Wallet balance").
    let wallet_value_usd: Option<f64> = if cfg.paper_trading || cfg.wallet_pubkey.is_empty() {
        None
    } else {
        match rpc::get_balance_lamports(
            &cfg.solana_rpc_url,
            &cfg.wallet_pubkey,
            Duration::from_secs(10),
        ) {
            Ok(lamports) => {
                let holdings = match rpc::get_spl_holdings(
                    &cfg.solana_rpc_url,
                    &cfg.wallet_pubkey,
                    rpc::TOKEN_PROGRAM_ID,
                    Duration::from_secs(10),
                )
                .and_then(|legacy| {
                    rpc::get_spl_holdings(
                        &cfg.solana_rpc_url,
                        &cfg.wallet_pubkey,
                        rpc::TOKEN_2022_PROGRAM_ID,
                        Duration::from_secs(10),
                    )
                    .map(|new| {
                        let mut all = legacy;
                        all.extend(new);
                        all
                    })
                }) {
                    Ok(h) => h,
                    Err(e) => {
                        eprintln!(
                            "[prismd] SPL enumeration failed — wallet degrades to native SOL only: {e}"
                        );
                        Vec::new()
                    }
                };
                let mut mints: Vec<String> = holdings.iter().map(|h| h.mint.clone()).collect();
                if lamports > 0 {
                    mints.push(rpc::SOL_MINT.to_string());
                }
                mints.sort();
                mints.dedup();
                let prices =
                    rpc::get_jupiter_prices(&cfg.jupiter_api_key, &mints, Duration::from_secs(10));
                let (value, skipped) = wallet_total_usd(lamports, &holdings, &prices);
                for mint in &skipped {
                    warn_unpriced_wallet_mint_once(mint);
                }
                Some(value)
            }
            Err(e) => {
                // One warn per tick, same as the datapi tier. A failed read
                // keeps the configured portfolio — an under-sized denominator
                // pauses new entries; EXITs stay free, so capital is protected.
                eprintln!("[prismd] wallet balance read failed: {e} (drawdown gate keeps config portfolio)");
                None
            }
        }
    };

    for s in &shadows {
        let fires = s
            .ratio
            .and_then(|r| lean::fee_exit_fires(&cfg.lean_bin, s.known, s.mature, r));
        let accrual = lean::accrual_allowed(&cfg.lean_bin, cfg.paper_trading, s.onchain, s.known);
        // ENTER floor uses the banded floor: TS consults evolvedThresholds
        // (banded into [0.3,3.0]) here, not the raw config floor; the host
        // has no evolution state, so it shadows against its own native clamp
        // of the same config value (host clamp = Lean clamp_thr, law-proven).
        let floor = clamp_fee_il(cfg.min_fee_il_ratio);
        let blocked = s.ratio.and_then(|r| {
            lean::enter_blocked(&cfg.lean_bin, cfg.il_protection_enabled, s.known, r, floor)
        });
        // Drift shadow: TS consults the in-memory binHistory ring (last -
        // first); the host reads the same values from persisted snapshots.
        // Cold start (None) -> 0.0, matching TS, never rejects.
        let drift = s.net_drift_bins.unwrap_or(0.0);
        let drift_rejects = lean::drift_rejects(&cfg.lean_bin, drift, cfg.max_negative_drift_bins);
        // Loss-cap shadow: native danger from the ledger + proven kernel
        // proving confidence can never veto it (LAWS capital_exit_free /
        // capital_exit_quiet). Observational only — never exits.
        let danger = loss_cap_danger(
            s.deposited_usd,
            s.current_value_usd,
            s.fees_claimed_usd,
            s.rewards_claimed_usd,
            cfg.max_position_loss_pct,
        );
        // Tighter-cap truncation probe (shadow-only): same ledger at half the
        // live cap — would a tighter stop have flagged this position earlier?
        // Observational only; never exits.
        let danger_tighter = loss_cap_danger(
            s.deposited_usd,
            s.current_value_usd,
            s.fees_claimed_usd,
            s.rewards_claimed_usd,
            cfg.max_position_loss_pct / 2.0,
        );
        // Confidence 1.0 matches TS conf1PositionExit (program.ts:10595-10603);
        // the kernel drops it either way (LAWS capital_exit_free/quiet).
        let capital = danger.and_then(|d| lean::capital_exit(&cfg.lean_bin, d, 1.0));
        // Proven loss-magnitude floor (2026-09-20 URANUS-SOL wave): the kernel
        // twin of the SAME native predicate above (mark PnL ≤ -(deposited ×
        // min(pct,1))), so the at-or-below direction is pinned by law rather
        // than by two Rust call sites. Agreement check only — host `danger`
        // stays the voter, exactly like `lean_known` below; a mismatch is
        // logged and the host wins (fail-open), never acted on.
        // PnL legs mirror positionMarkPnlUsd (position-loss-cap.ts:22-40);
        // missing/non-finite legs → None (no consult).
        let loss_mark_pnl = match (
            s.deposited_usd,
            s.current_value_usd,
            s.fees_claimed_usd,
            s.rewards_claimed_usd,
        ) {
            (Some(d), Some(c), Some(f), Some(r))
                if d.is_finite()
                    && d > 0.0
                    && c.is_finite()
                    && f.is_finite()
                    && r.is_finite()
                    && f >= 0.0
                    && r >= 0.0 =>
            {
                Some(c + f + r - d)
            }
            _ => None,
        };
        let loss_magnitude_kernel = lean::loss_magnitude_fires(
            &cfg.lean_bin,
            loss_mark_pnl,
            s.deposited_usd,
            cfg.max_position_loss_pct,
        );
        if let (Some(native), Some(kernel)) = (danger, loss_magnitude_kernel) {
            if native != kernel {
                eprintln!(
                    "[prismd] lean loss_magnitude_fires DISAGREES with native danger: native={native} kernel={kernel} (host wins, fail-open)"
                );
            }
        }
        // Known-flag shadow: K.fee_known is a pure bool passthrough of the
        // host's own datapi comparison — the kernel call proves the wiring,
        // never votes. A mismatch would mean host/kernel disagree on the
        // measured-vs-modeled split, so log it (fail-open: host wins, no panic).
        let lean_known = lean::fee_known(&cfg.lean_bin, s.known);
        if lean_known.is_some_and(|b| b != s.known) {
            eprintln!(
                "[prismd] fee_known mismatch: host={} lean={lean_known:?} (observational, host wins)",
                s.known
            );
        }
        // Band-health shadow: gate-7 shape without a proposal — no PROPOSED
        // newLower/newUpper exists on the host (positions store the CURRENT
        // band), so this audits the live band: width-invalid (upper<=lower or
        // width>max) or active-outside-band flags unhealthy. Runner scale-ins
        // anchor below active by design (risk-service.ts:278-280 exempts them
        // from containment), so the host counts width-only as unhealthy and
        // logs containment separately — never vetoes (TS owns REBALANCE).
        let width_bad =
            rebalance_range_invalid(s.lower_bin_id, s.upper_bin_id, cfg.max_rebalance_range_bins);
        // Live pool bin from the chain-fed ring (this tick's sample; TS
        // `pool.activeBinId` at the same legs). Absent = cold ring or RPC
        // miss → None → fail-open (never a stored-position fallback: that
        // row's `active_bin_id` was set once at entry/rebalance).
        let live_active: Option<i64> = bin_rings
            .get(&s.pool_address)
            .and_then(|r| r.last().copied());
        let contained = match (live_active, s.lower_bin_id, s.upper_bin_id) {
            (Some(a), Some(lo), Some(hi)) => Some(a >= lo && a <= hi),
            _ => None,
        };
        let stop_loss = stop_loss_veto(s.deposited_usd, s.current_value_usd, cfg.stop_loss_pct);
        // Gas shadow (F1): REBALANCE justified iff gas <= N days of position
        // fees. Position daily fees = pool fees24h × share (current/tvl,
        // capped 100%, 0 when unmeasurable — program.ts:11494-11500); gas =
        // rebalance_gas_cost_sol × sol_price_usd. Unknown snapshot legs →
        // None, never flags (fail-open). Observational only — never holds.
        let gas_cost_usd = cfg.rebalance_gas_cost_sol * cfg.sol_price_usd;
        let daily_fees_usd = match (s.pool_fees_24h_usd, s.pool_tvl_usd, s.current_value_usd) {
            (Some(f), Some(t), Some(c)) => Some(f * position_share_pct(t, c)),
            _ => None,
        };
        let gas_ok =
            gas_rebalance_justified(Some(gas_cost_usd), daily_fees_usd, cfg.gas_aware_min_days);
        // Recovery shadow (F4): HOLD in expectation of mean-reversion iff
        // prob >= hold threshold. Bins newest-first → reverse to oldest-first
        // (TS push order); drift = |active − center| (program.ts:11532-11534);
        // force leg logged when prob <= force threshold (program.ts:11576).
        // Cold start (no/short history) → 0.5, never holds alone. Never acts.
        let center = match (s.lower_bin_id, s.upper_bin_id) {
            (Some(lo), Some(hi)) => Some((lo + hi) as f64 / 2.0),
            _ => None,
        };
        let drift_dist = match (live_active, center) {
            (Some(a), Some(c)) => Some((a as f64 - c).abs()),
            _ => None,
        };
        let bins_oldest_first: Vec<i64> = s
            .recovery_bins_newest_first
            .clone()
            .unwrap_or_default()
            .into_iter()
            .rev()
            .collect();
        let rec_prob = drift_dist.and_then(|d| recovery_probability(&bins_oldest_first, d));
        let rec_hold = drift_dist
            .and_then(|d| recovery_hold(&bins_oldest_first, d, cfg.oor_recovery_hold_threshold));
        let rec_force = rec_prob.map(|p| p <= cfg.oor_recovery_force_threshold);
        // Min-interval shadow: REBALANCE cooled iff now-last >= min OR grace
        // (count >= OOR_GRACE_PERIOD_CYCLES, program.ts:11628). Tick clock =
        // fee_il SELECT's now_ms is out of scope — recompute here (same ms).
        // Cold start (last 0/None) → elapsed huge → cooled (like TS: epoch
        // last always passes unless grace logic says otherwise). Never blocks.
        let tick_now_ms = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_millis() as i64)
            .unwrap_or(0);
        let grace = s
            .oor_cycle_count
            .is_some_and(|c| c >= cfg.oor_grace_period_cycles);
        let cooled = rebalance_interval_cooled(
            Some(tick_now_ms),
            s.last_rebalance_at_ms,
            cfg.min_rebalance_interval_ms,
            grace,
        );
        // Vol-EXIT shadow: native twin of TS `decidePhase2Exit` vol arm
        // (program.ts:11364-11398) — high-vol AND drifted AND cooled.
        // No runner/launch flag exists in the host schema yet (positions
        // expose no `launch_runner`/`position_mode` columns), so the twin's
        // `is_runner=false` arm is the only reachable shape here: runner
        // positions report as normal-lane (fail-open note, never exits).
        // Shadow-only: logs + counter, TS owns the EXIT.
        let vol_bins: Vec<i64> = s.vol_bins_newest_first.clone().unwrap_or_default();
        let vol_stddev = bin_volatility_stddev(&vol_bins);
        // Live pool bin: vol_bins[0] (newest-first) IS this tick's CHAIN
        // sample since wave 95 — TS `pool.activeBinId` (program.ts:11626),
        // same mechanism. Shape: |active−center| / (halfWidth || 1).
        let vol_drift_pct = match (vol_bins.first(), s.lower_bin_id, s.upper_bin_id) {
            (Some(&a), Some(lo), Some(hi)) => {
                let half = (hi - lo) as f64 / 2.0;
                Some(
                    ((a as f64 - (lo + hi) as f64 / 2.0).abs())
                        / (if half != 0.0 { half } else { 1.0 }),
                )
            }
            _ => None,
        };
        let vol_fires = vol_exit_fires(
            false,
            Some(vol_stddev),
            cfg.volatility_exit_stddev,
            vol_drift_pct,
            cooled,
            grace,
        );
        // Entry-shape shadow: the `auto` regime pick from stored legs —
        // σ over the vol window, drift = last−first over the same ring
        // (TS `resolvePoolDriftMetrics` netDriftBins; cold start → 0).
        // Non-auto ENTRY_STRATEGY_TYPE stays TS-owned (returned as-is).
        let shape_drift = s.net_drift_bins.unwrap_or(0.0);
        let entry_shape =
            recommend_entry_strategy(vol_stddev, cfg.volatility_exit_stddev, shape_drift);
        // Range-width shadow: twin of TS `resolveRangeHalfWidth` fed from the
        // stored bin_step + vol-window σ legs (base 0 → tier, adaptive on,
        // cap = MAX_REBALANCE_RANGE_BINS, floor 5). current_price logged for
        // provenance only (the twin prices via binStep, not spot).
        // Shadow-only: logs + legs, TS owns entries/rebalances.
        let range_half_width = resolve_range_half_width(
            s.pool_bin_step,
            0,
            true,
            vol_stddev,
            cfg.max_rebalance_range_bins,
            5.0,
        );
        // TA-exhaustion shadow: native indicator triple over stored closes
        // (newest-first) → proven `K.ta_exhausted` confluence. Short/junk →
        // None (fail-open no-vote, mirrors TS TA_EXHAUSTION_MIN_POINTS).
        // Shadow-only: logs + exit_order ta_hit, TS owns the EXIT.
        let ta_depth = s
            .ta_closes_newest_first
            .as_ref()
            .map(|c| c.len())
            .unwrap_or(0);
        let ta_bools: Option<(bool, bool, bool)> =
            s.ta_closes_newest_first.as_ref().and_then(|closes| {
                let rsi = ta_rsi2(closes)?;
                let upper = ta_bb_upper(closes)?;
                let (hist, prev) = ta_macd_hist(closes)?;
                let close = *closes.first()?;
                if !close.is_finite() {
                    return None;
                }
                Some((rsi > 90.0, close > upper, hist > 0.0 && prev <= 0.0))
            });
        let ta_vote: Option<bool> = match ta_bools {
            Some((rsi_ob, above_bb, first_green)) => {
                lean::ta_exhausted(&cfg.lean_bin, rsi_ob, above_bb, first_green)
            }
            None => None,
        };
        // Exit-order dry-run: tp stubbed + ta-live + stored loss legs.
        let loss_hit = danger == Some(true) || stop_loss == Some(true);
        let exit_order_pick =
            lean::exit_order(&cfg.lean_bin, false, ta_vote.unwrap_or(false), loss_hit);
        // IL-dominance shadow (program.ts:10264-10297): fires only when IL
        // protection is on AND the position is OOR (fees stopped → pure bleed)
        // AND entry legs price a HODL benchmark AND il > fees × factor + floor.
        // Host-native floats (no Lean F32 kernel). Fail-open None on any
        // missing leg → never fires. Shadow-only: logs + counter, TS owns EXIT.
        // DIVERGENCE (documented): TS prices HODL off live pool.currentPrice
        // (program.ts:10279) + heuristic currentValueUsd mark; the host uses
        // the latest persisted pool_current_price snapshot + stored
        // current_value_usd — same class as the vol_drift proxy, shape match
        // not tick-exact.
        let il_gated = cfg.il_protection_enabled && s.out_of_range_since.is_some();
        let hodl = hodl_value_usd(
            s.entry_amount_x_usd,
            s.entry_amount_y_usd,
            s.entry_price_usd,
            s.pool_current_price,
        );
        let il_usd = hodl.and_then(|h| s.current_value_usd.map(|c| h - c));
        let il_fires = if il_gated {
            il_dominant(
                il_usd,
                s.fees_claimed_usd,
                cfg.il_dominance_exit_factor,
                cfg.il_dominance_min_usd,
            )
        } else {
            Some(false)
        };
        println!(
            "[prismd] shadow il_dominance position={} pool={} gated={il_gated} hodl_usd={hodl:?} il_usd={il_usd:?} fees_usd={:?} factor={} min_usd={} fires={il_fires:?} (observational)",
            s.position_id, s.pool_address, s.fees_claimed_usd, cfg.il_dominance_exit_factor, cfg.il_dominance_min_usd
        );
        // Dust-cleanup arm (program.ts:4384-4386): real mark strictly below
        // the threshold, threshold > 0. Host kernel twin; observational only.
        let dust_fires = lean::dust_exit_fires(
            &cfg.lean_bin,
            cfg.dust_exit_usd > 0.0,
            s.current_value_usd,
            Some(cfg.dust_exit_usd),
        );
        // Loss-magnitude kernel verdict + the dust arm it shares the ledger
        // with — one grep-able line answering "would the proven floor have
        // fired this tick, and does the host agree?" (observational).
        println!(
            "[prismd] shadow loss_magnitude position={} pool={} pnl_usd={loss_mark_pnl:?} deposited_usd={:?} cap_pct={} native_danger={danger:?} kernel_fires={loss_magnitude_kernel:?} dust_mark_usd={:?} dust_fires={:?} (observational)",
            s.position_id, s.pool_address, s.deposited_usd, cfg.max_position_loss_pct, s.current_value_usd, dust_fires
        );
        println!(
            "[prismd] shadow fee_il_exit position={} pool={} known={} lean_known={lean_known:?} mature={} ratio={:?} lean_fires={fires:?} accrual_allowed={accrual:?} enter_blocked={blocked:?} floor={floor} drift={drift} drift_rejects={drift_rejects:?} drift_floor={} loss_danger={danger:?} danger_tighter={danger_tighter:?} capital_exit={capital:?} stop_loss_veto={stop_loss:?} band_width_invalid={width_bad:?} band_contains_active={contained:?} band_width={:?} gas_cost_usd={gas_cost_usd:.4} daily_fees_usd={daily_fees_usd:?} gas_justified={gas_ok:?} rec_prob={rec_prob:?} rec_hold={rec_hold:?} rec_force={rec_force:?} interval_cooled={cooled:?} oor_grace={grace} last_rebal_ms={:?} vol_stddev={vol_stddev:.2} vol_drift_pct={vol_drift_pct:?} vol_thr={} vol_fires={vol_fires:?} entry_shape={entry_shape} shape_drift={shape_drift} range_half_width={range_half_width} pool_bin_step={:?} pool_current_price={:?} loss_hit={loss_hit} exit_order={exit_order_pick:?} ta_depth={ta_depth} ta_rsi_ob={ta_bools:?} ta_vote={ta_vote:?} (observational)",
            s.position_id, s.pool_address, s.known, s.mature, s.ratio, cfg.max_negative_drift_bins, s.upper_bin_id.zip(s.lower_bin_id).map(|(hi, lo)| hi - lo), s.last_rebalance_at_ms, cfg.volatility_exit_stddev, s.pool_bin_step, s.pool_current_price
        );
        if fires == Some(true) {
            exit_shadow += 1;
        }
        if blocked == Some(true) {
            enter_blocked_shadow += 1;
        }
        if danger == Some(true) {
            danger_shadow += 1;
        }
        if drift_rejects == Some(true) {
            drift_rejects_shadow += 1;
        }
        if capital == Some(true) {
            capital_exits_shadow += 1;
        }
        // (veto computed above, next to the per-position log).
        if stop_loss == Some(true) {
            stop_loss_shadow += 1;
        }
        if width_bad == Some(true) {
            band_health_shadow += 1;
        }
        if gas_ok == Some(false) {
            gas_hold_shadow += 1;
        }
        if rec_hold == Some(true) {
            recovery_hold_shadow += 1;
        }
        if cooled == Some(false) {
            interval_hold_shadow += 1;
        }
        if vol_fires == Some(true) {
            vol_exit_shadow += 1;
        }
        if exit_order_pick == Some(3) {
            exit_order_loss_shadow += 1;
        }
        if il_fires == Some(true) {
            il_dominance_shadow += 1;
        }
    }

    // Observational only — never blocks ENTER (TS owns risk until parity).
    // Portfolio leg: TS uses live `portfolioValueUsd = walletBalanceUsd + Σ
    // openPositions.currentValueUsd`; the host has no live wallet value in
    // paper mode, so it shadows against `paper_portfolio_usd` (documented
    // DIVERGENCE, allocation bullet). In live mode the chain read feeds the
    // same formula when it succeeded.
    // `Some(0.0)` semantics (measured — empty wallet or price outage, never
    // config fallback) live on `drawdown_portfolio_usd` — see its doc.
    let open_value_usd: f64 = shadows
        .iter()
        .filter_map(|s| s.current_value_usd)
        .filter(|v| v.is_finite())
        .sum();
    let portfolio_usd =
        drawdown_portfolio_usd(wallet_value_usd, open_value_usd, cfg.paper_portfolio_usd);
    let drawdown = drawdown_veto(&drawdown_legs, portfolio_usd);
    // F6 paper-validation shadow: live ENTER needs paper days (program.ts:7562).
    // Paper mode → pass; days>=min → pass; !enforce → warn-pass; else block.
    // Observational only — never blocks (TS owns ENTER until parity green).
    let paper_days = read_paper_days(&cfg.sqlite_path);
    let paper_pass = paper_validation_pass(
        cfg.paper_trading,
        paper_days,
        cfg.paper_validation_min_days,
        cfg.paper_validation_enforce,
    );
    let paper_candidate = candidates.first();
    let paper_risk = paper_enter::RiskFacts {
        open,
        max_open: cfg.max_open_positions,
        pool_open: paper_candidate
            .and_then(|candidate| {
                per_pool
                    .iter()
                    .find(|(pool, _)| pool == &candidate.address)
                    .map(|(_, count)| *count)
            })
            .unwrap_or(0),
        max_per_pool: cfg.max_positions_per_pool,
        pool_exposure_usd: paper_candidate
            .and_then(|candidate| {
                exposure
                    .iter()
                    .find(|(pool, _)| pool == &candidate.address)
                    .map(|(_, value)| *value)
            })
            .unwrap_or(0.0),
        portfolio_usd,
        max_allocation_pct: cfg.max_per_pool_allocation_pct,
        max_entry_usd: cfg.max_entry_size_usd,
        cooldown_until: paper_candidate.and_then(|candidate| {
            let persisted = cooldowns
                .iter()
                .find(|(pool, _, _)| pool == &candidate.address)
                .map(|(_, until, _)| *until);
            // Kill-switch arm (AX-Q): TS persists the trip as a pool
            // cooldown and this same gate reads it back; the shadow
            // folds its just-armed (unpersisted) cooldown in here, so a
            // tripped candidate blocks with reason "cooldown" exactly
            // like a persisted active cooldown.
            let armed = killswitch_cooldowns
                .iter()
                .find(|(pool, _)| pool == &candidate.address)
                .map(|(_, until)| *until);
            match (persisted, armed) {
                (Some(a), Some(b)) => Some(a.max(b)),
                (a, None) => a,
                (None, b) => b,
            }
        }),
        now_ms: tick_now_cool_ms,
        halted,
        drawdown_veto: drawdown,
        paper_pass,
    };
    let paper_verdict = paper_enter::run(cfg, &candidates, paper_risk, tick_now_cool_ms);
    println!(
        "[prismd] decision open={open} exit_shadow={exit_shadow} enter_blocked_shadow={enter_blocked_shadow} danger_shadow={danger_shadow} drift_rejects_shadow={drift_rejects_shadow} capital_exits_shadow={capital_exits_shadow} stop_loss_shadow={stop_loss_shadow} band_health_shadow={band_health_shadow} gas_hold_shadow={gas_hold_shadow} recovery_hold_shadow={recovery_hold_shadow} interval_hold_shadow={interval_hold_shadow} vol_exit_shadow={vol_exit_shadow} exit_order_loss_shadow={exit_order_loss_shadow} il_dominance_shadow={il_dominance_shadow} paper_days={paper_days:?} paper_pass={paper_pass:?} cooldown_holds={cooldown_hold_shadow} wallet_value_usd={wallet_value_usd:?} drawdown_veto={drawdown:?} at_capacity={at_capacity} paper_enter={} paper_candidate={} paper_reason={} paper_size_usd={:.2} (observational)",
        paper_verdict.action.as_str(),
        paper_verdict.candidate,
        paper_verdict.reason,
        paper_verdict.size_usd
    );

    // Evolution shadow: what WOULD one evolveThresholds round do to the live
    // banded floors? Observational only — never writes metadata (TS owns
    // evolution until parity green). Skips quietly below evolutionInterval
    // outcomes, matching the TS early-return (program.ts:6032-6042).
    evolve_shadow(cfg);
    // Write seam: persist this tick's verdict to the host-owned
    // `prismd_shadow_log` table (TS never reads it). Shadow-only — the row is
    // an audit trail for the cutover compare, not a decision input.
    // Gated on PRISMD_HOST_LEDGER (default OFF; renamed from
    // PRISMD_SHADOW_LOG in wave 99 when the flag outgrew its first job — it
    // now gates EVERY host-owned ledger write: decision rows + price
    // history). A plain `prismd --ticks N` against a live book stays
    // byte-identical: every other host handle is READ_ONLY, and the
    // twin-copy discipline only holds if direct invocation stays
    // non-mutating. Non-empty value required, so `PRISMD_HOST_LEDGER=""`
    // does not silently enable writes (same fail-closed shape as the other
    // env flags in this file).
    if host_ledger_writes_enabled() {
        let shadow_decision = format!(
            "open={open} exit_shadow={exit_shadow} enter_blocked_shadow={enter_blocked_shadow} \
             danger_shadow={danger_shadow} drift_rejects_shadow={drift_rejects_shadow} \
             capital_exits_shadow={capital_exits_shadow} stop_loss_shadow={stop_loss_shadow} \
             band_health_shadow={band_health_shadow} gas_hold_shadow={gas_hold_shadow} \
             recovery_hold_shadow={recovery_hold_shadow} interval_hold_shadow={interval_hold_shadow} \
             vol_exit_shadow={vol_exit_shadow} exit_order_loss_shadow={exit_order_loss_shadow} \
             il_dominance_shadow={il_dominance_shadow} at_capacity={at_capacity} \
             paper_enter={} paper_candidate={} paper_reason={} paper_size_usd={:.2}",
            paper_verdict.action.as_str(),
            paper_verdict.candidate,
            paper_verdict.reason,
            paper_verdict.size_usd
        );
        write_shadow_observation(&cfg.sqlite_path, n, &shadow_decision);
    }
}

/// One `tryEvolveThresholds` round as a shadow: current banded floors (live
/// metadata or config fallback) × outcome lift → proven kernel → logged
/// would-be floors. Mirrors `engine/strategy-service.ts` `evolveThresholds`
/// (lift target → ±20% nudge → absolute band pin).
fn evolve_shadow(cfg: &config::Config) {
    let st = read_evolve_state(&cfg.sqlite_path);
    if st.outcome_count < cfg.evolution_interval {
        return;
    }
    let conn = match open_read(&cfg.sqlite_path) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] evolve shadow: sqlite open failed: {e}");
            return;
        }
    };
    // Outcome pairs for lift: (signal, pnl), provenance-gated PER LEG like TS
    // `computeSignalLift` (schema v34 known-flags): a row trains a leg only
    // when that signal was measured at capture (`<leg>_known = 1`); modeled
    // gecko/heuristic values never lift. Fail-open → skip the round.
    let load = |col: &str, known_col: &str| -> Option<Vec<(f64, f64)>> {
        let mut stmt = conn
            .prepare(&format!(
                "SELECT {col}, outcome_pnl_usd FROM signal_snapshots WHERE outcome_recorded_at IS NOT NULL AND outcome_pnl_usd IS NOT NULL AND (action = 'ENTER' OR action = 'HOLD') AND {known_col} = 1 ORDER BY outcome_recorded_at DESC LIMIT 1000"
            ))
            .ok()?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, f64>(0)?, r.get::<_, f64>(1)?)))
            .ok()?;
        rows.collect::<Result<Vec<_>, _>>().ok()
    };
    let (fee_rows, auth_rows, util_rows) = match (
        load("fee_il_ratio", "fee_il_known"),
        load("volume_authenticity", "volume_auth_known"),
        load("bin_utilization", "bin_util_known"),
    ) {
        (Some(a), Some(b), Some(c)) => (a, b, c),
        _ => return,
    };
    let (fee_lift, auth_lift, util_lift) = match (
        signal_lift(&fee_rows),
        signal_lift(&auth_rows),
        signal_lift(&util_rows),
    ) {
        (Some(a), Some(b), Some(c)) => (a, b, c),
        _ => return,
    };
    // Current floors: live metadata or config fallback (TS seeds from config
    // on first run: program.ts:6017-6021). Auth/util fallbacks are the
    // config defaults (volume_auth_threshold 0.7, min_bin_utilization 0.3).
    let (cur_fee, cur_auth, cur_util) = (
        st.fee_floor.unwrap_or(cfg.min_fee_il_ratio),
        st.auth_floor.unwrap_or(cfg.volume_auth_threshold),
        st.util_floor.unwrap_or(cfg.min_bin_utilization),
    );
    // Bands mirror the TS absolute bands (strategy-service.ts:543-548).
    let legs = [
        ("feeIl", cur_fee, fee_lift, 0.3, 3.0),
        ("auth", cur_auth, auth_lift, 0.1, 0.9),
        ("util", cur_util, util_lift, 0.05, 0.8),
    ];
    for (name, cur, lift, lo, hi) in legs {
        let next = lean::evolve_thr(
            &cfg.lean_bin,
            cur,
            lift > 0.0,
            lift.abs(),
            1.0,
            cfg.evolution_max_change_pct,
            lo,
            hi,
        );
        println!(
            "[prismd] shadow evolve leg={name} cur={cur:.3} lift={lift:+.3} next={next:?} outcomes={} (observational)",
            st.outcome_count
        );
    }
}

/// One-shot startup health probe: confirm the deployed `prism-kernels` binary agrees
/// with the proven `band_runaway` law (1392n -> 300n, the 2026-09 evolution
/// runaway) before trusting it on the scan path. Non-fatal either way — a
/// missing/mismatched `prism-kernels` only means kernel consults stay fail-open to
/// the host's native `clamp_fee_il`, exactly as they already do.
fn lean_health_check(lean_bin: &str) {
    match lean::clamp_fee_il(lean_bin, 13.92) {
        Some(v) if v == FEE_IL_MAX => {
            println!("[prismd] lean-kernels={lean_bin} healthy: band_runaway clamp={v}");
        }
        Some(v) => {
            eprintln!(
                "[prismd] lean-kernels={lean_bin} DISAGREES with native clamp: got={v} want={FEE_IL_MAX}"
            );
        }
        None => {
            println!(
                "[prismd] lean-kernels={lean_bin} unavailable at startup; kernel consults will fail open"
            );
        }
    }
}

/// CLI argv classifier: `Ok(None)` = `--help` (print usage, exit 0);
/// `Err` = unknown `--flag` or malformed `--ticks` (exit 2, fail-closed);
/// `Ok(ticks)` otherwise. Non-flag positionals are profile env-file paths
/// (loaded by the caller). Regression: `--help` used to fall through to an
/// infinite scan loop, `--bogus` was silently ignored, and a lone/unparsable
/// `--ticks` collapsed to `None` (also infinite) — all now exit early / fail
/// closed, matching the numeric config parsers.
fn parse_cli_ticks(args: &[String]) -> Result<Option<u64>, String> {
    let mut ticks: Option<u64> = None;
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--ticks" {
            let raw = args
                .get(i + 1)
                .ok_or("--ticks requires a value".to_string())?;
            let v: u64 = raw
                .parse()
                .map_err(|_| format!("--ticks {raw:?} is not a number"))?;
            if v == 0 {
                return Err("--ticks must be >= 1".to_string());
            }
            ticks = Some(v);
            i += 2;
        } else {
            i += 1;
        }
    }
    Ok(ticks)
}

fn classify_args(args: &[String], ticks: Option<u64>) -> Result<Option<u64>, String> {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        return Ok(None);
    }
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--ticks" {
            // Skip flag + its value by index: exact, unlike comparing the
            // value text (a profile file literally named e.g. `3` must load,
            // and `--ticks 3 --ticks 3` must not confuse value for flag).
            i += 2;
            continue;
        }
        if args[i].starts_with("--") {
            return Err(format!("unknown flag {}", args[i]));
        }
        i += 1;
    }
    Ok(ticks)
}

/// Meteora Data API read tier — the FIRST of the three stats sources the TS
/// engine tries, and the only one that supplies MEASURED per-pool fees
/// (`fees24hUsd`). Mirrors `engine/meteora-datapi-service.ts`: one GET to
/// `{base}/pools/{address}`, strict field typing, `null` on every failure
/// class (transport, non-200, unparseable, schema drift) so callers fall
/// through to geckoterminal then the heuristic exactly like TS does.
///
/// Deliberately NOT a Solana RPC client: the Data API is plain HTTPS JSON
/// and carries every stat the shadows need (tvl/volume/fees/apr/price/
/// base_fee_pct/has_farm/farm_apr/blacklist/freeze flags), so the read tier
/// needs no borsh, no LbPair layout, and no wallet. Pool-state-on-chain
/// (active bin, bin reserves) stays a later, separate wave.
mod datapi {
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    use std::time::{Duration, Instant};

    pub const DEFAULT_BASE_URL: &str = "https://dlmm.datapi.meteora.ag";
    /// Mirrors `POOL_STATS_CACHE_TTL_MS = 30_000` (meteora-datapi-service.ts:215):
    /// the pool's TVL/volume/fees move on swap cadence, so a short TTL
    /// collapses within-cycle duplicates without going stale across cycles.
    /// A failed fetch is NOT cached (fail-open retries next read), and the
    /// map is pruned on insert so dropped pools don't accumulate.
    pub const CACHE_TTL: Duration = Duration::from_secs(30);
    /// Mirrors `MAX_RETRIES = 2` (meteora-datapi-service.ts:11): up to two
    /// extra attempts on retriable errors only.
    pub const MAX_RETRIES: u32 = 2;
    /// Exponential base mirroring `baseDelayMs: 1000` (adapter-retry.ts:244):
    /// attempt n waits base × 2^n before retrying.
    pub const RETRY_BASE_DELAY: Duration = Duration::from_secs(1);
    /// Rate-limit base mirroring `rateLimitBaseDelayMs: 5_000`
    /// (adapter-retry.ts:246): a 429 pays the longer base, everything else
    /// the short one.
    pub const RETRY_RATE_LIMIT_DELAY: Duration = Duration::from_secs(5);

    static STATS_CACHE: LazyLock<Mutex<HashMap<String, (PoolStats, Instant)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn cache_len_for_test() -> usize {
        STATS_CACHE.lock().map(|m| m.len()).unwrap_or(0)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn cache_clear_for_test() {
        if let Ok(mut m) = STATS_CACHE.lock() {
            m.clear();
        }
    }

    /// Seed exactly what a successful fetch stores, for the memo test. The
    /// production write leg lives inside `get_pool_stats`; this is only the
    /// seam the test needs to prove a hit short-circuits without a fetch.
    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn cache_insert_for_test(pool_address: String, stats: PoolStats) {
        if let Ok(mut m) = STATS_CACHE.lock() {
            m.insert(pool_address, (stats, Instant::now()));
        }
    }

    /// TS `isRetriableError` (adapter-retry.ts:132-142) narrowed to what an
    /// HTTP GET can actually surface: 429 / "rate limit" / "too many
    /// requests" are always retriable, plus transport timeouts (the
    /// "rpc request timeout" arm). Parse failures and non-429 statuses fail
    /// immediately — retrying a 404 or a schema-drift payload is pure waste.
    #[cfg_attr(not(test), allow(dead_code))]
    pub fn is_retriable_pub(msg: &str) -> bool {
        is_retriable(msg)
    }

    fn is_retriable(msg: &str) -> bool {
        let m = msg.to_lowercase();
        m.contains("429")
            || m.contains("rate limit")
            || m.contains("too many requests")
            || m.contains("timed out")
            || m.contains("timeout")
    }

    fn is_rate_limited(msg: &str) -> bool {
        let m = msg.to_lowercase();
        m.contains("429") || m.contains("rate limit") || m.contains("too many requests")
    }

    /// Measured pool stats. Nullable legs match `MeteoraPoolStats` in
    /// engine/services.ts: absent means "the API omitted it", which is NOT
    /// the same as zero and must not be fabricated into one.
    #[derive(Debug, Default, Clone, PartialEq)]
    pub struct PoolStats {
        pub address: String,
        pub name: String,
        pub tvl_usd: f64,
        pub volume_24h_usd: f64,
        pub fees_24h_usd: f64,
        pub apr: f64,
        pub apy: f64,
        pub current_price: f64,
        pub fee_tvl_ratio_24h: Option<f64>,
        pub dynamic_fee_pct: Option<f64>,
        pub base_fee_pct: Option<f64>,
        /// `pool_config.bin_step` — feeds the entry-shape/range-width legs
        /// (wave 97), replacing the persisted pool_snapshots read. `None`
        /// when the payload omits it → tier/coverage fall back.
        pub bin_step: Option<i64>,
        pub has_farm: Option<bool>,
        pub farm_apr: Option<f64>,
        pub farm_apy: Option<f64>,
        pub is_blacklisted: Option<bool>,
        pub token_x_freeze_authority_disabled: Option<bool>,
        pub token_y_freeze_authority_disabled: Option<bool>,
    }

    fn num(v: Option<&Value>) -> Option<f64> {
        match v {
            Some(Value::Number(n)) => n.as_f64().filter(|f| f.is_finite()),
            _ => None,
        }
    }

    fn boolean(v: Option<&Value>) -> Option<bool> {
        match v {
            Some(Value::Bool(b)) => Some(*b),
            _ => None,
        }
    }

    fn str(v: Option<&Value>) -> Option<String> {
        match v {
            Some(Value::String(s)) => Some(s.clone()),
            _ => None,
        }
    }

    /// Window map lookup (`"24h"` / `"12h"` / `"1h"`). Absent key or absent
    /// window is `None` — TS treats a missing window as unknown, never 0.
    fn window<'a>(map: Option<&'a Value>, key: &str) -> Option<&'a Value> {
        map?.get(key)
    }

    /// Strict parse of one Data API pool payload. Returns `None` on any
    /// schema drift so the caller falls through to the next stats tier —
    /// the host never guesses a field TS would have rejected.
    pub fn parse_pool_stats(raw: &str, expected_address: &str) -> Option<PoolStats> {
        let v: Value = serde_json::from_str(raw).ok()?;
        let obj = v.as_object()?;

        let address = str(obj.get("address"))?;
        // Address mismatch means we parsed a different pool's payload.
        if address != expected_address {
            return None;
        }
        let name = str(obj.get("name"))?;
        let tvl_usd = num(obj.get("tvl"))?;
        let volume_24h_usd = num(window(obj.get("volume"), "24h"))?;
        let fees_24h_usd = num(window(obj.get("fees"), "24h"))?;
        let apr = num(obj.get("apr"))?;
        // TS requires only tvl/volume24h/fees24h/apr (meteora-datapi-service.ts:103)
        // and falls back to 0 for apy/current_price (:154-155). Match that
        // exactly: a host that required them would drop pools TS accepts.
        let apy = num(obj.get("apy")).unwrap_or(0.0);
        let current_price = num(obj.get("current_price")).unwrap_or(0.0);

        let token_x = obj.get("token_x");
        let token_y = obj.get("token_y");

        Some(PoolStats {
            address,
            name,
            tvl_usd,
            volume_24h_usd,
            fees_24h_usd,
            apr,
            apy,
            current_price,
            fee_tvl_ratio_24h: num(window(obj.get("fee_tvl_ratio"), "24h")),
            dynamic_fee_pct: num(obj.get("dynamic_fee_pct")),
            base_fee_pct: num(obj.get("pool_config").and_then(|c| c.get("base_fee_pct"))),
            bin_step: obj
                .get("pool_config")
                .and_then(|c| c.get("bin_step"))
                .and_then(Value::as_i64),
            has_farm: boolean(obj.get("has_farm")),
            farm_apr: num(obj.get("farm_apr")),
            farm_apy: num(obj.get("farm_apy")),
            is_blacklisted: boolean(obj.get("is_blacklisted")),
            token_x_freeze_authority_disabled: boolean(
                token_x.and_then(|t| t.get("freeze_authority_disabled")),
            ),
            token_y_freeze_authority_disabled: boolean(
                token_y.and_then(|t| t.get("freeze_authority_disabled")),
            ),
        })
    }

    /// Cached read: prune-then-check the 30s memo, fall through to
    /// `fetch_pool_stats` on a miss. Mirrors TS's `getPoolData` cache leg
    /// (meteora-datapi-service.ts:224-228). Lock poisoning (a panicked tick
    /// holding the mutex) degrades to a direct fetch, never a blocked cycle.
    /// Consumed by the tick's live stats tiers (waves 94 + 97): its `Some`
    /// is the pool's `known` flag AND the source of the gas/entry-shape
    /// stat legs (tvl, fees24h, bin_step, current price).
    pub fn get_pool_stats(
        base_url: &str,
        pool_address: &str,
        timeout: Duration,
    ) -> Option<PoolStats> {
        if let Ok(guard) = STATS_CACHE.lock() {
            if let Some((stats, at)) = guard.get(pool_address) {
                if at.elapsed() < CACHE_TTL {
                    return Some(stats.clone());
                }
            }
        }
        let stats = fetch_pool_stats(base_url, pool_address, timeout)?;
        if let Ok(mut guard) = STATS_CACHE.lock() {
            let now = Instant::now();
            guard.retain(|_, (_, at)| now.duration_since(*at) < CACHE_TTL);
            guard.insert(pool_address.to_string(), (stats.clone(), Instant::now()));
        }
        Some(stats)
    }

    /// HTTP GET with up-to-`MAX_RETRIES` extra attempts on retriable errors
    /// only. Approximates TS's `retryEffectWithBackoff({ maxRetries: 2 })` leg
    /// (meteora-datapi-service.ts:231-246): exponential `base × 2^n` wait
    /// (rate-limit errors pay the 5s base, everything else the 1s base), NOT
    /// an exact port — TS also adds 0-50% jitter and floors at the Retry-After
    /// header. Deferred deliberately: at one request per pool per tick the
    /// burst shape that jitter protects against cannot occur, and the Data
    /// API is keyless with no Retry-After convention. Revisit if the tier
    /// ever fans out beyond one-pool-at-a-time.
    /// non-retriable errors fail immediately. `None` on every failure class —
    /// the host mirrors TS's fail-through-to-the-next-tier behaviour rather
    /// than blocking a cycle.
    pub fn fetch_pool_stats(
        base_url: &str,
        pool_address: &str,
        timeout: Duration,
    ) -> Option<PoolStats> {
        match fetch_pool_stats_retry(base_url, pool_address, timeout) {
            Ok(v) => v,
            Err(e) => {
                eprintln!("[prismd] datapi fetch failed: {e}");
                None
            }
        }
    }

    fn fetch_pool_stats_retry(
        base_url: &str,
        pool_address: &str,
        timeout: Duration,
    ) -> Result<Option<PoolStats>, String> {
        let mut attempt: u32 = 0;
        loop {
            match fetch_pool_stats_err(base_url, pool_address, timeout) {
                ok @ Ok(_) => return ok,
                Err(e) if attempt < MAX_RETRIES && is_retriable(&e) => {
                    let base = if is_rate_limited(&e) {
                        RETRY_RATE_LIMIT_DELAY
                    } else {
                        RETRY_BASE_DELAY
                    };
                    std::thread::sleep(base.saturating_mul(1 << attempt.min(10)));
                    attempt += 1;
                }
                Err(e) => return Err(e),
            }
        }
    }
    /// Same as `fetch_pool_stats` but keeps the failure reason so the probe
    /// can print it. Callers that only need the fall-through signal should use
    /// `fetch_pool_stats`.
    pub fn fetch_pool_stats_err(
        base_url: &str,
        pool_address: &str,
        timeout: Duration,
    ) -> Result<Option<PoolStats>, String> {
        let url = format!("{}/pools/{}", base_url.trim_end_matches('/'), pool_address);
        let safe_url = crate::redact_url(&url);
        let client = crate::shared_http_client()?;
        let mut res = client
            .get(&url)
            .timeout(timeout)
            .send()
            .map_err(|e| format!("{safe_url}: {}", e.without_url()))?;
        if !res.status().is_success() {
            if res.status().as_u16() == 429 {
                // 429 text carries the rate-limit token so the retry leg
                // pays the long base; other statuses fail immediately.
                return Err(format!("{safe_url}: rate limit 429"));
            }
            return Ok(None);
        }
        let body = crate::read_bounded_body(&mut res, crate::MAX_HTTP_BODY_BYTES)
            .map_err(|e| format!("{safe_url}: {e}"))?;
        Ok(parse_pool_stats(&body, pool_address))
    }
}

/// Usage-vs-run decision for the `Ok(None)` CLI shapes (no `--ticks`):
/// an explicit `--help`/`-h` ALWAYS prints usage (even alongside a profile),
/// a bare invocation prints usage, and a profile env path with no `--ticks`
/// is the DAEMON — the infinite shadow loop paced by `scan_interval_ms`
/// (main sets `cfg.ticks = None` and the loop's `is_some_and` never breaks).
/// Regression this pins: the profile-daemon shape used to fall into the same
/// usage arm as `--help`, making daemon mode (and the box shadow unit)
/// unreachable. `--bogus`/lone `--ticks` never reach here (classify fails
/// closed with exit 2 first).
fn wants_usage(args: &[String]) -> bool {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        return true;
    }
    !args.iter().any(|a| a != "--help" && a != "-h")
}

/// Install the `ring` crypto provider as the process default (idempotent —
/// `install_default` errors when one is already set, which is fine).
///
/// `default_provider()` is deprecated upstream for lacking post-quantum kx
/// groups; we pin `ring` deliberately (see Cargo.toml: no cmake/nasm/clang
/// on the build box) and this client talks only to Solana RPC/Data-API
/// endpoints, so the allow is scoped here with the rationale recorded.
#[allow(deprecated)]
fn install_ring_provider() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

fn main() {
    // reqwest with `rustls-no-provider` has no default crypto provider: without
    // this, the first `Client::builder().build()` PANICS (reqwest's own client
    // construction asserts it).
    install_ring_provider();

    load_env_file(Path::new(".env"));
    // argv: [profile_env_path] [--ticks N]
    let args: Vec<String> = env::args().skip(1).collect();

    // `--datapi-probe <pool>`: one-shot live read-tier smoke test. Prints the
    // parsed measured legs or `none` (every failure class collapses to the
    // same fall-through-to-next-tier signal, matching TS). Not a scan mode —
    // it exists so the rustls/ring wiring can be verified against the real API
    // rather than assumed.
    if let Some(pos) = args.iter().position(|a| a == "--datapi-probe") {
        let Some(pool) = args.get(pos + 1) else {
            eprintln!("[prismd] --datapi-probe needs a pool address");
            std::process::exit(2);
        };
        let base = env::var("METEORA_DATA_API_URL")
            .unwrap_or_else(|_| datapi::DEFAULT_BASE_URL.to_string());
        match datapi::fetch_pool_stats(&base, pool, Duration::from_secs(10)) {
            Some(s) => println!(
                "[prismd] datapi probe {} name={} tvl={:.0} vol24={:.0} fees24={:.2} apr={:.4} price={:.6} base_fee_pct={:?} has_farm={:?} farm_apr={:?} blacklisted={:?}",
                s.address, s.name, s.tvl_usd, s.volume_24h_usd, s.fees_24h_usd,
                s.apr, s.current_price, s.base_fee_pct, s.has_farm, s.farm_apr, s.is_blacklisted
            ),
            None => {
                eprintln!("[prismd] datapi probe {pool}: none (transport/parse failure — falls through)");
                std::process::exit(1);
            }
        }
        return;
    }
    let cli_ticks = match parse_cli_ticks(&args).and_then(|t| classify_args(&args, t)) {
        Ok(None) => {
            if wants_usage(&args) {
                println!("prismd — paper-first Rust host (shadow only until parity green)");
                println!("usage: prismd [profile_env_path] [--ticks N]");
                return;
            }
            // Profile path, no --ticks: daemon — cfg.ticks = None lets the
            // scan loop below run forever at scan_interval.
            None
        }
        Ok(t) => t,
        Err(e) => {
            eprintln!("[prismd] {e}; usage: prismd [profile_env_path] [--ticks N]");
            std::process::exit(2);
        }
    };
    // Index-based skip (same as classify_args): a profile file literally
    // named e.g. `3` must still load under `--ticks 3`.
    let mut i = 0;
    while i < args.len() {
        if args[i] == "--ticks" {
            i += 2;
            continue;
        }
        load_env_file(Path::new(&args[i]));
        i += 1;
    }
    let mut cfg = match config::Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[prismd] bad config: {e}");
            std::process::exit(2);
        }
    };
    cfg.ticks = cli_ticks;
    // Key passthrough: report set/unset only, never values.
    let helius = if env::var_os("HELIUS_API_KEY").is_some() {
        "set"
    } else {
        "unset"
    };
    let systemone_key =
        if !cfg.cloudflare_account_id.is_empty() && !cfg.cloudflare_api_token.is_empty() {
            "set"
        } else {
            "unset"
        };
    let jup_key = if cfg.jupiter_api_key.is_empty() {
        "unset"
    } else {
        "set"
    };
    println!(
        "[prismd] paper shadow: sqlite={} interval_ms={} paper_usd={} systemone={} lean_kernels={} helius={helius} systemone_key={systemone_key} jup_key={jup_key}",
        cfg.sqlite_path,
        cfg.scan_interval_ms,
        cfg.paper_portfolio_usd,
        cfg.systemone_enabled,
        cfg.lean_bin
    );
    lean_health_check(&cfg.lean_bin);
    if cfg.agent_http_port != 0 {
        let port = cfg.agent_http_port;
        std::thread::Builder::new()
            .name("prismd-status".into())
            .spawn(move || {
                let listener = match std::net::TcpListener::bind(("127.0.0.1", port)) {
                    Ok(l) => l,
                    Err(e) => {
                        eprintln!("[prismd] status listener bind 127.0.0.1:{port} failed: {e}");
                        return;
                    }
                };
                eprintln!("[prismd] status listening on 127.0.0.1:{port} (loopback only)");
                for stream in listener.incoming() {
                    let mut stream = match stream {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
                    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
                    // ponytail: fixed 8KB peek, no httparse dep — path match only.
                    let mut buf = [0u8; 8192];
                    #[allow(clippy::needless_borrow)]
                    let n = match std::io::Read::read(&mut stream, &mut buf) {
                        Ok(n) => n,
                        Err(_) => continue,
                    };
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let path = req.split_whitespace().nth(1).unwrap_or("/");
                    let (code, reason, body) = if path == "/health" || path.starts_with("/health?") {
                        ("200", "OK", r#"{"ok":true,"service":"prismd"}"#.to_string())
                    } else if path == "/status" || path.starts_with("/status?") {
                        (crate::status_json_body().0, crate::status_json_body().1, crate::status_json_body().2)
                    } else {
                        ("404", "Not Found", r#"{"ok":false,"error":"not found"}"#.to_string())
                    };
                    let _ = std::io::Write::write_all(
                        &mut stream,
                        format!(
                            "HTTP/1.1 {code} {reason}\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                            body.len()
                        )
                        .as_bytes(),
                    );
                }
            })
            .ok();
    }
    let mut n = 0u64;
    loop {
        n += 1;
        tick(&cfg, n);
        if cfg.ticks.is_some_and(|t| n >= t) {
            break;
        }
        thread::sleep(Duration::from_millis(cfg.scan_interval_ms));
    }
}

/// GeckoTerminal stats tier (wave 98): the TS pipeline's SECOND source —
/// datapi miss falls through to here, gecko miss falls to heuristic (the
/// host reads legs None = fail-open; TS fabricates — documented
/// divergence). Mirrors engine/gecko-terminal-service.ts: the same 2.1s
/// claim-slot pacing (30 req/min keyless), the same numeric tolerance (GT
/// mixes JSON numbers and numeric strings), volume24 required > 0, reserve
/// REQUIRED (null reserve → unavailable, :220), fees = volume ×
/// (pool_fee_percentage/100 when present, else the binStep-modeled
/// `0.0025 + binStep/1e4` base rate — CL pools report null, live-verified).
/// NEVER a measured source: `feeIlRatioKnown`/accrual stay datapi-only
/// (gecko overlay in TS leaves farm/verification/freeze null).
mod gecko {
    use serde_json::Value;
    use std::collections::HashMap;
    use std::sync::{LazyLock, Mutex};
    use std::time::{Duration, Instant};

    pub const DEFAULT_BASE_URL: &str = "https://api.geckoterminal.com/api/v2";
    /// 30 req/min keyless → ≥2.1s between requests (28/min) — TS
    /// `DEFAULT_REQUEST_INTERVAL_MS` (gecko-terminal-service.ts:55).
    const REQUEST_INTERVAL: Duration = Duration::from_millis(2_100);
    /// Absolute instant the next request may start (TS nextGeckoRequestAt).
    static NEXT_SLOT: Mutex<Option<Instant>> = Mutex::new(None);
    /// BR5 parity: Gecko successes cache 5 min; failures negative-cache 60s so
    /// a datapi+Gecko outage doesn't pay a 2.1s pacing slot per pool per tick.
    pub const CACHE_TTL: Duration = Duration::from_secs(300);
    pub const MISS_CACHE_TTL: Duration = Duration::from_secs(60);
    const CACHE_MAX_ENTRIES: usize = 512;
    static STATS_CACHE: LazyLock<Mutex<HashMap<String, (GeckoStats, Instant)>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));
    static MISS_CACHE: LazyLock<Mutex<HashMap<String, Instant>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn cache_key(base_url: &str, pool: &str, base_fee_rate: f64) -> String {
        format!(
            "{}|{}|{:x}",
            base_url.trim_end_matches('/'),
            pool,
            base_fee_rate.to_bits()
        )
    }

    fn prune_stats_cache(map: &mut HashMap<String, (GeckoStats, Instant)>, now: Instant) {
        map.retain(|_, (_, at)| now.duration_since(*at) < CACHE_TTL);
        while map.len() >= CACHE_MAX_ENTRIES {
            let Some(oldest) = map
                .iter()
                .min_by_key(|(_, (_, at))| *at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            map.remove(&oldest);
        }
    }

    fn prune_miss_cache(map: &mut HashMap<String, Instant>, now: Instant) {
        map.retain(|_, at| now.duration_since(*at) < MISS_CACHE_TTL);
        while map.len() >= CACHE_MAX_ENTRIES {
            let Some(oldest) = map
                .iter()
                .min_by_key(|(_, at)| *at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            map.remove(&oldest);
        }
    }

    fn read_cached_stats(key: &str) -> Option<GeckoStats> {
        let mut cache = STATS_CACHE.lock().ok()?;
        match cache.get(key) {
            Some((stats, at)) if at.elapsed() < CACHE_TTL => Some(stats.clone()),
            Some(_) => {
                cache.remove(key);
                None
            }
            None => None,
        }
    }

    fn cached_miss(key: &str) -> bool {
        let Ok(mut cache) = MISS_CACHE.lock() else {
            return false;
        };
        match cache.get(key) {
            Some(at) if at.elapsed() < MISS_CACHE_TTL => true,
            Some(_) => {
                cache.remove(key);
                false
            }
            None => false,
        }
    }

    fn remember_miss(key: &str) {
        if let Ok(mut cache) = MISS_CACHE.lock() {
            let now = Instant::now();
            prune_miss_cache(&mut cache, now);
            cache.insert(key.to_string(), now);
        }
    }

    fn store_stats(key: &str, stats: GeckoStats) {
        if let Ok(mut cache) = STATS_CACHE.lock() {
            let now = Instant::now();
            prune_stats_cache(&mut cache, now);
            cache.insert(key.to_string(), (stats, now));
        }
        if let Ok(mut misses) = MISS_CACHE.lock() {
            misses.remove(key);
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn cache_clear_for_test() {
        if let Ok(mut cache) = STATS_CACHE.lock() {
            cache.clear();
        }
        if let Ok(mut misses) = MISS_CACHE.lock() {
            misses.clear();
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn cache_len_for_test() -> usize {
        STATS_CACHE.lock().map(|m| m.len()).unwrap_or(0)
    }

    /// Claim-slot arithmetic (TS claimGeckoRequestSlot, :182): wait until
    /// the reserved slot (or now), then push the slot one interval past
    /// max(now, slot). Pure so the test feeds (next, now) directly.
    pub fn reserve_slot(next: Option<Instant>, now: Instant) -> (Instant, Instant) {
        let start = match next {
            Some(t) if t > now => t,
            _ => now,
        };
        (start, start + REQUEST_INTERVAL)
    }

    /// Block until this request's slot arrives (tick is sync; sleeping under
    /// the mutex serializes callers — the desired pacing behavior).
    fn claim_slot() {
        let mut next = NEXT_SLOT.lock().unwrap_or_else(|p| p.into_inner());
        let now = Instant::now();
        let (start, new_next) = reserve_slot(*next, now);
        *next = Some(new_next);
        if start > now {
            std::thread::sleep(start - now);
        }
    }

    /// TS `readFiniteNumber` parity (:118): JSON number OR non-empty
    /// numeric string → finite f64; everything else → None.
    fn finite(v: Option<&Value>) -> Option<f64> {
        let n = match v {
            Some(Value::Number(n)) => n.as_f64(),
            Some(Value::String(s)) => {
                let t = s.trim();
                if t.is_empty() {
                    None
                } else {
                    t.parse::<f64>().ok()
                }
            }
            _ => None,
        };
        n.filter(|f| f.is_finite())
    }

    /// Usable GeckoTerminal pool stats (TS GeckoPoolStats): reserve and
    /// volume are non-null here because the parser rejects their absence.
    #[derive(Debug, Clone)]
    pub struct GeckoStats {
        pub tvl_usd: f64,
        /// Carried for the fee-math proof in tests (fees derive from it);
        /// the tick consumes only tvl/fees/price.
        #[cfg_attr(not(test), allow(dead_code))]
        pub volume_24h_usd: f64,
        pub fees_24h_usd: f64,
        pub current_price: Option<f64>,
    }

    /// TS `parseGeckoPoolStats` (:196) plus `getPoolStats`'s reserve
    /// rejection (:220): unusable shape / volume ≤ 0 / reserve missing →
    /// None (the caller logs once). `base_fee_rate` is the binStep-modeled
    /// base-fee fraction used only when the payload reports no fee.
    pub fn parse_pool_stats(raw: &Value, base_fee_rate: f64) -> Option<GeckoStats> {
        let attrs = raw.get("data")?.get("attributes")?;
        let volume = finite(attrs.get("volume_usd").and_then(|v| v.get("h24")))?;
        if volume <= 0.0 {
            return None;
        }
        let reserve = finite(attrs.get("reserve_in_usd"))?;
        if reserve <= 0.0 {
            return None;
        }
        // TS parseFeePercentageFraction: finite, ≥0 → percent/100; null or
        // junk → the binStep-modeled rate (CL pools: field is null).
        let fee_rate = finite(attrs.get("pool_fee_percentage"))
            .filter(|p| *p >= 0.0)
            .map(|p| p / 100.0)
            .unwrap_or(base_fee_rate);
        Some(GeckoStats {
            tvl_usd: reserve,
            volume_24h_usd: volume,
            fees_24h_usd: volume * fee_rate,
            current_price: finite(attrs.get("base_token_price_usd")),
        })
    }

    /// One paced GET. Any failure → None with a warn, never an error the
    /// tick must handle — the fail-through shape of TS getGeckoPoolStats.
    pub fn get_pool_stats(
        base_url: &str,
        pool: &str,
        base_fee_rate: f64,
        timeout: Duration,
    ) -> Option<GeckoStats> {
        let key = cache_key(base_url, pool, base_fee_rate);
        if let Some(cached) = read_cached_stats(&key) {
            return Some(cached);
        }
        if cached_miss(&key) {
            return None;
        }
        claim_slot();
        let url = format!(
            "{}/networks/solana/pools/{}",
            base_url.trim_end_matches('/'),
            pool
        );
        match crate::rpc::get_json(&url, timeout, None) {
            Ok(v) => match parse_pool_stats(&v, base_fee_rate) {
                Some(parsed) => {
                    store_stats(&key, parsed.clone());
                    Some(parsed)
                }
                None => {
                    eprintln!("[prismd] gecko payload unusable for {pool} (volume/reserve)");
                    remember_miss(&key);
                    None
                }
            },
            Err(e) => {
                eprintln!("[prismd] gecko fetch failed for {pool}: {e} (stats fall through)");
                remember_miss(&key);
                None
            }
        }
    }
}

// ─── Discovery + screener: the host builds the ENTER candidate universe ───
// Port of TS adapter.discoverPools (adapter-service.ts:5605) + the private
// envelope/row validators (:836-1016) + ScreenerLive (screener-service.ts)
// + loadDiscoveryPools' top-3 consumption (program.ts:5549-5592). One wave,
// exact chain: envelope + pagination validity → row-shape validity →
// launchpad truthy-filter → mapper → adapter TVL floor + top-50 → four
// screener gates (TVL re-check, volume authenticity feesMeasured=true,
// annualized fee/TVL floor, bounded top-10 on-chain bin-utilization probe)
// → STABLE fee/TVL DESC sort → enrichment split → top-3 candidates.
// Shadow-only: the tick logs the candidates; consuming them (the ENTER
// gate chain) is the next wave — TS still owns every decision.
mod discovery {
    use serde_json::Value;
    use std::time::Duration;
    use url::Url;

    /// TS `MAX_BIN_UTILIZATION_CHECKS` (screener-service.ts:24): only the
    /// top 10 by fee/TVL get the on-chain bin probe; the rest pass through
    /// unfiltered (the per-pool scan loop re-applies the gate with full data
    /// before any ENTER).
    pub const MAX_BIN_UTILIZATION_CHECKS: usize = 10;
    /// TS adapter tail: `discovery.pools.filter(tvl >= min).slice(0, 50)`.
    pub const ADAPTER_TOP_POOLS: usize = 50;
    /// TS loadDiscoveryPools: `screened.slice(0, 3)` extend the scan set.
    pub const TOP_CANDIDATES: usize = 3;

    #[derive(Debug, Clone, PartialEq)]
    pub struct DiscoveredPool {
        pub address: String,
        pub tvl_usd: f64,
        pub volume24h_usd: f64,
        pub fees24h_usd: f64,
        pub apr: f64,
        pub bin_step: f64,
        pub token_x: String,
        pub token_y: String,
        pub created_at_ms: Option<f64>,
    }

    /// TS `ScreenedPool` (services.ts:877) — note: no binStep (TS drops it
    /// at the gate seam too).
    #[derive(Debug, Clone, PartialEq)]
    pub struct ScreenedPool {
        pub address: String,
        pub tvl_usd: f64,
        pub volume24h_usd: f64,
        pub fees24h_usd: f64,
        pub apr: f64,
        pub fee_il_ratio: f64,
        pub volume_auth: f64,
        pub bin_utilization: f64,
        pub bin_utilization_known: bool,
        pub token_x: String,
        pub token_y: String,
        pub created_at_ms: Option<f64>,
    }

    /// `ScreenerConfig` (screener-service.ts:9) — built from the SAME config
    /// values as TS's `screenerLayerConfig` (program.ts:1437).
    #[derive(Debug, Clone, Copy)]
    pub struct ScreenerCfg {
        pub min_tvl_usd: f64,
        pub min_fee_ratio: f64,
        pub volume_auth_threshold: f64,
        pub min_bin_utilization: f64,
    }

    // ── JSON predicates, exact ports of adapter-service.ts:723-740 ────────
    // serde_json keeps payload text order (preserve_order feature), so
    // `describe` matches TS `Object.keys().slice(0,5)` byte-for-byte.

    fn is_number_value(v: &Value) -> bool {
        // TS: typeof number && Number.isFinite — JSON carries no NaN/Inf,
        // but an out-of-range literal (1e400) parses to a non-finite f64 in
        // both languages, so the finiteness check is real.
        v.is_number() && v.as_f64().is_some_and(f64::is_finite)
    }

    fn is_string_value(v: &Value) -> bool {
        v.is_string()
    }

    fn describe(v: &Value) -> String {
        match v {
            Value::Null => "null".to_string(),
            Value::Array(a) => format!("array(length={})", a.len()),
            Value::Object(o) => format!(
                "object(keys={})",
                o.keys().take(5).cloned().collect::<Vec<_>>().join(",")
            ),
            Value::String(_) => "string".to_string(),
            Value::Number(_) => "number".to_string(),
            Value::Bool(_) => "boolean".to_string(),
        }
    }

    fn is_ts_truthy(v: &Value) -> bool {
        match v {
            Value::Null | Value::Bool(false) => false,
            Value::String(s) => !s.is_empty(),
            Value::Number(n) => n.as_f64().is_some_and(|x| x != 0.0),
            _ => true,
        }
    }

    // ── Envelope + pagination (adapter-service.ts:836-897) ────────────────

    fn envelope_parts(v: &Value) -> Option<(f64, f64, f64, f64, &Vec<Value>)> {
        let o = v.as_object()?;
        let total = o.get("total")?;
        let pages = o.get("pages")?;
        let current = o.get("current_page")?;
        let page_size = o.get("page_size")?;
        if !is_number_value(total)
            || !is_number_value(pages)
            || !is_number_value(current)
            || !is_number_value(page_size)
        {
            return None;
        }
        let data = o.get("data")?.as_array()?;
        Some((
            total.as_f64()?,
            pages.as_f64()?,
            current.as_f64()?,
            page_size.as_f64()?,
            data,
        ))
    }

    fn is_safe_int(n: f64) -> bool {
        n.fract() == 0.0 && n.abs() <= 9_007_199_254_740_991.0
    }

    fn pagination_numbers_valid(
        total: f64,
        pages: f64,
        current: f64,
        response_page_size: f64,
    ) -> bool {
        is_safe_int(total)
            && total >= 0.0
            && is_safe_int(pages)
            && pages >= 0.0
            && is_safe_int(current)
            && current >= 1.0
            && is_safe_int(response_page_size)
            && response_page_size >= 0.0
    }

    fn pagination_range_valid(
        total: f64,
        pages: f64,
        current: f64,
        response_page_size: f64,
        requested_page: Option<i64>,
        page_size: i64,
    ) -> bool {
        if total == 0.0 {
            return requested_page.is_none()
                || requested_page.is_some_and(|r| {
                    current == r as f64 && response_page_size == page_size as f64
                });
        }
        if pages < 1.0 || response_page_size < 1.0 || current > pages {
            return false;
        }
        let Some(r) = requested_page else {
            return true;
        };
        current == r as f64 && response_page_size == page_size as f64
    }

    fn discovery_pagination_valid(
        total: f64,
        pages: f64,
        current: f64,
        response_page_size: f64,
        requested_page: Option<i64>,
        page_size: i64,
    ) -> bool {
        pagination_numbers_valid(total, pages, current, response_page_size)
            && pagination_range_valid(
                total,
                pages,
                current,
                response_page_size,
                requested_page,
                page_size,
            )
    }

    // ── Row validity (adapter-service.ts:978-1016) — the exact 7 checks ───

    fn has_pool_scalars(o: &serde_json::Map<String, Value>) -> bool {
        is_string_value(o.get("address").unwrap_or(&Value::Null))
            && is_number_value(o.get("tvl").unwrap_or(&Value::Null))
            && is_number_value(o.get("apr").unwrap_or(&Value::Null))
    }

    fn has_pool_token_leg(v: Option<&Value>) -> bool {
        v.and_then(Value::as_object)
            .is_some_and(|leg| is_string_value(leg.get("address").unwrap_or(&Value::Null)))
    }

    fn is_valid_pool_row(v: &Value) -> bool {
        let Some(o) = v.as_object() else {
            return false;
        };
        if !has_pool_scalars(o) {
            return false;
        }
        if !has_pool_token_leg(o.get("token_x")) || !has_pool_token_leg(o.get("token_y")) {
            return false;
        }
        let config_ok = o
            .get("pool_config")
            .and_then(Value::as_object)
            .is_some_and(|c| is_number_value(c.get("bin_step").unwrap_or(&Value::Null)));
        if !config_ok {
            return false;
        }
        let volume_ok = o
            .get("volume")
            .and_then(Value::as_object)
            .is_some_and(|vol| is_number_value(vol.get("24h").unwrap_or(&Value::Null)));
        if !volume_ok {
            return false;
        }
        o.get("fees")
            .and_then(Value::as_object)
            .is_some_and(|f| is_number_value(f.get("24h").unwrap_or(&Value::Null)))
    }

    // ── Mapper (adapter-service.ts:1092 `toDiscoveredPool`) ───────────────
    // Only the fields the discovery→screener→candidate chain consumes are
    // ported; the radar/launch extras (1h windows, curves, safety metadata)
    // belong to the market-gate/launch paths, not yet ported (honest scope).

    fn to_discovered_pool(row: &Value) -> Option<DiscoveredPool> {
        let address = row.get("address")?.as_str()?.to_string();
        let tvl_usd = row.get("tvl")?.as_f64()?;
        let volume24h_usd = row.get("volume")?.get("24h")?.as_f64()?;
        let fees24h_usd = row.get("fees")?.get("24h")?.as_f64()?;
        let apr = row.get("apr")?.as_f64()?;
        let bin_step = row.get("pool_config")?.get("bin_step")?.as_f64()?;
        let token_x = row.get("token_x")?.get("address")?.as_str()?.to_string();
        let token_y = row.get("token_y")?.get("address")?.as_str()?.to_string();
        // applyPoolCreatedAt: non-finite or <= 0 leaves the field ABSENT;
        // seconds-scale timestamps are promoted to ms.
        let created_at_ms = row
            .get("created_at")
            .and_then(Value::as_f64)
            .filter(|c| c.is_finite() && *c > 0.0)
            .map(|c| {
                if c > 1_000_000_000_000.0 {
                    c
                } else {
                    c * 1000.0
                }
            });
        Some(DiscoveredPool {
            address,
            tvl_usd,
            volume24h_usd,
            fees24h_usd,
            apr,
            bin_step,
            token_x,
            token_y,
            created_at_ms,
        })
    }

    // ── parseDiscoveryResponse (adapter-service.ts:940-976) ───────────────

    pub fn parse_discovery_page(
        v: &Value,
        url: &str,
        requested_page: Option<i64>,
        page_size: i64,
    ) -> Result<Vec<DiscoveredPool>, String> {
        let safe_url = crate::redact_url(url);
        let Some((total, pages, current, response_page_size, data)) = envelope_parts(v) else {
            return Err(format!(
                "Meteora API returned non-envelope payload ({}) from {safe_url}",
                describe(v)
            ));
        };
        if !discovery_pagination_valid(
            total,
            pages,
            current,
            response_page_size,
            requested_page,
            page_size,
        ) {
            return Err(format!(
                "Meteora API returned malformed pagination metadata from {safe_url}"
            ));
        }
        let valid: Vec<&Value> = data.iter().filter(|r| is_valid_pool_row(r)).collect();
        if !data.is_empty() && valid.is_empty() {
            eprintln!(
                "[prismd] Pool discovery: ALL pool objects had invalid shape; treating as a schema error"
            );
            return Err(format!(
                "Meteora API returned {} pool rows but none matched the expected shape. Likely a schema change. Pool discovery disabled for this cycle.",
                data.len()
            ));
        }
        if valid.len() < data.len() {
            eprintln!(
                "[prismd] Pool discovery: some pool objects had invalid shape and were dropped dropped={} kept={} total={total} pages={pages}",
                data.len() - valid.len(),
                valid.len()
            );
        }
        Ok(valid
            .into_iter()
            .filter(|row| !is_ts_truthy(&row["launchpad"]))
            .filter_map(to_discovered_pool)
            .collect())
    }

    /// TS `adapter.discoverPools` tail: TVL floor + `.slice(0, 50)`.
    /// No-arg path: requestedPage is always null (the rotation paths belong
    /// to autonomous/fallen-angel mode, not yet ported), which makes
    /// page_size inert — both `pageSize` arms of TS's
    /// isPaginationRangeValid are behind `requestedPage !== null`; TS still
    /// computes `safeMeteoraPageSize(url) ?? 1000`, mirrored by the 1000.
    pub fn adapter_discover(
        v: &Value,
        url: &str,
        min_tvl_usd: f64,
    ) -> Result<Vec<DiscoveredPool>, String> {
        let mut pools = parse_discovery_page(v, url, None, 1000)?;
        pools.retain(|p| p.tvl_usd >= min_tvl_usd);
        pools.truncate(ADAPTER_TOP_POOLS);
        Ok(pools)
    }

    // ── checkVolumeAuthenticity (strategy-service.ts:195-236), score-only ─
    // feesMeasured=true is the screener's unconditional argument (its data
    // is Data-API-sourced); the host ports the argument for exactness. The
    // TS flag STRINGS are logs-only and not ported.

    pub fn check_volume_authenticity(
        tvl_usd: f64,
        volume24h_usd: f64,
        fees24h_usd: f64,
        fees_measured: bool,
    ) -> f64 {
        if tvl_usd == 0.0 {
            return 0.0;
        }
        let mut score: f64 = 1.0;
        let vol_tvl_ratio = volume24h_usd / tvl_usd;
        if vol_tvl_ratio > 10.0 {
            score -= 0.3;
        } else if vol_tvl_ratio > 5.0 {
            score -= 0.15;
        }
        if fees_measured && volume24h_usd > 0.0 {
            let fee_rate = fees24h_usd / volume24h_usd;
            if fee_rate < 0.0002 || fee_rate > 0.02 {
                score -= 0.2;
            }
        }
        if tvl_usd < 5000.0 && volume24h_usd > 100000.0 {
            score -= 0.5;
        }
        score.max(0.0)
    }

    // ── ScreenerLive.screenPools core (screener-service.ts:48-127) ────────

    pub fn screen_gates(pools: Vec<DiscoveredPool>, cfg: &ScreenerCfg) -> Vec<ScreenedPool> {
        let mut screened = Vec::new();
        for pool in pools {
            if pool.tvl_usd < cfg.min_tvl_usd {
                continue;
            }
            let auth =
                check_volume_authenticity(pool.tvl_usd, pool.volume24h_usd, pool.fees24h_usd, true);
            if auth < cfg.volume_auth_threshold {
                continue;
            }
            // Discovery data is Data-API-sourced → measured fees; the
            // screening heuristic (NOT computeFeeIlRatio — no bin-drift IL
            // here): annualized fee/TVL, 0 when either side is non-positive.
            let fee_to_tvl = if pool.fees24h_usd > 0.0 && pool.tvl_usd > 0.0 {
                (pool.fees24h_usd * 365.0) / pool.tvl_usd
            } else {
                0.0
            };
            if fee_to_tvl < cfg.min_fee_ratio {
                continue;
            }
            screened.push(ScreenedPool {
                fee_il_ratio: fee_to_tvl,
                volume_auth: auth,
                bin_utilization: 0.0,
                bin_utilization_known: false,
                address: pool.address,
                tvl_usd: pool.tvl_usd,
                volume24h_usd: pool.volume24h_usd,
                fees24h_usd: pool.fees24h_usd,
                apr: pool.apr,
                token_x: pool.token_x,
                token_y: pool.token_y,
                created_at_ms: pool.created_at_ms,
            });
        }
        // TS `Array.prototype.sort` is stable and the comparator never sees
        // NaN (finite fees/tvl), so ties keep payload order — Rust's
        // `sort_by` is stable; total_cmp keeps the descending arithmetic
        // comparator's order for the ±inf corner (JS would leave it
        // unspecified).
        screened.sort_by(|a, b| b.fee_il_ratio.total_cmp(&a.fee_il_ratio));
        screened
    }

    /// Gates + the bounded top-10 enrichment. `fetch_window` returns the
    /// windowed bin utilization (Ok) or a fetch failure (None → pass-through
    /// unfiltered, exactly TS's `binArray === null || !reservesKnown`
    /// arm — the host collapses both TS shapes into one Err because
    /// known=true + zero window bins is unreachable in production: the
    /// SDK's window always contains the active bin's own account slots).
    pub fn screen<F: FnMut(&str) -> Option<f64>>(
        pools: Vec<DiscoveredPool>,
        cfg: &ScreenerCfg,
        mut fetch_window: F,
    ) -> Vec<ScreenedPool> {
        let mut enriched: Vec<ScreenedPool> = Vec::new();
        for (i, candidate) in screen_gates(pools, cfg).into_iter().enumerate() {
            if i >= MAX_BIN_UTILIZATION_CHECKS {
                enriched.push(candidate);
                continue;
            }
            match fetch_window(&candidate.address) {
                None => enriched.push(candidate),
                Some(utilization) if utilization < cfg.min_bin_utilization => {
                    eprintln!(
                        "[prismd] Candidate filtered by bin utilization pool={} utilization={utilization:.2} min={:.2}",
                        candidate.address, cfg.min_bin_utilization
                    );
                }
                Some(utilization) => {
                    let mut annotated = candidate;
                    annotated.bin_utilization = utilization;
                    annotated.bin_utilization_known = true;
                    enriched.push(annotated);
                }
            }
        }
        enriched
    }

    /// TS net discovery gate (shouldDiscoverPools ∧ autonomous == "off"):
    /// the host models no autonomous mode, so the net condition is exactly
    /// enable ∧ paper — screenPools never runs in autonomous mode in TS
    /// (program.ts:5564 returns first).
    pub fn should_discover(enable_pool_discovery: bool, paper_trading: bool) -> bool {
        enable_pool_discovery && paper_trading
    }

    /// BR6 parity: recurring discovery keeps at most 50 pools after the TVL
    /// filter, so cap the server page size at 100 (2x slice headroom) instead
    /// of the 1000-row default (~1.6 MB raw per tick).
    pub const RECURRING_DISCOVERY_PAGE_SIZE_CAP: i64 = 100;

    /// Resolve `page_size` from a discovery URL (default 1000); None when the
    /// URL is malformed or the value is non-positive/non-integer.
    pub fn safe_meteora_page_size(base_url: &str) -> Option<i64> {
        Url::parse(base_url).ok()?;
        let query = base_url
            .split_once('?')
            .map(|(_, q)| q.split('#').next().unwrap_or(q))
            .unwrap_or("");
        let mut raw: Option<&str> = None;
        for part in query.split('&') {
            if let Some((key, value)) = part.split_once('=') {
                if key == "page_size" {
                    raw = Some(value);
                }
            }
        }
        let configured = match raw {
            Some(value) => value.parse::<i64>().ok()?,
            None => 1000,
        };
        (configured > 0).then_some(configured)
    }

    /// Rewrite a discovery URL with the recurring page-size cap while
    /// preserving every other query parameter and the operator URL's shape.
    pub fn recurring_discovery_url(base_url: &str) -> String {
        if Url::parse(base_url).is_err() {
            return base_url.to_string();
        }
        let page_size = safe_meteora_page_size(base_url)
            .unwrap_or(1000)
            .min(RECURRING_DISCOVERY_PAGE_SIZE_CAP);
        let (before_fragment, fragment) = match base_url.split_once('#') {
            Some((before, frag)) => (before, Some(frag)),
            None => (base_url, None),
        };
        let (base, query) = match before_fragment.split_once('?') {
            Some((base, query)) => (base, Some(query)),
            None => (before_fragment, None),
        };
        let mut parts: Vec<String> = query
            .map(|q| {
                q.split('&')
                    .filter(|part| !part.is_empty())
                    .map(str::to_string)
                    .collect()
            })
            .unwrap_or_default();
        let mut found = false;
        for part in parts.iter_mut() {
            if part == "page_size" {
                *part = format!("page_size={page_size}");
                found = true;
            } else if let Some((key, _)) = part.split_once('=') {
                if key == "page_size" {
                    *part = format!("page_size={page_size}");
                    found = true;
                }
            }
        }
        if !found {
            parts.push(format!("page_size={page_size}"));
        }
        let mut out = base.to_string();
        out.push('?');
        out.push_str(&parts.join("&"));
        if let Some(frag) = fragment {
            out.push('#');
            out.push_str(frag);
        }
        out
    }

    /// One discovery pass per tick: fetch the LIST page, run the chain,
    /// emit TS's own console lines. Any transport/parse/envelope failure
    /// funnels into TS's single fallback warn (its DiscoverPoolsError
    /// messages are byte-mirrored for the envelope/pagination/schema arms;
    /// the transport arm carries the host's own reqwest wording — different
    /// logger, same diagnostic, never asserted). The top-3 candidates are
    /// NOT yet consumed by the host loop (next wave) — logged only.
    pub fn run(cfg: &crate::config::Config) -> Vec<ScreenedPool> {
        let timeout = Duration::from_secs(10);
        let url = recurring_discovery_url(cfg.meteora_pools_url.as_str());
        let url = url.as_str();
        let pools = match crate::rpc::get_json(url, timeout, None)
            .and_then(|v| adapter_discover(&v, url, cfg.discovery_min_tvl_usd))
        {
            Ok(p) => p,
            Err(msg) => {
                eprintln!(
                    "[prismd] Pool discovery failed; falling back to watchlist-only mode: {msg}"
                );
                return Vec::new();
            }
        };
        let screener_cfg = ScreenerCfg {
            min_tvl_usd: cfg.discovery_min_tvl_usd,
            min_fee_ratio: cfg.discovery_min_fee_ratio,
            volume_auth_threshold: cfg.volume_auth_threshold,
            min_bin_utilization: cfg.min_bin_utilization,
        };
        let rpc_url = cfg.solana_rpc_url.as_str();
        let screened = screen(pools, &screener_cfg, |address| {
            match crate::rpc::bin_window_utilization(rpc_url, address, timeout) {
                Ok(u) => Some(u),
                Err(e) => {
                    eprintln!("[prismd] Bin data unavailable for candidate — skipping utilization gate pool={address} error={e}");
                    None
                }
            }
        });
        if screened.is_empty() {
            return Vec::new();
        }
        // TS's own console lines (program.ts:5583-5586), byte-mirrored:
        // console.info → stdout, toFixed(2) → {:.2}.
        println!("Discovered {} candidate pools", screened.len());
        for candidate in screened.iter().take(TOP_CANDIDATES) {
            println!(
                "  Candidate: {} (fee/IL: {:.2})",
                candidate.address, candidate.fee_il_ratio
            );
        }
        screened
    }
}

// ─── Paper ENTER shadow: discovery → supported gates → persisted verdict ───
// This is deliberately not a position writer. The candidate shape still lacks
// the full safety screen, weighted score, confidence policy, and range inputs.
mod paper_enter {
    use super::discovery::ScreenedPool;
    use super::{config, datapi, gecko, PoolStatEntry};
    use std::time::Duration;

    pub const MIN_ENTRY_SIZE_USD: f64 = 10.0;

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Action {
        None,
        Would,
        Blocked,
    }

    impl Action {
        pub fn as_str(self) -> &'static str {
            match self {
                Self::None => "none",
                Self::Would => "would",
                Self::Blocked => "blocked",
            }
        }
    }

    #[derive(Debug, Clone)]
    pub struct Verdict {
        pub action: Action,
        pub candidate: String,
        pub reason: &'static str,
        pub size_usd: f64,
    }

    #[derive(Debug, Clone, Copy)]
    pub struct RiskFacts {
        pub open: i64,
        pub max_open: i64,
        pub pool_open: i64,
        pub max_per_pool: i64,
        pub pool_exposure_usd: f64,
        pub portfolio_usd: f64,
        pub max_allocation_pct: f64,
        pub max_entry_usd: f64,
        pub cooldown_until: Option<i64>,
        pub now_ms: i64,
        pub halted: bool,
        pub drawdown_veto: Option<bool>,
        pub paper_pass: Option<bool>,
    }

    #[derive(Debug, Clone, Copy)]
    pub struct Evidence {
        pub active_bin_id: Option<i32>,
        pub bin_step: Option<i64>,
        pub current_price: Option<f64>,
        pub fee_il_ratio: Option<f64>,
    }

    fn none() -> Verdict {
        Verdict {
            action: Action::None,
            candidate: String::new(),
            reason: "no-candidate",
            size_usd: 0.0,
        }
    }

    fn blocked(candidate: &ScreenedPool, reason: &'static str) -> Verdict {
        Verdict {
            action: Action::Blocked,
            candidate: candidate.address.clone(),
            reason,
            size_usd: 0.0,
        }
    }

    fn risk_reason(risk: RiskFacts) -> Option<&'static str> {
        if risk.open >= risk.max_open {
            return Some("portfolio-capacity");
        }
        if risk.pool_open >= risk.max_per_pool {
            return Some("pool-capacity");
        }
        if risk.cooldown_until.is_some_and(|until| until > risk.now_ms) {
            return Some("cooldown");
        }
        if risk.halted {
            return Some("rolling-pnl-halt");
        }
        if risk.drawdown_veto == Some(true) {
            return Some("drawdown-veto");
        }
        if risk.paper_pass != Some(true) {
            return Some("paper-validation");
        }
        None
    }

    fn funded_size(risk: RiskFacts) -> f64 {
        let cap = risk.portfolio_usd * risk.max_allocation_pct;
        let headroom = (cap - risk.pool_exposure_usd).max(0.0);
        risk.max_entry_usd.min(headroom)
    }

    pub fn enrich(cfg: &config::Config, candidate: &ScreenedPool, now_ms: i64) -> Evidence {
        let timeout = Duration::from_secs(10);
        let chain =
            crate::rpc::get_lb_pair_state(&cfg.solana_rpc_url, &candidate.address, timeout).ok();
        let chain_bin_step = chain.map(|(_, step)| i64::from(step));
        let stats = datapi::get_pool_stats(&cfg.meteora_data_api_url, &candidate.address, timeout)
            .map(|stats| PoolStatEntry::from_datapi(stats, chain_bin_step))
            .or_else(|| {
                if !cfg.gecko_terminal_enabled {
                    return None;
                }
                let bin_step = chain_bin_step?;
                let base_fee_rate = 0.0025 + (bin_step as f64) / 10_000.0;
                gecko::get_pool_stats(
                    &cfg.gecko_base_url,
                    &candidate.address,
                    base_fee_rate,
                    timeout,
                )
                .map(|stats| PoolStatEntry::from_gecko(stats, chain_bin_step))
            });
        let active_bin_id = chain.map(|(active, _)| active);
        let concentration = active_bin_id
            .and_then(|active| {
                crate::rpc::get_bin_array_with_ttl(
                    &cfg.solana_rpc_url,
                    &candidate.address,
                    i64::from(active),
                    timeout,
                    crate::rpc::resolve_bin_window_cache_ttl(cfg.scan_interval_ms),
                )
                .map(|(_, slots)| slots)
            })
            .map(|slots| {
                super::concentration_multiplier(&slots, i64::from(active_bin_id.unwrap_or(0)))
            })
            .unwrap_or(1.0);
        let window = super::read_pool_price_window(&cfg.sqlite_path, &candidate.address, now_ms);
        let drift = super::snapshot_price_drift(&window).map(|(price, ts)| super::PriceDrift {
            previous_price: price,
            previous_timestamp_ms: ts,
        });
        let current_price = stats.as_ref().and_then(|stats| stats.current_price);
        let fee_il_ratio = stats.as_ref().and_then(|stats| {
            if !stats.measured {
                return None;
            }
            Some(super::compute_fee_il_ratio(
                stats.tvl_usd,
                stats.fees_24h_usd,
                stats.current_price?,
                now_ms,
                stats.bin_step?,
                concentration,
                drift,
            ))
        });
        Evidence {
            active_bin_id,
            bin_step: chain_bin_step,
            current_price,
            fee_il_ratio,
        }
    }

    pub fn evaluate(
        candidate: &ScreenedPool,
        evidence: Evidence,
        risk: RiskFacts,
        il_protection_enabled: bool,
        min_fee_il_ratio: f64,
    ) -> Verdict {
        if let Some(reason) = risk_reason(risk) {
            return blocked(candidate, reason);
        }
        let size = funded_size(risk);
        if size < MIN_ENTRY_SIZE_USD {
            return blocked(candidate, "allocation-floor");
        }
        if !candidate.bin_utilization_known {
            return blocked(candidate, "bin-utilization-unknown");
        }
        if evidence.active_bin_id.is_none()
            || evidence.bin_step.is_none()
            || evidence.current_price.is_none()
        {
            return blocked(candidate, "chain-facts-unknown");
        }
        if il_protection_enabled {
            let Some(ratio) = evidence.fee_il_ratio else {
                return blocked(candidate, "fee-il-unknown");
            };
            if ratio < min_fee_il_ratio {
                return blocked(candidate, "fee-il-floor");
            }
        }
        Verdict {
            action: Action::Would,
            candidate: candidate.address.clone(),
            reason: "supported-gates-pass",
            size_usd: size,
        }
    }

    pub fn run(
        cfg: &config::Config,
        candidates: &[ScreenedPool],
        risk: RiskFacts,
        now_ms: i64,
    ) -> Verdict {
        let Some(candidate) = candidates.first() else {
            return none();
        };
        if let Some(reason) = risk_reason(risk) {
            return blocked(candidate, reason);
        }
        let evidence = enrich(cfg, candidate, now_ms);
        evaluate(
            candidate,
            evidence,
            risk,
            cfg.il_protection_enabled,
            cfg.min_fee_il_ratio,
        )
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        fn candidate() -> ScreenedPool {
            ScreenedPool {
                address: "pool".into(),
                tvl_usd: 100_000.0,
                volume24h_usd: 500_000.0,
                fees24h_usd: 5_000.0,
                apr: 100.0,
                fee_il_ratio: 18.25,
                volume_auth: 0.9,
                bin_utilization: 0.8,
                bin_utilization_known: true,
                token_x: "x".into(),
                token_y: "y".into(),
                created_at_ms: None,
            }
        }

        fn risk() -> RiskFacts {
            RiskFacts {
                open: 0,
                max_open: 3,
                pool_open: 0,
                max_per_pool: 2,
                pool_exposure_usd: 0.0,
                portfolio_usd: 10_000.0,
                max_allocation_pct: 0.4,
                max_entry_usd: 500.0,
                cooldown_until: None,
                now_ms: 1_000,
                halted: false,
                drawdown_veto: Some(false),
                paper_pass: Some(true),
            }
        }

        fn evidence() -> Evidence {
            Evidence {
                active_bin_id: Some(100),
                bin_step: Some(20),
                current_price: Some(1.0),
                fee_il_ratio: Some(2.0),
            }
        }

        #[test]
        fn capacity_and_risk_precedence_is_stable() {
            assert_eq!(risk_reason(risk()), None);
            assert_eq!(
                risk_reason(RiskFacts { open: 3, ..risk() }),
                Some("portfolio-capacity")
            );
            assert_eq!(
                risk_reason(RiskFacts {
                    pool_open: 2,
                    ..risk()
                }),
                Some("pool-capacity")
            );
            assert_eq!(
                risk_reason(RiskFacts {
                    halted: true,
                    ..risk()
                }),
                Some("rolling-pnl-halt")
            );
            assert_eq!(
                risk_reason(RiskFacts {
                    drawdown_veto: Some(true),
                    ..risk()
                }),
                Some("drawdown-veto")
            );
        }

        #[test]
        fn would_enter_requires_known_evidence_and_the_fee_floor() {
            let would = evaluate(&candidate(), evidence(), risk(), true, 1.2);
            assert_eq!(would.action, Action::Would);
            assert_eq!(would.size_usd, 500.0);
            assert_eq!(
                evaluate(
                    &candidate(),
                    Evidence {
                        fee_il_ratio: None,
                        ..evidence()
                    },
                    risk(),
                    true,
                    1.2,
                )
                .reason,
                "fee-il-unknown"
            );
            assert_eq!(
                evaluate(
                    &candidate(),
                    Evidence {
                        fee_il_ratio: Some(1.2),
                        ..evidence()
                    },
                    risk(),
                    true,
                    1.2,
                )
                .action,
                Action::Would
            );
            assert_eq!(
                evaluate(
                    &candidate(),
                    Evidence {
                        fee_il_ratio: Some(1.19),
                        ..evidence()
                    },
                    risk(),
                    true,
                    1.2,
                )
                .reason,
                "fee-il-floor"
            );
        }

        #[test]
        fn unknown_utilization_and_small_allocation_block() {
            let unknown = ScreenedPool {
                bin_utilization_known: false,
                ..candidate()
            };
            assert_eq!(
                evaluate(&unknown, evidence(), risk(), true, 1.2).reason,
                "bin-utilization-unknown"
            );
            let tight = RiskFacts {
                pool_exposure_usd: 3_999.0,
                ..risk()
            };
            assert_eq!(
                evaluate(&candidate(), evidence(), tight, true, 1.2).reason,
                "allocation-floor"
            );
        }
    }
}

/// Solana JSON-RPC 2.0 client — the host's ONLY chain read surface.
///
/// Scope deliberately minimal: `getBalance` (native SOL lamports),
/// `getParsedTokenAccountsByOwner` (SPL holdings) and `getAccountInfo`
/// (the `LbPair` state read) are the calls the wallet and stats tiers need
/// before pricing. Pricing (Jupiter `fetchTokenPrices`) is a separate tier,
/// and tx submission is Phase 3's LAST item — paper-first per the plan.
///
/// Fail-closed everywhere: a transport error, a non-2xx status, an RPC-level
/// `error` object, or an unexpected result shape all yield `Err` with the
/// reason. The caller decides how to degrade (TS's `readWalletSnapshot`
/// degrades SPL enumeration to SOL-only; it never degrades the SOL read
/// itself, because native SOL is real capital).
mod rpc {
    use serde_json::{json, Value};
    use std::collections::{HashMap, HashSet};
    use std::sync::{LazyLock, Mutex};
    use std::time::{Duration, Instant};

    fn read_u64_le(data: &[u8], offset: usize) -> Result<u64, String> {
        let end = offset
            .checked_add(8)
            .ok_or_else(|| "u64 offset overflow".to_string())?;
        let slice = data
            .get(offset..end)
            .ok_or_else(|| format!("short buffer reading u64 at {offset}"))?;
        let bytes: [u8; 8] = slice
            .try_into()
            .map_err(|_| format!("expected 8-byte slice at {offset}"))?;
        Ok(u64::from_le_bytes(bytes))
    }

    fn read_i64_le(data: &[u8], offset: usize) -> Result<i64, String> {
        let end = offset
            .checked_add(8)
            .ok_or_else(|| "i64 offset overflow".to_string())?;
        let slice = data
            .get(offset..end)
            .ok_or_else(|| format!("short buffer reading i64 at {offset}"))?;
        let bytes: [u8; 8] = slice
            .try_into()
            .map_err(|_| format!("expected 8-byte slice at {offset}"))?;
        Ok(i64::from_le_bytes(bytes))
    }

    /// Both token programs are enumerated by the wallet-valuation path (the
    /// tick reads legacy first, Token-2022 second — TS `readWalletHoldingsRaw`
    /// loop, adapter-service.ts:2866).
    pub const TOKEN_PROGRAM_ID: &str = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
    pub const TOKEN_2022_PROGRAM_ID: &str = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
    /// Wrapped-SOL mint — the price key for the native lamport leg in the
    /// Jupiter batch (TS `SOL_MINT`; native and wSOL are distinct storage,
    /// so the two legs never double-count).
    pub const SOL_MINT: &str = "So11111111111111111111111111111111111111112";
    pub const LAMPORTS_PER_SOL: f64 = 1_000_000_000.0;

    /// A per-call request id. Not a session: the host is single-threaded per
    /// tick, and the id exists only so a mismatched response can be detected.
    fn next_id() -> u64 {
        use std::sync::atomic::{AtomicU64, Ordering};
        static SEQ: AtomicU64 = AtomicU64::new(1);
        SEQ.fetch_add(1, Ordering::Relaxed)
    }

    fn post(url: &str, body: Value, timeout: Duration) -> Result<Value, String> {
        let client = crate::shared_http_client()?;
        let safe_url = crate::redact_url(url);
        let mut res = client
            .post(url)
            .timeout(timeout)
            .json(&body)
            .send()
            .map_err(|e| format!("{safe_url}: {}", e.without_url()))?;
        if !res.status().is_success() {
            return Err(format!("{safe_url}: HTTP {}", res.status().as_u16()));
        }
        let text = crate::read_bounded_body(&mut res, crate::MAX_HTTP_BODY_BYTES)
            .map_err(|e| format!("{safe_url}: {e}"))?;
        let parsed: Value =
            serde_json::from_str(&text).map_err(|e| format!("{safe_url}: json: {e}"))?;
        // An RPC-level error object is a failure even under HTTP 200 — this is
        // how "Method not found" / rate-limit / bad-params arrive. A JSON-RPC
        // `"error": null` is a success envelope, not an error.
        if let Some(err) = parsed.get("error").filter(|err| !err.is_null()) {
            return Err(format!("{safe_url}: rpc error: {err}"));
        }
        Ok(parsed)
    }

    /// Native SOL lamports for `pubkey`. Mirrors `readNativeSolBalance`
    /// (adapter-service.ts:2826-2845) minus the 30s cache (the host reads once
    /// per tick and the cache is a per-process TS concern).
    pub fn get_balance_lamports(url: &str, pubkey: &str, timeout: Duration) -> Result<u64, String> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": next_id(),
            "method": "getBalance",
            "params": [pubkey, { "commitment": "confirmed" }],
        });
        let res = post(url, body, timeout)?;
        let value = res
            .get("result")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_u64)
            .ok_or_else(|| {
                format!(
                    "{}: getBalance: missing result.value",
                    crate::redact_url(url)
                )
            })?;
        Ok(value)
    }

    /// Anchor discriminator of the DLMM `LbPair` account (sighash of
    /// "account:LbPair", embedded in the IDL shipped with @meteora-ag/dlmm).
    #[allow(dead_code)]
    pub const LB_PAIR_DISCRIMINATOR: [u8; 8] = [33, 11, 49, 98, 181, 101, 177, 13];
    /// Byte offset of `active_id` (i32 LE) inside a `LbPair` account:
    /// 8-byte discriminator + repr(C) walk of StaticParameters (size 32,
    /// align 4) + VariableParameters (size 32, align 8) + bump_seed [u8;1] +
    /// bin_step_seed [u8;2] + pair_type u8 → 8+32+32+1+2+1 = 76. `bin_step`
    /// (u16 LE) follows immediately at 80 — both live-validated: the same
    /// account yielded activeId == the TS SDK's `getActiveBin().binId`
    /// (2463 == 2463, 2026-09-22) and bin_step 20 == the Data API's
    /// `pool_config.bin_step`. The IDL marks the type
    /// `serialization: "bytemuck"` (repr(C) POD), so the layout is fixed.
    pub const ACTIVE_ID_OFFSET: usize = 76;
    #[allow(dead_code)]
    pub const BIN_STEP_OFFSET: usize = 80;
    /// TS `LB_PAIR_ACTIVE_SLICE` (engine/bin-layout.ts): active_id i32 +
    /// bin_step u16, the only LbPair bytes the tick consumes.
    pub const LB_PAIR_ACTIVE_SLICE_OFFSET: usize = ACTIVE_ID_OFFSET;
    pub const LB_PAIR_ACTIVE_SLICE_LEN: usize = 6;

    /// Pure parse of a raw `LbPair` account: discriminator check, then
    /// `(active_id, bin_step)`. TS reads the same pair off `lbPair`
    /// (adapter-service.ts:3729 for binStep).
    #[allow(dead_code)]
    pub fn parse_lb_pair(data: &[u8]) -> Result<(i32, u16), String> {
        if data.len() < BIN_STEP_OFFSET + 2 {
            return Err(format!("lbPair account too short: {} bytes", data.len()));
        }
        if data[..8] != LB_PAIR_DISCRIMINATOR {
            return Err("discriminator mismatch (not a DLMM LbPair account)".to_string());
        }
        let active_id = i32::from_le_bytes([
            data[ACTIVE_ID_OFFSET],
            data[ACTIVE_ID_OFFSET + 1],
            data[ACTIVE_ID_OFFSET + 2],
            data[ACTIVE_ID_OFFSET + 3],
        ]);
        let bin_step = u16::from_le_bytes([data[BIN_STEP_OFFSET], data[BIN_STEP_OFFSET + 1]]);
        Ok((active_id, bin_step))
    }

    /// Decode the 6-byte `LbPair` freshness slice (`active_id` i32 LE +
    /// `bin_step` u16 LE). Any length mismatch is anomalous — a provider
    /// ignoring `dataSlice` returns the full account and must not be
    /// decoded at these offsets. Mirrors TS `decodeActiveSlice`.
    pub fn decode_active_slice(data: &[u8]) -> Result<(i32, u16), String> {
        if data.len() != LB_PAIR_ACTIVE_SLICE_LEN {
            return Err(format!(
                "active slice must be {LB_PAIR_ACTIVE_SLICE_LEN} bytes, got {}",
                data.len()
            ));
        }
        let active_id = i32::from_le_bytes([data[0], data[1], data[2], data[3]]);
        let bin_step = u16::from_le_bytes([data[4], data[5]]);
        Ok((active_id, bin_step))
    }

    /// LIVE `(active_id, bin_step)` for the `lb_pair` account via the 6-byte
    /// `dataSlice` at offset 76 (BR26) instead of downloading the full 904 B
    /// LbPair account every tick. Host twin of TS `readActiveSlice`
    /// (engine/adapter-service.ts:3520): ONE RPC, no SDK.
    pub fn get_lb_pair_state(
        url: &str,
        lb_pair: &str,
        timeout: Duration,
    ) -> Result<(i32, u16), String> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": next_id(),
            "method": "getAccountInfo",
            "params": [lb_pair, {
                "encoding": "base64",
                "commitment": "confirmed",
                "dataSlice": {
                    "offset": LB_PAIR_ACTIVE_SLICE_OFFSET,
                    "length": LB_PAIR_ACTIVE_SLICE_LEN,
                },
            }],
        });
        let res = post(url, body, timeout)?;
        use base64::Engine as _;
        let safe_url = crate::redact_url(url);
        let b64 = res
            .get("result")
            .and_then(|r| r.get("value"))
            .and_then(|v| v.get("data"))
            .and_then(|d| d.get(0))
            .and_then(Value::as_str)
            .ok_or_else(|| format!("{safe_url}: getAccountInfo: missing data[0]"))?;
        let data = base64::engine::general_purpose::STANDARD
            .decode(b64)
            .map_err(|e| format!("{safe_url}: base64: {e}"))?;
        decode_active_slice(&data)
    }

    /// Meteora DLMM program — owner of every `LbPair` and `BinArray` account.
    /// Program address: `LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo`.
    pub const DLMM_PROGRAM_ID: &str = "LBUZKhRxPF3XUpBCjp4YzTKgLccjZhTSDM9YuVaPwxo";
    /// `MAX_BIN_PER_ARRAY` (SDK CONSTANTS table, live value "70").
    /// Test-only since the parser derives SIZE from the account itself — its
    /// remaining job is the fixture cross-check (advisory: CONSTANTS never
    /// gate production parsing).
    #[cfg(test)]
    pub const BIN_ARRAY_SIZE: i64 = 70;
    /// Anchor discriminator of a `BinArray` account.
    #[allow(dead_code)]
    pub const BIN_ARRAY_DISCRIMINATOR: [u8; 8] = [92, 142, 92, 220, 5, 148, 70, 181];
    pub const BIN_ARRAY_BINS_OFFSET: usize = 56; // disc8 + index i64 + version u8 + pad7 + lb_pair 32
    /// One `Bin` slot: repr(C) with u128 fields → 16-byte aligned; on the
    /// CI/host target (aarch64 + x86-64) u128 aligns to 16 → 144 bytes.
    /// Validated against the captured fixture (see `parse_bin_array` tests).
    pub const BIN_SLOT_SIZE: usize = 144;
    pub const BIN_ARRAY_BINS_PER_ARRAY: i64 = 70;
    const BIN_MIN_FIELDS_END: usize = 48;

    /// One slot of a `BinArray`: `(bin_id, liquidity_supply)`. `bin_id`
    /// derives from the array's index (lower = index × 70, k-th slot =
    /// lower + k — the SDK's `getBinIdIndexInBinArray` inverts exactly
    /// this); `liquidity_supply` is the concentration weight TS's
    /// `computeConcentrationMultiplier` reads.
    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct BinSlot {
        pub bin_id: i64,
        /// IDL `Bin.amount_x` (u64 LE, slot bytes 0..8) — the SDK's
        /// `reserveX` (strategy-service.ts:231 reads `b.xAmount`). Parsed
        /// for the screener's bin-utilization OR (x || y || supply); the
        /// concentration weight below is unchanged.
        pub reserve_x: u64,
        /// IDL `Bin.amount_y` (u64 LE, slot bytes 8..16) — the SDK's
        /// `reserveY`.
        pub reserve_y: u64,
        pub liquidity_supply: u128,
    }

    /// Pure parse of a raw `BinArray` account → `(index, slots)`. Fails
    /// closed on a bad discriminator/short buffer; slots are parsed while
    /// full 144-byte records fit (the caller picks the account whose
    /// `[index×70, index×70+69]` range contains the active bin — the same
    /// containment test the SDK's `isBinIdWithinBinArray` performs).
    #[allow(dead_code)]
    pub fn parse_bin_array(data: &[u8]) -> Result<(i64, Vec<BinSlot>), String> {
        if data.len() < BIN_ARRAY_BINS_OFFSET + BIN_SLOT_SIZE {
            return Err(format!("bin array account too short: {} bytes", data.len()));
        }
        if data[..8] != BIN_ARRAY_DISCRIMINATOR {
            return Err("discriminator mismatch (not a DLMM BinArray account)".to_string());
        }
        // SIZE derived from the ACCOUNT, not the CONSTANTS table (advisory):
        // version-proof and self-validating — exact division or reject. The
        // SDK's MAX_BIN_PER_ARRAY cross-checks this in the fixture test.
        let payload = data.len() - BIN_ARRAY_BINS_OFFSET;
        if !payload.is_multiple_of(BIN_SLOT_SIZE) {
            return Err(format!(
                "bin payload {payload} is not a multiple of the {BIN_SLOT_SIZE}-byte slot"
            ));
        }
        let size = payload / BIN_SLOT_SIZE;
        let index = read_i64_le(data, 8)?;
        let mut slots = Vec::with_capacity(size);
        for k in 0..size {
            let base = BIN_ARRAY_BINS_OFFSET + k * BIN_SLOT_SIZE;
            let bin_id = index
                .checked_mul(size as i64)
                .and_then(|lower| lower.checked_add(k as i64))
                .ok_or_else(|| "bin id overflow".to_string())?;
            let liq_lo = read_u64_le(data, base + 32)?;
            let liq_hi = read_u64_le(data, base + 40)?;
            let reserve_x = read_u64_le(data, base)?;
            let reserve_y = read_u64_le(data, base + 8)?;
            slots.push(BinSlot {
                bin_id,
                reserve_x,
                reserve_y,
                liquidity_supply: u128::from(liq_lo) | (u128::from(liq_hi) << 64),
            });
        }
        Ok((index, slots))
    }

    /// Does the array at `index` with `size` slots hold `active_id`? The
    /// SDK's `isBinIdWithinBinArray` over `getBinArrayLowerUpperBinId` bounds
    /// (index×size ..= index×size+size−1) — pure comparison, NO division
    /// (the signed-index floor hazard does not apply: the index arrives from
    /// the account itself, never derived from activeId). One definition for
    /// the picker below and the tests; negative indexes mirror the JS BN math
    /// exactly (−1 covers −70..−1).
    #[allow(dead_code)]
    pub fn bin_array_contains(index: i64, active_id: i64, size: i64) -> bool {
        let lower = index.wrapping_mul(size);
        active_id >= lower && active_id < lower.wrapping_add(size)
    }

    // ── Sliced BinArray reads (BR4/BR26 parity) ───────────────────────────
    // The TS engine reads only a ±20-bin window around the active bin via
    // PDA-derived `BinArray` accounts + `dataSlice` (bin-layout.ts). The
    // host used to download every BinArray of the pool with a full-account
    // getProgramAccounts (~31 × 10 KB = ~314 KB per tick); the PDA window is
    // at most 41 slots (~5.9 KB raw) and normally one getMultipleAccounts.

    /// TS adapter `getBinArray` window: `getBinsAroundActiveBin(20, 20)`
    /// filtered INCLUSIVE to `[active-20, active+20]` — up to 41 ids.
    pub const BIN_WINDOW_HALF: i64 = 20;
    /// TS BR15 bins-around memo bounds: scanInterval × 2 clamped to
    /// [60s, 180s].
    pub const BIN_WINDOW_CACHE_MIN_TTL_MS: u64 = 60_000;
    pub const BIN_WINDOW_CACHE_MAX_TTL_MS: u64 = 180_000;
    pub const DEFAULT_BIN_WINDOW_CACHE_TTL: Duration = Duration::from_secs(180);
    const BIN_WINDOW_CACHE_MAX_ENTRIES: usize = 256;

    pub fn resolve_bin_window_cache_ttl_ms(scan_interval_ms: u64) -> u64 {
        scan_interval_ms
            .saturating_mul(2)
            .clamp(BIN_WINDOW_CACHE_MIN_TTL_MS, BIN_WINDOW_CACHE_MAX_TTL_MS)
    }

    pub fn resolve_bin_window_cache_ttl(scan_interval_ms: u64) -> Duration {
        Duration::from_millis(resolve_bin_window_cache_ttl_ms(scan_interval_ms))
    }

    pub fn bin_array_index_for(bin_id: i64) -> i64 {
        bin_id.div_euclid(BIN_ARRAY_BINS_PER_ARRAY)
    }

    #[allow(dead_code)]
    pub fn slot_index_for(bin_id: i64, array_index: i64) -> i64 {
        bin_id - array_index * BIN_ARRAY_BINS_PER_ARRAY
    }

    /// One `dataSlice` window inside one BinArray account (TS
    /// `sliceWindowForArray`).
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct ArraySliceWindow {
        pub array_index: i64,
        pub offset: usize,
        pub length: usize,
        pub start_bin_id: i64,
        pub slot_count: usize,
    }

    pub fn slice_window_for_array(
        lo_bin_id: i64,
        hi_bin_id: i64,
        array_index: i64,
    ) -> Option<ArraySliceWindow> {
        let array_lo = array_index * BIN_ARRAY_BINS_PER_ARRAY;
        let array_hi = array_lo + BIN_ARRAY_BINS_PER_ARRAY - 1;
        let start = lo_bin_id.max(array_lo);
        let end = hi_bin_id.min(array_hi);
        if end < start {
            return None;
        }
        let start_slot = start - array_lo;
        let slot_count = end - start + 1;
        Some(ArraySliceWindow {
            array_index,
            offset: BIN_ARRAY_BINS_OFFSET + (start_slot as usize) * BIN_SLOT_SIZE,
            length: (slot_count as usize) * BIN_SLOT_SIZE,
            start_bin_id: start,
            slot_count: slot_count as usize,
        })
    }

    pub fn slice_windows_for_range(lo_bin_id: i64, hi_bin_id: i64) -> Vec<ArraySliceWindow> {
        let first = bin_array_index_for(lo_bin_id);
        let last = bin_array_index_for(hi_bin_id);
        let mut out = Vec::new();
        let mut index = first;
        while index <= last {
            if let Some(window) = slice_window_for_array(lo_bin_id, hi_bin_id, index) {
                out.push(window);
            }
            if index == i64::MAX {
                break;
            }
            index += 1;
        }
        out
    }

    /// Decode one 144 B (or prefix-minimum 48 B) bin slot slice. Mirrors TS
    /// `decodeBinSlot`: amount_x @0, amount_y @8, supply u128 @32..48.
    pub fn decode_bin_slot(data: &[u8], bin_id: i64) -> Result<BinSlot, String> {
        if data.len() < BIN_MIN_FIELDS_END {
            return Err(format!("bin slot too short: {} bytes", data.len()));
        }
        let reserve_x = read_u64_le(data, 0)?;
        let reserve_y = read_u64_le(data, 8)?;
        let liq_lo = read_u64_le(data, 32)?;
        let liq_hi = read_u64_le(data, 40)?;
        Ok(BinSlot {
            bin_id,
            reserve_x,
            reserve_y,
            liquidity_supply: u128::from(liq_lo) | (u128::from(liq_hi) << 64),
        })
    }

    /// Decode one sliced BinArray window. `None` (uninitialized account)
    /// zero-fills slots like TS `fetchSlicedArrayWindow`, except when the
    /// window covers the active bin (anomalous → Err). Length mismatch is
    /// rejected so a provider ignoring `dataSlice` can never be decoded.
    pub fn decode_sliced_array_window(
        bytes: Option<&[u8]>,
        window: &ArraySliceWindow,
        active_id: i64,
    ) -> Result<Vec<BinSlot>, String> {
        match bytes {
            None => {
                let end_bin = window.start_bin_id + window.slot_count as i64;
                if active_id >= window.start_bin_id && active_id < end_bin {
                    return Err(format!(
                        "bin array {} missing while covering active bin {active_id}",
                        window.array_index
                    ));
                }
                Ok((0..window.slot_count)
                    .map(|slot| BinSlot {
                        bin_id: window.start_bin_id + slot as i64,
                        reserve_x: 0,
                        reserve_y: 0,
                        liquidity_supply: 0,
                    })
                    .collect())
            }
            Some(data) => {
                if data.len() != window.length {
                    return Err(format!(
                        "bin array slice length mismatch: expected {}, got {}",
                        window.length,
                        data.len()
                    ));
                }
                let mut slots = Vec::with_capacity(window.slot_count);
                for slot in 0..window.slot_count {
                    let base = slot * BIN_SLOT_SIZE;
                    let bin_id = window.start_bin_id + slot as i64;
                    slots.push(decode_bin_slot(&data[base..base + BIN_SLOT_SIZE], bin_id)?);
                }
                Ok(slots)
            }
        }
    }

    /// Solana `create_program_address`: hash seeds + program id + marker and
    /// reject candidates that decompress to an ed25519 curve point.
    fn create_program_address(seeds: &[&[u8]], program_bytes: &[u8]) -> Result<[u8; 32], String> {
        let mut buf = Vec::new();
        for seed in seeds {
            buf.extend_from_slice(seed);
        }
        buf.extend_from_slice(program_bytes);
        buf.extend_from_slice(b"ProgramDerivedAddress");
        use sha2::{Digest, Sha256};
        let digest = Sha256::digest(&buf);
        let mut out = [0u8; 32];
        out.copy_from_slice(&digest);
        let point = curve25519_dalek::edwards::CompressedEdwardsY(out);
        if point.decompress().is_some() {
            return Err("PDA candidate lies on the ed25519 curve".to_string());
        }
        Ok(out)
    }

    /// Solana `find_program_address` bump search (255 down to 0).
    pub fn find_program_address(seeds: &[&[u8]], program_id: &str) -> Result<(String, u8), String> {
        let program = crate::base58_decode(program_id)?;
        if program.len() != 32 {
            return Err(format!("program id must be 32 bytes: {program_id}"));
        }
        if seeds.iter().any(|seed| seed.len() > 32) {
            return Err("PDA seed exceeds 32 bytes".to_string());
        }
        for bump in (0u8..=255).rev() {
            let bump_seed = [bump];
            let mut with_bump = Vec::with_capacity(seeds.len() + 1);
            with_bump.extend_from_slice(seeds);
            with_bump.push(&bump_seed);
            if let Ok(bytes) = create_program_address(&with_bump, &program) {
                return Ok((crate::base58_encode(&bytes), bump));
            }
        }
        Err("unable to find a viable program address bump".to_string())
    }

    /// Derive the DLMM `BinArray` PDA for `(lb_pair, array_index)` — SDK
    /// `deriveBinArray` seeds `[b"bin_array", lb_pair, index_i64_le]`.
    pub fn derive_bin_array_pda(lb_pair: &str, array_index: i64) -> Result<String, String> {
        let pool = crate::base58_decode(lb_pair)?;
        if pool.len() != 32 {
            return Err(format!("lb_pair must be a 32-byte pubkey: {lb_pair}"));
        }
        let index_bytes = array_index.to_le_bytes();
        let (address, _bump) = find_program_address(
            &[b"bin_array", pool.as_slice(), index_bytes.as_slice()],
            DLMM_PROGRAM_ID,
        )?;
        Ok(address)
    }

    /// `getMultipleAccounts` with one base64 `dataSlice` applied to all keys.
    /// Returns one `Option<bytes>` per key in request order (`None` = missing
    /// account). Mirrors TS `getMultipleAccountsInfo` slice reads.
    fn get_multiple_accounts_slices(
        url: &str,
        keys: &[String],
        offset: usize,
        length: usize,
        timeout: Duration,
    ) -> Result<Vec<Option<Vec<u8>>>, String> {
        use base64::Engine as _;
        let body = json!({
            "jsonrpc": "2.0",
            "id": next_id(),
            "method": "getMultipleAccounts",
            "params": [keys, {
                "encoding": "base64",
                "commitment": "confirmed",
                "dataSlice": {"offset": offset, "length": length},
            }],
        });
        let res = post(url, body, timeout)?;
        let safe_url = crate::redact_url(url);
        let values = res
            .get("result")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_array)
            .ok_or_else(|| format!("{safe_url}: getMultipleAccounts: missing result.value"))?;
        if values.len() != keys.len() {
            return Err(format!(
                "{safe_url}: getMultipleAccounts returned {} accounts for {} keys",
                values.len(),
                keys.len()
            ));
        }
        let mut out = Vec::with_capacity(values.len());
        for value in values {
            if value.is_null() {
                out.push(None);
                continue;
            }
            let b64 = value
                .get("data")
                .and_then(|d| d.get(0))
                .and_then(Value::as_str)
                .ok_or_else(|| format!("{safe_url}: getMultipleAccounts: missing data[0]"))?;
            let raw = base64::engine::general_purpose::STANDARD
                .decode(b64)
                .map_err(|e| format!("{safe_url}: base64: {e}"))?;
            out.push(Some(raw));
        }
        Ok(out)
    }

    fn fetch_sliced_window_slots(
        url: &str,
        lb_pair: &str,
        active_id: i64,
        timeout: Duration,
    ) -> Result<Vec<BinSlot>, String> {
        let lo = active_id.saturating_sub(BIN_WINDOW_HALF);
        let hi = active_id.saturating_add(BIN_WINDOW_HALF);
        let windows = slice_windows_for_range(lo, hi);
        if windows.is_empty() {
            return Err(format!("empty bin window for active bin {active_id}"));
        }
        let mut pdas = Vec::with_capacity(windows.len());
        for window in &windows {
            pdas.push(derive_bin_array_pda(lb_pair, window.array_index)?);
        }
        // getMultipleAccounts has a single dataSlice for all keys; group
        // windows sharing the same slice config (normally one window = one
        // RPC; a boundary-crossing window pays one per array).
        let mut grouped: std::collections::BTreeMap<(usize, usize), Vec<usize>> =
            std::collections::BTreeMap::new();
        for (idx, window) in windows.iter().enumerate() {
            grouped
                .entry((window.offset, window.length))
                .or_default()
                .push(idx);
        }
        let mut fetched: Vec<Option<Vec<u8>>> = vec![None; windows.len()];
        for ((offset, length), idxs) in grouped {
            let keys: Vec<String> = idxs.iter().map(|&idx| pdas[idx].clone()).collect();
            let values = get_multiple_accounts_slices(url, &keys, offset, length, timeout)
                .map_err(|e| {
                    eprintln!("[prismd] bin-array sliced query failed for {lb_pair}: {e}");
                    e
                })?;
            for (pos, &idx) in idxs.iter().enumerate() {
                fetched[idx] = values.get(pos).cloned().flatten();
            }
        }
        let mut slots = Vec::new();
        for (window, bytes) in windows.iter().zip(fetched.iter()) {
            let mut decoded = decode_sliced_array_window(bytes.as_deref(), window, active_id)
                .map_err(|e| {
                    eprintln!("[prismd] bin-array slice decode failed for {lb_pair}: {e}");
                    e
                })?;
            slots.append(&mut decoded);
        }
        Ok(slots)
    }

    struct CachedBinWindow {
        lo: i64,
        hi: i64,
        slots: Vec<BinSlot>,
        fetched_at: Instant,
    }

    static BIN_WINDOW_CACHE: LazyLock<Mutex<HashMap<String, CachedBinWindow>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn cached_bin_window(lb_pair: &str, active_id: i64, ttl: Duration) -> Option<Vec<BinSlot>> {
        let mut cache = BIN_WINDOW_CACHE.lock().ok()?;
        let now = Instant::now();
        cache.retain(|_, entry| {
            now.duration_since(entry.fetched_at)
                < Duration::from_millis(BIN_WINDOW_CACHE_MAX_TTL_MS)
        });
        let entry = cache.get(lb_pair)?;
        if now.duration_since(entry.fetched_at) >= ttl {
            cache.remove(lb_pair);
            return None;
        }
        // Bounded TTL reuse only while the active bin has not moved out of
        // the cached window; a pool that walked away refetches immediately.
        if active_id >= entry.lo && active_id <= entry.hi {
            Some(entry.slots.clone())
        } else {
            None
        }
    }

    fn store_bin_window(lb_pair: &str, active_id: i64, slots: &[BinSlot]) {
        let Ok(mut cache) = BIN_WINDOW_CACHE.lock() else {
            return;
        };
        let now = Instant::now();
        let max_ttl = Duration::from_millis(BIN_WINDOW_CACHE_MAX_TTL_MS);
        cache.retain(|_, entry| now.duration_since(entry.fetched_at) < max_ttl);
        while cache.len() >= BIN_WINDOW_CACHE_MAX_ENTRIES {
            let Some(oldest) = cache
                .iter()
                .min_by_key(|(_, entry)| entry.fetched_at)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            cache.remove(&oldest);
        }
        cache.insert(
            lb_pair.to_string(),
            CachedBinWindow {
                lo: active_id.saturating_sub(BIN_WINDOW_HALF),
                hi: active_id.saturating_add(BIN_WINDOW_HALF),
                slots: slots.to_vec(),
                fetched_at: now,
            },
        );
    }

    fn fetch_bin_window_cached(
        url: &str,
        lb_pair: &str,
        active_id: i64,
        timeout: Duration,
        ttl: Duration,
    ) -> Result<Vec<BinSlot>, String> {
        if let Some(slots) = cached_bin_window(lb_pair, active_id, ttl) {
            return Ok(slots);
        }
        let slots = fetch_sliced_window_slots(url, lb_pair, active_id, timeout)?;
        store_bin_window(lb_pair, active_id, &slots);
        Ok(slots)
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn bin_window_cache_clear_for_test() {
        if let Ok(mut cache) = BIN_WINDOW_CACHE.lock() {
            cache.clear();
        }
    }

    pub fn get_bin_array_with_ttl(
        url: &str,
        lb_pair: &str,
        active_id: i64,
        timeout: Duration,
        ttl: Duration,
    ) -> Option<(i64, Vec<BinSlot>)> {
        match fetch_bin_window_cached(url, lb_pair, active_id, timeout, ttl) {
            Ok(slots) => Some((bin_array_index_for(active_id), slots)),
            Err(_) => None,
        }
    }

    #[allow(dead_code)]
    pub fn get_bin_array(
        url: &str,
        lb_pair: &str,
        active_id: i64,
        timeout: Duration,
    ) -> Option<(i64, Vec<BinSlot>)> {
        get_bin_array_with_ttl(
            url,
            lb_pair,
            active_id,
            timeout,
            DEFAULT_BIN_WINDOW_CACHE_TTL,
        )
    }

    /// TS `computeBinUtilization`'s per-bin OR (strategy-service.ts:239):
    /// a bin is active when ANY leg holds value; unknown/empty report 0 and
    /// are screened by the caller (see the window doc above).
    pub fn slot_active(slot: &BinSlot) -> bool {
        slot.reserve_x > 0 || slot.reserve_y > 0 || slot.liquidity_supply > 0
    }

    pub fn window_utilization(
        arrays: &[(i64, Vec<BinSlot>)],
        active_id: i64,
    ) -> Result<f64, String> {
        let lo = active_id - BIN_WINDOW_HALF;
        let hi = active_id + BIN_WINDOW_HALF;
        let mut present = 0usize;
        let mut active = 0usize;
        for (_, slots) in arrays {
            for slot in slots {
                if slot.bin_id >= lo && slot.bin_id <= hi {
                    present += 1;
                    if slot_active(slot) {
                        active += 1;
                    }
                }
            }
        }
        if present == 0 {
            return Err(format!(
                "no BinArray bins in window [{lo}, {hi}] for the active bin {active_id}"
            ));
        }
        Ok(active as f64 / present as f64)
    }

    /// Live windowed utilization for a candidate pool: LbPair active id +
    /// the sliced ±20 window (same path as `getBinArray`). The twin of TS's
    /// `getBinArray(halfRange=20)` at the exact shape the screener needs.
    pub fn bin_window_utilization(
        url: &str,
        lb_pair: &str,
        timeout: Duration,
    ) -> Result<f64, String> {
        let (active_id, _bin_step) = get_lb_pair_state(url, lb_pair, timeout)?;
        let active_id = i64::from(active_id);
        let slots = fetch_bin_window_cached(
            url,
            lb_pair,
            active_id,
            timeout,
            DEFAULT_BIN_WINDOW_CACHE_TTL,
        )?;
        let arrays = vec![(bin_array_index_for(active_id), slots)];
        window_utilization(&arrays, active_id)
    }

    /// One mint → atomic amount entry. `decimals` is resolved from the mint
    /// account (byte 44) and cached — SPL token accounts themselves do not
    /// carry decimals. Zero-amount rent-only ATAs are skipped — the TS path
    /// skips them too (the `amount <= 0` guard in readWalletSnapshot).
    #[derive(Debug, Clone, PartialEq)]
    pub struct Holding {
        pub mint: String,
        pub amount_atomic: u128,
        pub decimals: u8,
    }

    /// BR26 wallet slice: SPL token account base layout prefix needed for
    /// holdings: mint 32 B @0, owner 32 B @32, amount u64 LE @64..72.
    pub const TOKEN_ACCOUNT_SLICE_OFFSET: usize = 0;
    pub const TOKEN_ACCOUNT_SLICE_LEN: usize = 72;
    /// SPL mint decimals u8 offset (TS `SPL_MINT_DECIMALS_OFFSET`).
    pub const SPL_MINT_DECIMALS_OFFSET: usize = 44;
    const MINT_DECIMALS_CACHE_MAX_ENTRIES: usize = 5000;

    #[derive(Debug, Clone, PartialEq, Eq)]
    pub struct DecodedTokenAccount {
        pub mint: String,
        pub owner: String,
        pub amount_atomic: u64,
    }

    /// Decode the 72-byte base64 token-account slice locally instead of
    /// asking the RPC to return the full ~500 B `jsonParsed` account JSON
    /// per holding. Rejects short slices; a provider returning the full
    /// 165 B+ account is accepted because the layout prefix is identical.
    pub fn decode_token_account_slice(data: &[u8]) -> Result<DecodedTokenAccount, String> {
        if data.len() < TOKEN_ACCOUNT_SLICE_LEN {
            return Err(format!(
                "token account slice too short: {} bytes (need {TOKEN_ACCOUNT_SLICE_LEN})",
                data.len()
            ));
        }
        Ok(DecodedTokenAccount {
            mint: crate::base58_encode(&data[0..32]),
            owner: crate::base58_encode(&data[32..64]),
            amount_atomic: read_u64_le(data, 64)?,
        })
    }

    static MINT_DECIMALS_CACHE: LazyLock<Mutex<HashMap<String, u8>>> =
        LazyLock::new(|| Mutex::new(HashMap::new()));

    fn cached_mint_decimals(mint: &str) -> Option<u8> {
        MINT_DECIMALS_CACHE
            .lock()
            .ok()
            .and_then(|cache| cache.get(mint).copied())
    }

    fn store_mint_decimals(mint: &str, decimals: u8) {
        if let Ok(mut cache) = MINT_DECIMALS_CACHE.lock() {
            while cache.len() >= MINT_DECIMALS_CACHE_MAX_ENTRIES {
                let Some(oldest) = cache.keys().next().cloned() else {
                    break;
                };
                cache.remove(&oldest);
            }
            cache.insert(mint.to_string(), decimals);
        }
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub(crate) fn mint_decimals_cache_clear_for_test() {
        if let Ok(mut cache) = MINT_DECIMALS_CACHE.lock() {
            cache.clear();
        }
    }

    /// Resolve missing mint decimals in one batched `getMultipleAccounts`
    /// dataSlice read (1 byte at offset 44) — immutable facts, cached forever
    /// (bounded map). Mirrors TS `resolveMissingMintDecimals` (BR17).
    fn fetch_mint_decimals(url: &str, mints: &[String], timeout: Duration) -> Result<(), String> {
        if mints.is_empty() {
            return Ok(());
        }
        let safe_url = crate::redact_url(url);
        let values =
            get_multiple_accounts_slices(url, mints, SPL_MINT_DECIMALS_OFFSET, 1, timeout)?;
        for (mint, value) in mints.iter().zip(values) {
            let Some(bytes) = value else {
                return Err(format!("{safe_url}: mint decimals unavailable for {mint}"));
            };
            let decimals = match bytes.len() {
                1 => bytes[0],
                len if len > SPL_MINT_DECIMALS_OFFSET => bytes[SPL_MINT_DECIMALS_OFFSET],
                _ => {
                    return Err(format!(
                        "{safe_url}: mint decimals slice malformed for {mint}"
                    ))
                }
            };
            store_mint_decimals(mint, decimals);
        }
        Ok(())
    }

    /// SPL holdings for `pubkey` under one token program. Mirrors
    /// `readWalletHoldingsUnparsed` (BR17) + `readWalletHoldingsRaw`
    /// (adapter-service.ts:2857-2882): unfiltered `getTokenAccountsByOwner`
    /// base64 with a 72-byte `dataSlice` (mint + owner + amount), decoded
    /// locally, accumulate per mint; missing mint decimals resolve in one
    /// batched `getMultipleAccounts` 1-byte slice. A malformed account is
    /// skipped (never fails the whole read); missing decimals for a held mint
    /// fails closed (caller degrades to native-only).
    pub fn get_spl_holdings(
        url: &str,
        pubkey: &str,
        program_id: &str,
        timeout: Duration,
    ) -> Result<Vec<Holding>, String> {
        use base64::Engine as _;
        let body = json!({
            "jsonrpc": "2.0",
            "id": next_id(),
            "method": "getTokenAccountsByOwner",
            "params": [
                pubkey,
                { "programId": program_id },
                {
                    "encoding": "base64",
                    "commitment": "confirmed",
                    "dataSlice": {
                        "offset": TOKEN_ACCOUNT_SLICE_OFFSET,
                        "length": TOKEN_ACCOUNT_SLICE_LEN,
                    },
                },
            ],
        });
        let res = post(url, body, timeout)?;
        let safe_url = crate::redact_url(url);
        let accounts = res
            .get("result")
            .and_then(|r| r.get("value"))
            .and_then(Value::as_array)
            .ok_or_else(|| format!("{safe_url}: getTokenAccountsByOwner: missing result.value"))?;
        let mut raw: Vec<(String, u64)> = Vec::new();
        for account in accounts {
            let Some(acct) = account.get("account") else {
                continue;
            };
            if let Some(owner) = acct.get("owner").and_then(Value::as_str) {
                if owner != program_id {
                    continue;
                }
            }
            let Some(b64) = acct
                .get("data")
                .and_then(|d| d.get(0))
                .and_then(Value::as_str)
            else {
                continue;
            };
            let Ok(bytes) = base64::engine::general_purpose::STANDARD.decode(b64) else {
                continue;
            };
            let Ok(decoded) = decode_token_account_slice(&bytes) else {
                continue;
            };
            if decoded.amount_atomic == 0 {
                continue;
            }
            raw.push((decoded.mint, decoded.amount_atomic));
        }
        if raw.is_empty() {
            return Ok(Vec::new());
        }
        let mut missing_seen: HashSet<String> = HashSet::new();
        let mut missing: Vec<String> = Vec::new();
        for (mint, _) in &raw {
            if cached_mint_decimals(mint).is_none() && missing_seen.insert(mint.clone()) {
                missing.push(mint.clone());
            }
        }
        fetch_mint_decimals(url, &missing, timeout)?;
        let mut out: Vec<Holding> = Vec::new();
        let mut out_index: HashMap<String, usize> = HashMap::new();
        for (mint, amount_atomic) in raw {
            let Some(decimals) = cached_mint_decimals(&mint) else {
                return Err(format!("{safe_url}: mint decimals unavailable for {mint}"));
            };
            if let Some(&idx) = out_index.get(&mint) {
                out[idx].amount_atomic = out[idx]
                    .amount_atomic
                    .saturating_add(u128::from(amount_atomic));
            } else {
                out_index.insert(mint.clone(), out.len());
                out.push(Holding {
                    mint,
                    amount_atomic: u128::from(amount_atomic),
                    decimals,
                });
            }
        }
        Ok(out)
    }

    /// Jupiter price v3 row → USD map for exactly the requested mints. Mirrors
    /// `parseJupiterMintPrice` (adapter-service.ts:1409-1415): direct
    /// `usdPrice` first (live-verified numeric, 2026-09-22), else the
    /// v2-shaped nested `data[mint].price`; `isNumberValue` parity — a string,
    /// non-finite or non-positive row yields ABSENT, and the valuation skips
    /// absent mints fail-closed (never a fabricated price).
    pub fn parse_jupiter_prices(json: &Value, mints: &[String]) -> HashMap<String, f64> {
        let mut out = HashMap::new();
        for mint in mints {
            let price = json
                .get(mint.as_str())
                .and_then(|row| row.get("usdPrice"))
                .or_else(|| {
                    json.get("data")
                        .and_then(|d| d.get(mint.as_str()))
                        .and_then(|row| row.get("price"))
                })
                .and_then(Value::as_f64)
                .filter(|p| p.is_finite() && *p > 0.0);
            if let Some(p) = price {
                out.insert(mint.clone(), p);
            }
        }
        out
    }

    /// GET JSON without a JSON-RPC envelope. Same rustls-install boundary as
    /// `post`: unit tests reach a working Client without going through main().
    pub fn get_json(url: &str, timeout: Duration, api_key: Option<&str>) -> Result<Value, String> {
        let client = crate::shared_http_client()?;
        let safe_url = crate::redact_url(url);
        let mut req = client.get(url).timeout(timeout);
        if let Some(k) = api_key {
            req = req.header("x-api-key", k);
        }
        let mut res = req
            .send()
            .map_err(|e| format!("{safe_url}: {}", e.without_url()))?;
        if !res.status().is_success() {
            return Err(format!("{safe_url}: HTTP {}", res.status().as_u16()));
        }
        let text = crate::read_bounded_body(&mut res, crate::MAX_HTTP_BODY_BYTES)
            .map_err(|e| format!("{safe_url}: {e}"))?;
        serde_json::from_str(&text).map_err(|e| format!("{safe_url}: json: {e}"))
    }

    /// Mint → USD for the requested mints via Jupiter price v3. Mirrors
    /// `fetchJupiterPrices` (adapter-service.ts:2530-2549): primary
    /// `api.jup.ag` (optional `x-api-key`; live-verified keyless 200), then
    /// the keyless lite host when the primary is non-2xx/unparseable or
    /// priced nothing — same schema. NEVER fails: both hosts down or garbage
    /// returns an EMPTY map, which the TS-faithful valuation turns into
    /// skip-everything (wallet reads measured $0 → entries pause; EXITs stay
    /// free), exactly like TS's `Effect.catch(() => ({}))`.
    /// Jupiter Price v3 caps a single `ids` query at 50 mints; batch requests
    /// in chunks of ≤50 and merge the priced results.
    const JUPITER_PRICE_BATCH_MAX: usize = 50;

    pub(crate) fn get_jupiter_prices_from(
        primary_base: &str,
        lite_base: &str,
        api_key: &str,
        mints: &[String],
        timeout: Duration,
    ) -> HashMap<String, f64> {
        if mints.is_empty() {
            return HashMap::new();
        }
        let key = (!api_key.is_empty()).then_some(api_key);
        let mut out = HashMap::new();
        for batch in mints.chunks(JUPITER_PRICE_BATCH_MAX) {
            let ids = batch.join(",");
            let primary_url = format!("{primary_base}?ids={ids}");
            match get_json(&primary_url, timeout, key) {
                Ok(v) => {
                    let priced = parse_jupiter_prices(&v, batch);
                    if !priced.is_empty() {
                        out.extend(priced);
                        continue;
                    }
                }
                Err(e) => {
                    eprintln!("[prismd] jupiter primary price read failed: {e} (trying lite)")
                }
            }
            let lite_url = format!("{lite_base}?ids={ids}");
            match get_json(&lite_url, timeout, None) {
                Ok(v) => out.extend(parse_jupiter_prices(&v, batch)),
                Err(e) => {
                    eprintln!("[prismd] jupiter lite price read failed: {e} (unpriced mints skip)")
                }
            }
        }
        out
    }

    pub fn get_jupiter_prices(
        api_key: &str,
        mints: &[String],
        timeout: Duration,
    ) -> HashMap<String, f64> {
        get_jupiter_prices_from(
            "https://api.jup.ag/price/v3",
            "https://lite-api.jup.ag/price/v3",
            api_key,
            mints,
            timeout,
        )
    }
}

#[cfg(test)]
mod tests {
    use super::datapi::{parse_pool_stats, PoolStats};

    /// Real captured payload for ZEC-SOL (8eybKAvjKJryVweQLg8SRgwUfdP7wHYJ5yyqgfE82DQA),
    /// fetched 2026-09-21 from the live Data API. Numbers move, so the test
    /// pins the SHAPE and the exact keys the shadows consume, not the values.
    const DATAPI_ZEC_SOL: &str = include_str!("datapi_zec_sol.json");

    fn zec_sol() -> PoolStats {
        parse_pool_stats(
            DATAPI_ZEC_SOL,
            "8eybKAvjKJryVweQLg8SRgwUfdP7wHYJ5yyqgfE82DQA",
        )
        .expect("captured payload parses")
    }

    #[test]
    fn datapi_parses_measured_legs() {
        let s = zec_sol();
        assert_eq!(s.name, "ZEC-SOL");
        // The measured tier: tvl + volume + fees are all present and finite.
        assert!(s.tvl_usd > 0.0);
        assert!(s.volume_24h_usd > 0.0);
        assert!(s.fees_24h_usd > 0.0);
        // base_fee_pct lives under pool_config — the EP lane's fee leg.
        assert_eq!(s.base_fee_pct, Some(0.2));
        // pool_config.bin_step too (wave 97: feeds the shape/range legs).
        assert_eq!(s.bin_step, Some(20));
        assert_eq!(s.has_farm, Some(false));
        assert_eq!(s.farm_apr, Some(0.0));
        assert_eq!(s.is_blacklisted, Some(false));
        // Freeze flags come off token_x/token_y, not the pool root.
        assert_eq!(s.token_x_freeze_authority_disabled, Some(true));
        assert_eq!(s.token_y_freeze_authority_disabled, Some(true));
    }

    #[test]
    fn datapi_matches_ts_required_leg_set() {
        // TS requires only tvl/volume24h/fees24h/apr and defaults apy +
        // current_price to 0 (meteora-datapi-service.ts:103,154-155). A pool
        // with those four present and apy/price absent MUST still parse, or
        // the host drops pools TS would accept.
        let raw =
            r#"{"address":"a","name":"x","tvl":1,"volume":{"24h":1},"fees":{"24h":1},"apr":1}"#;
        let s = parse_pool_stats(raw, "a").expect("TS's four required legs suffice");
        assert_eq!(s.apy, 0.0);
        assert_eq!(s.current_price, 0.0);
        assert_eq!(
            s.bin_step, None,
            "no pool_config → bin_step absent, never guessed"
        );
    }

    #[test]
    fn datapi_rejects_address_mismatch() {
        // A different pool's payload must not be attributed to the caller.
        assert!(
            parse_pool_stats(DATAPI_ZEC_SOL, "SoMeOtHeRpOoLaddRess111111111111111111111").is_none()
        );
    }

    #[test]
    fn datapi_fails_closed_on_drift() {
        // Missing a required leg -> None (fall through to the next tier),
        // never a zero-filled struct.
        for broken in [
            r#"{"name":"x","tvl":1,"apr":1,"apy":1,"current_price":1}"#,
            r#"{"address":"a","name":"x","tvl":1,"volume":{},"fees":{"24h":1},"apr":1,"apy":1,"current_price":1}"#,
            "not json at all",
            "",
        ] {
            assert!(
                parse_pool_stats(broken, "a").is_none(),
                "payload must fail closed: {broken}"
            );
        }
    }

    #[test]
    fn datapi_cache_memo_avoids_second_fetch() {
        use super::datapi::{
            cache_clear_for_test, cache_insert_for_test, cache_len_for_test, get_pool_stats,
            parse_pool_stats,
        };
        // Positive memo proof without network: seed exactly what a successful
        // fetch would store, then assert `get_pool_stats` returns it WITHOUT
        // touching the (unreachable) host. The memo is the whole point of
        // this tier: at N tracked pools and a 10s scan interval, an uncached
        // tier would issue 6× TS's request volume for identical data.
        cache_clear_for_test();
        let seeded = parse_pool_stats(
            r#"{"address":"pool-A","name":"x","tvl":100,"volume":{"24h":10},"fees":{"24h":1},"apr":0.1}"#,
            "pool-A",
        )
        .expect("fixture parses");
        cache_insert_for_test("pool-A".to_string(), seeded.clone());
        assert_eq!(cache_len_for_test(), 1);
        let hit = get_pool_stats(
            "http://127.0.0.1:9",
            "pool-A",
            std::time::Duration::from_millis(50),
        );
        assert_eq!(hit, Some(seeded), "cache hit must return without fetching");
        // Negative leg: an unreachable host yields None and caches NOTHING —
        // failures are never memoized, so fail-open retries next read.
        let miss = get_pool_stats(
            "http://127.0.0.1:9",
            "pool-nonexistent",
            std::time::Duration::from_millis(50),
        );
        assert!(miss.is_none(), "unreachable host must miss");
        assert_eq!(cache_len_for_test(), 1, "failures are never cached");
        cache_clear_for_test();
    }

    #[test]
    fn datapi_is_retriable_matches_ts_arms() {
        use super::datapi::{CACHE_TTL, MAX_RETRIES};
        // 429/rate-limit/too-many-requests always retriable; timeouts too.
        for msg in [
            "https://x/pools/a: rate limit 429",
            "HTTP 429 Too Many Requests",
            "rate limit exceeded",
            "Too many requests",
            "operation timed out",
            "request timeout after 10s",
        ] {
            assert!(super::datapi::is_retriable_pub(msg), "retriable: {msg}");
        }
        // Parse drift, 404s, client-build failures fail immediately.
        for msg in [
            "https://x/pools/a: 404 Not Found",
            "client build: no TLS provider",
            "https://x/pools/a: body: invalid utf-8",
        ] {
            assert!(
                !super::datapi::is_retriable_pub(msg),
                "not retriable: {msg}"
            );
        }
        assert_eq!(MAX_RETRIES, 2);
        assert_eq!(CACHE_TTL, std::time::Duration::from_secs(30));
    }

    #[test]
    fn datapi_optional_legs_absent_not_zero() {
        // A payload with the required legs but no optional ones keeps the
        // optional legs None — an omitted window is unknown, never 0.
        let raw = r#"{"address":"a","name":"x","tvl":1,"volume":{"24h":1},"fees":{"24h":1},"apr":1,"apy":1,"current_price":1}"#;
        let s = parse_pool_stats(raw, "a").expect("required legs present");
        assert_eq!(s.base_fee_pct, None);
        assert_eq!(s.has_farm, None);
        assert_eq!(s.farm_apr, None);
        assert_eq!(s.is_blacklisted, None);
        assert_eq!(s.token_x_freeze_authority_disabled, None);
        assert_eq!(s.fee_tvl_ratio_24h, None);
    }

    use super::*;

    #[test]
    fn fee_il_clamp_mirrors_ts_bands() {
        assert_eq!(clamp_fee_il(0.0), 0.3);
        assert_eq!(clamp_fee_il(0.29), 0.3);
        assert_eq!(clamp_fee_il(0.3), 0.3);
        assert_eq!(clamp_fee_il(1.5), 1.5);
        assert_eq!(clamp_fee_il(3.0), 3.0);
        assert_eq!(clamp_fee_il(3.01), 3.0);
        assert_eq!(clamp_fee_il(13.92), 3.0); // evolution-runaway class
    }

    #[test]
    fn exit_always_approved_never_gated() {
        // Capital protection: no confidence threshold, no System One veto — always free.
        assert!(exit_approved());
        let systemone: Option<f64> = systemone_soft_gate(true, Ok(0.01));
        assert!(
            exit_approved(),
            "low systemone score {systemone:?} must not gate EXIT"
        );
        let systemone_none: Option<f64> = systemone_soft_gate(true, Err("down"));
        assert!(
            exit_approved(),
            "systemone outage {systemone_none:?} must not gate EXIT"
        );
    }

    #[test]
    fn systemone_fail_open() {
        assert_eq!(systemone_soft_gate(false, Ok(0.9)), None); // disabled → no opinion
        assert_eq!(systemone_soft_gate(true, Err("timeout")), None); // error → no opinion
        assert_eq!(systemone_soft_gate(true, Err("not wired")), None);
        assert_eq!(systemone_soft_gate(true, Ok(0.72)), Some(0.72)); // pass-through only
    }

    /// Mirrors `bench/lean-parity-harness.ts`'s `isLeanAvailable`: skip (do
    /// not fail) subprocess-dependent tests when `prism-kernels` is absent,
    /// e.g. on a dev machine or a CI job that does not build it.
    /// Resolved `prism-kernels` binary path, or None: `$LEAN_BIN`, then the
    /// Lake build output relative to this crate (`../lean/.lake/build/bin`),
    /// then PATH. The probe runs the `main` pin kernel (300) because the CLI
    /// exits 2 on bare invocation. Gated tests skip (never fail) when none
    /// resolve.
    fn lean_bin() -> Option<String> {
        let candidates = [
            std::env::var("LEAN_BIN").ok(),
            Some("../lean/.lake/build/bin/prism-kernels".to_string()),
            Some("prism-kernels".to_string()),
        ];
        candidates.into_iter().flatten().find(|c| {
            !c.is_empty()
                && std::process::Command::new(c)
                    .arg("main")
                    .output()
                    .is_ok_and(|o| o.status.success())
        })
    }

    #[test]
    fn lean_clamp_none_on_missing_binary() {
        // Fail-open regardless of prism-kernels availability: a nonexistent binary
        // path always collapses to None, never a panic or a hang.
        assert_eq!(
            lean::clamp_fee_il("definitely-not-a-real-binary", 13.92),
            None
        );
    }

    #[test]
    fn lean_clamp_none_on_nonfinite() {
        for enabled in ["prism-kernels", "definitely-not-a-real-binary"] {
            assert_eq!(lean::clamp_fee_il(enabled, f64::NAN), None);
            assert_eq!(lean::clamp_fee_il(enabled, f64::INFINITY), None);
        }
    }

    #[test]
    fn lean_clamp_matches_native_for_runaway_law() {
        let Some(lean_path) = lean_bin() else {
            eprintln!("skip: prism-kernels not on PATH");
            return;
        };
        // Golden vector shared with native/lean/PrismFormal/Laws.lean `band_runaway` and
        // bench/lean-parity.test.ts: the 2026-09 evolution runaway (1.2 lift
        // to 13.92) pins to the 3.0 ceiling in both the Lean kernel and the
        // host's own clamp.
        let native = clamp_fee_il(13.92);
        let lean_result = lean::clamp_fee_il(&lean_path, 13.92);
        assert_eq!(lean_result, Some(native));
        assert_eq!(lean_result, Some(FEE_IL_MAX));
    }

    #[test]
    fn lean_clamp_matches_native_for_floor_and_passthrough() {
        let Some(lean_path) = lean_bin() else {
            eprintln!("skip: prism-kernels not on PATH");
            return;
        };
        for v in [0.0, 0.01, 0.3, 1.5, 3.0, 3.01] {
            assert_eq!(
                lean::clamp_fee_il(&lean_path, v),
                Some(clamp_fee_il(v)),
                "v={v}"
            );
        }
    }
    #[test]
    fn config_defaults_mirror_ts() {
        use super::config::*;
        assert_eq!(parse_scan_interval_ms(None), Ok(600_000));
        assert_eq!(parse_paper_portfolio_usd(None), Ok(10_000.0));
        assert_eq!(resolve_sqlite_path(None, None), "prism.db");
        assert_eq!(resolve_sqlite_path(Some("a.db"), Some("b.db")), "a.db");
        assert_eq!(resolve_sqlite_path(None, Some("b.db")), "b.db");
        assert_eq!(resolve_sqlite_path(Some(""), Some("b.db")), "b.db");
        // Mirrors engine/config-service.ts validatedNumber("MIN_YIELD_EXIT_AGE_MS", 0, 43_200_000, 172_800_000).
        assert_eq!(parse_min_yield_exit_age_ms(None), Ok(43_200_000));
        // Mirrors validatedNumber("MIN_FEE_IL_RATIO", 0, 1.2, 10): absent -> 1.2.
        assert_eq!(parse_min_fee_il_ratio(None), Ok(1.2));
        // Mirrors Config.boolean("IL_PROTECTION_ENABLED").orElseSucceed(true):
        // absent or garbage -> true (fail-safe default).
        assert!(parse_il_protection_enabled(None));
        assert!(parse_il_protection_enabled(Some("garbage")));
        assert!(parse_il_protection_enabled(Some("true")));
        assert!(!parse_il_protection_enabled(Some("false")));
        assert!(!parse_il_protection_enabled(Some("0")));
        // Mirrors validatedNumber("MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS", -100, -8, 0).
        assert_eq!(parse_max_negative_drift_bins(None), Ok(-8.0));
        // Mirrors validatedNumber("MAX_OPEN_POSITIONS", 1, 3): absent -> 3.
        assert_eq!(parse_max_open_positions(None), Ok(3));
        // Mirrors validatedNumber("MAX_POSITIONS_PER_POOL", 1, 2): absent -> 2.
        assert_eq!(parse_max_positions_per_pool(None), Ok(2));
        // Mirrors validatedNumber("STOP_LOSS_PCT", 0, 0.15): absent -> 0.15.
        assert_eq!(parse_stop_loss_pct(None), Ok(0.15));
        // Mirrors validatedNumber("MAX_PER_POOL_ALLOCATION_PCT", 0, 0.4, 1.0): absent -> 0.4.
        assert_eq!(parse_max_per_pool_allocation_pct(None), Ok(0.4));
        // Mirrors validatedNumber("MAX_ENTRY_SIZE_USD", 10, 500): absent -> 500.
        assert_eq!(parse_max_entry_size_usd(None), Ok(500.0));
        // REALIZED_PNL_HALT_*: boolean defaults false; window 100, threshold -20.
        assert_eq!(parse_realized_pnl_halt_window(None), Ok(100));
        assert_eq!(parse_realized_pnl_halt_threshold_usd(None), Ok(-20.0));
        // POOL_PNL_KILL_SWITCH_*: mirrors bench/config-service.test.ts
        // defaults (false / 10 / -15 / 48h).
        assert_eq!(
            parse_pool_pnl_kill_switch_min_closed_positions(None),
            Ok(10)
        );
        assert_eq!(parse_pool_pnl_kill_switch_threshold_usd(None), Ok(-15.0));
        assert_eq!(
            parse_pool_pnl_kill_switch_cooldown_ms(None),
            Ok(172_800_000)
        );
        // Mirrors validatedNumber("IL_DOMINANCE_EXIT_FACTOR", 1, 2) + ("IL_DOMINANCE_MIN_USD", 0, 5).
        assert_eq!(parse_il_dominance_factor(None), Ok(2.0));
        assert_eq!(parse_il_dominance_min(None), Ok(5.0));
    }

    #[test]
    fn cloudflare_credential_trims_and_defaults_empty() {
        use super::config::parse_cloudflare_credential;
        assert_eq!(parse_cloudflare_credential(Some(" acct ")), "acct");
        assert_eq!(parse_cloudflare_credential(Some("  ")), "");
        assert_eq!(parse_cloudflare_credential(Some("")), "");
        assert_eq!(parse_cloudflare_credential(None), "");
    }

    #[test]
    fn systemone_timeout_defaults_and_fails_closed() {
        use super::config::parse_systemone_timeout_ms;
        // Mirrors validatedNumber("SYSTEMONE_TIMEOUT_MS", 1_000, 10_000, 60_000).
        assert_eq!(parse_systemone_timeout_ms(None), Ok(10_000));
        assert_eq!(parse_systemone_timeout_ms(Some("1000")), Ok(1_000)); // min edge
        assert_eq!(parse_systemone_timeout_ms(Some("60000")), Ok(60_000)); // max edge
        for bad in ["", "abc", "0", "999", "60001", "-1"] {
            assert!(
                parse_systemone_timeout_ms(Some(bad)).is_err(),
                "systemone timeout {bad:?} must fail closed"
            );
        }
    }

    #[test]
    fn config_garbage_fails_closed() {
        use super::config::*;
        for bad in ["", "abc", "30s", "-1", "0", "9999", "9_999_999"] {
            assert!(
                parse_scan_interval_ms(Some(bad)).is_err(),
                "interval {bad:?} must fail closed"
            );
        }
        assert_eq!(parse_scan_interval_ms(Some("10000")), Ok(10_000)); // min edge
        assert_eq!(parse_scan_interval_ms(Some("3600000")), Ok(3_600_000)); // max edge
        for bad in ["", "abc", "0", "-5", "NaN", "inf", "-inf"] {
            assert!(
                parse_paper_portfolio_usd(Some(bad)).is_err(),
                "portfolio {bad:?} must fail closed"
            );
        }
        assert_eq!(parse_paper_portfolio_usd(Some("1")), Ok(1.0)); // min edge
        for bad in ["", "abc", "-1", "172800001"] {
            assert!(
                parse_min_yield_exit_age_ms(Some(bad)).is_err(),
                "min-yield-exit-age {bad:?} must fail closed"
            );
        }
        assert_eq!(parse_min_yield_exit_age_ms(Some("0")), Ok(0)); // min edge
        assert_eq!(
            parse_min_yield_exit_age_ms(Some("172800000")),
            Ok(172_800_000)
        ); // max edge
           // Host fails closed where TS clamps: out-of-band/garbage floor exits 2.
        for bad in ["", "abc", "-0.1", "10.1", "NaN", "inf"] {
            assert!(
                parse_min_fee_il_ratio(Some(bad)).is_err(),
                "min-fee-il-ratio {bad:?} must fail closed"
            );
        }
        assert_eq!(parse_min_fee_il_ratio(Some("0")), Ok(0.0)); // min edge
        assert_eq!(parse_min_fee_il_ratio(Some("10")), Ok(10.0)); // max edge
                                                                  // Mirrors validatedNumber("MARKET_SCAN_MAX_NEGATIVE_DRIFT_BINS", -100, -8, 0).
        assert_eq!(parse_max_negative_drift_bins(None), Ok(-8.0));
        for bad in ["", "abc", "0.1", "-100.1", "NaN", "inf"] {
            assert!(
                parse_max_negative_drift_bins(Some(bad)).is_err(),
                "max-negative-drift {bad:?} must fail closed"
            );
        }
        assert_eq!(parse_max_negative_drift_bins(Some("-100")), Ok(-100.0)); // min edge
        assert_eq!(parse_max_negative_drift_bins(Some("0")), Ok(0.0)); // max edge
                                                                       // VOLATILITY_LOOKBACK_SNAPSHOTS (3, 12) / OOR_RECOVERY (3, 10).
        assert_eq!(parse_volatility_lookback(None), Ok(12));
        assert_eq!(parse_oor_recovery_lookback(None), Ok(10));
        // Evolution/threshold parsers added after the original garbage test:
        // same fail-closed shape (garbage/out-of-band -> Err, edges Ok).
        assert_eq!(parse_evolution_interval(None), Ok(5));
        for bad in ["", "abc", "0", "-1"] {
            assert!(
                parse_evolution_interval(Some(bad)).is_err(),
                "evolution-interval {bad:?} fails closed"
            );
        }
        assert_eq!(parse_evolution_interval(Some("1")), Ok(1)); // min edge
        assert_eq!(parse_evolution_max_change_pct(None), Ok(0.2));
        for bad in ["", "abc", "0", "0.009", "1.1", "NaN", "inf"] {
            assert!(
                parse_evolution_max_change_pct(Some(bad)).is_err(),
                "evolution-max-change {bad:?} fails closed"
            );
        }
        assert_eq!(parse_evolution_max_change_pct(Some("0.01")), Ok(0.01)); // min edge
        assert_eq!(parse_evolution_max_change_pct(Some("1")), Ok(1.0)); // max edge
        assert_eq!(parse_volume_auth_threshold(None), Ok(0.7));
        assert_eq!(parse_min_bin_utilization(None), Ok(0.3));
        for bad in ["", "abc", "-0.1", "1.1", "NaN", "inf"] {
            assert!(
                parse_volume_auth_threshold(Some(bad)).is_err(),
                "volume-auth {bad:?} fails closed"
            );
            assert!(
                parse_min_bin_utilization(Some(bad)).is_err(),
                "min-bin-util {bad:?} fails closed"
            );
        }
        // IL-dominance: min-only (no max arm, matching TS open range).
        for bad in ["", "abc", "0.9", "NaN", "inf"] {
            assert!(
                parse_il_dominance_factor(Some(bad)).is_err(),
                "il-dominance-factor {bad:?} fails closed"
            );
        }
        assert_eq!(parse_il_dominance_factor(Some("1")), Ok(1.0)); // min edge
        for bad in ["", "abc", "-0.1", "NaN", "inf"] {
            assert!(
                parse_il_dominance_min(Some(bad)).is_err(),
                "il-dominance-min {bad:?} fails closed"
            );
        }
        assert_eq!(parse_il_dominance_min(Some("0")), Ok(0.0)); // min edge
        assert_eq!(parse_volume_auth_threshold(Some("0")), Ok(0.0)); // min edge
        assert_eq!(parse_min_bin_utilization(Some("1")), Ok(1.0)); // max edge
        assert_eq!(parse_max_position_loss_pct(None), Ok(0.35));
        for bad in ["", "abc", "1.1", "NaN", "inf"] {
            assert!(
                parse_max_position_loss_pct(Some(bad)).is_err(),
                "max-position-loss {bad:?} fails closed"
            );
        }
        assert_eq!(parse_max_position_loss_pct(Some("1")), Ok(1.0)); // max edge
        assert_eq!(parse_max_position_loss_pct(Some("0")), Ok(0.0)); // disabled edge
        assert_eq!(parse_max_position_loss_pct(Some("-0.5")), Ok(-0.5)); // negative passthrough (caller disables at <=0)
        for bad in ["", "abc", "2", "-1"] {
            assert!(
                parse_volatility_lookback(Some(bad)).is_err(),
                "lookback {bad:?} fails closed"
            );
            assert!(
                parse_oor_recovery_lookback(Some(bad)).is_err(),
                "oor {bad:?} fails closed"
            );
        }
        assert_eq!(parse_max_open_positions(None), Ok(3));
        for bad in ["", "abc", "0", "-1"] {
            assert!(
                parse_max_open_positions(Some(bad)).is_err(),
                "max-open {bad:?} fails closed"
            );
        }
        assert_eq!(parse_max_open_positions(Some("1")), Ok(1)); // min edge
        assert_eq!(parse_max_open_positions(Some("8")), Ok(8)); // soak-unit shape
        assert_eq!(parse_max_positions_per_pool(None), Ok(2));
        for bad in ["", "abc", "0", "-1"] {
            assert!(
                parse_max_positions_per_pool(Some(bad)).is_err(),
                "max-per-pool {bad:?} fails closed"
            );
        }
        assert_eq!(parse_max_positions_per_pool(Some("1")), Ok(1)); // legacy single-position edge
        assert_eq!(parse_max_positions_per_pool(Some("2")), Ok(2)); // default edge
        assert_eq!(parse_stop_loss_pct(None), Ok(0.15));
        for bad in ["", "abc", "-0.1", "NaN", "inf"] {
            assert!(
                parse_stop_loss_pct(Some(bad)).is_err(),
                "stop-loss {bad:?} fails closed"
            );
        }
        assert_eq!(parse_stop_loss_pct(Some("0")), Ok(0.0)); // explicit-zero edge (vetoes any loss)
        assert_eq!(parse_stop_loss_pct(Some("0.15")), Ok(0.15)); // default edge
        assert_eq!(parse_max_per_pool_allocation_pct(None), Ok(0.4));
        for bad in ["", "abc", "-0.1", "1.1", "NaN", "inf"] {
            assert!(
                parse_max_per_pool_allocation_pct(Some(bad)).is_err(),
                "max-alloc {bad:?} fails closed"
            );
        }
        assert_eq!(parse_max_per_pool_allocation_pct(Some("0")), Ok(0.0)); // min edge
        assert_eq!(parse_max_per_pool_allocation_pct(Some("1")), Ok(1.0)); // max edge
        assert_eq!(parse_max_entry_size_usd(None), Ok(500.0));
        for bad in ["", "abc", "9.9", "-5", "NaN", "inf"] {
            assert!(
                parse_max_entry_size_usd(Some(bad)).is_err(),
                "max-entry {bad:?} fails closed"
            );
        }
        assert_eq!(parse_max_entry_size_usd(Some("10")), Ok(10.0)); // floor edge
        assert_eq!(parse_max_entry_size_usd(Some("500")), Ok(500.0)); // default edge
        assert_eq!(parse_realized_pnl_halt_window(None), Ok(100));
        for bad in ["", "abc", "0", "-1"] {
            assert!(
                parse_realized_pnl_halt_window(Some(bad)).is_err(),
                "halt-window {bad:?} fails closed"
            );
        }
        assert_eq!(parse_realized_pnl_halt_window(Some("1")), Ok(1)); // min edge
        assert_eq!(parse_realized_pnl_halt_threshold_usd(None), Ok(-20.0));
        for bad in ["", "abc", "NaN", "inf", "-inf"] {
            assert!(
                parse_realized_pnl_halt_threshold_usd(Some(bad)).is_err(),
                "halt-threshold {bad:?} fails closed"
            );
        }
        assert_eq!(
            parse_realized_pnl_halt_threshold_usd(Some("-20")),
            Ok(-20.0)
        ); // default edge
           // POOL_PNL_KILL_SWITCH_* fail-closed parses + TS clamp pins
           // (bench/config-service.test.ts: "12" -> 12, "5" -> 0 max clamp,
           // 999999999999 -> 2592000000 max clamp).
        for bad in ["", "abc", "0", "-1"] {
            assert!(
                parse_pool_pnl_kill_switch_min_closed_positions(Some(bad)).is_err(),
                "kill-switch min-closed {bad:?} fails closed"
            );
        }
        assert_eq!(
            parse_pool_pnl_kill_switch_min_closed_positions(Some("12")),
            Ok(12)
        );
        for bad in ["", "abc", "NaN", "inf", "-inf"] {
            assert!(
                parse_pool_pnl_kill_switch_threshold_usd(Some(bad)).is_err(),
                "kill-switch threshold {bad:?} fails closed"
            );
        }
        assert_eq!(parse_pool_pnl_kill_switch_threshold_usd(Some("5")), Ok(0.0)); // max clamp
        assert_eq!(
            parse_pool_pnl_kill_switch_threshold_usd(Some("-15")),
            Ok(-15.0)
        );
        for bad in ["", "abc", "0", "-1"] {
            assert!(
                parse_pool_pnl_kill_switch_cooldown_ms(Some(bad)).is_err(),
                "kill-switch cooldown {bad:?} fails closed"
            );
        }
        assert_eq!(
            parse_pool_pnl_kill_switch_cooldown_ms(Some("999999999999")),
            Ok(2_592_000_000)
        ); // max clamp
        assert_eq!(parse_pool_pnl_kill_switch_cooldown_ms(Some("1")), Ok(1)); // min edge
    }

    /// Minimal schema of `positions`/`pool_snapshots`/`signal_snapshots`
    /// (only the tables `fee_il_shadows` touches) in a real temp file — a
    /// `:memory:` DB would not work here, since `fee_il_shadows` opens its
    /// own read-only connection and each `:memory:` connection is isolated.
    /// `pool_snapshots` carries ONLY the wave-94 precedence pin (a seeded
    /// `'datapi'` `stats_source` row that must never drive `known` again);
    /// its bin history is ring-fed since wave 95 and its other columns are
    /// absent on purpose (tolerant reads fall to None).
    fn make_shadow_test_db(path: &Path) {
        let conn = rusqlite::Connection::open(path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE positions (position_id TEXT, pool_address TEXT, timestamp INTEGER, closed_at INTEGER, position_pubkey TEXT, deposited_usd REAL, current_value_usd REAL, cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL, active_bin_id INTEGER, lower_bin_id INTEGER, upper_bin_id INTEGER, last_rebalance_at INTEGER, oor_cycle_count INTEGER, paper_exited_at INTEGER, close_pending_verification_at INTEGER);
             CREATE TABLE pool_snapshots (pool_address TEXT, timestamp INTEGER, stats_source TEXT, active_bin_id INTEGER);
             CREATE TABLE signal_snapshots (pool_address TEXT, timestamp INTEGER, fee_il_ratio REAL);",
        )
        .expect("create scratch schema");
    }

    /// Minimal `PoolStats` for builder tests: the four stat legs the tick
    /// now consumes (wave 97), everything else unknown/None.
    fn stats_fixture(tvl: f64, fees_24h: f64, bin_step: i64, price: f64) -> datapi::PoolStats {
        datapi::PoolStats {
            address: "poolB".to_string(),
            name: "FIXTURE".to_string(),
            tvl_usd: tvl,
            volume_24h_usd: 1.0,
            fees_24h_usd: fees_24h,
            apr: 0.0,
            apy: 0.0,
            current_price: price,
            fee_tvl_ratio_24h: None,
            dynamic_fee_pct: None,
            base_fee_pct: None,
            bin_step: Some(bin_step),
            has_farm: None,
            farm_apr: None,
            farm_apy: None,
            is_blacklisted: None,
            token_x_freeze_authority_disabled: None,
            token_y_freeze_authority_disabled: None,
        }
    }

    #[test]
    fn fee_il_shadows_reads_real_positions_and_latest_snapshots() {
        let path =
            std::env::temp_dir().join(format!("prismd-shadow-test-{}.db", std::process::id()));
        make_shadow_test_db(&path);
        let path_str = path.to_str().unwrap().to_string();
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64;
            // Open, mature (14h old), known+low-ratio, paper (no pubkey)
            // pool: two snapshots so "latest" (ORDER BY timestamp DESC) is
            // exercised, not just any row.
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, position_pubkey, deposited_usd, current_value_usd, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd) VALUES ('pos-mature', 'poolA', ?1, NULL, NULL, 1000, 650, 0, 0)",
                [now - 14 * 3_600_000],
            )
            .unwrap();
            // Two ratio snapshots so "latest" (ORDER BY timestamp DESC) is
            // exercised, not just any row.
            //
            // The two `pool_snapshots` rows are the WAVE-94 PRECEDENCE PIN:
            // the latest one says `'datapi'`, so any regression that
            // re-introduces the old `stats_source` SQL flips
            // `mature.known` to true and fails this test. Bin history is
            // NOT read from here (wave 95: chain-fed ring parameter).
            conn.execute(
                "INSERT INTO pool_snapshots (pool_address, timestamp, stats_source, active_bin_id) VALUES ('poolA', ?1, 'heuristic', 100)",
                [now - 3_600_000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO pool_snapshots (pool_address, timestamp, stats_source, active_bin_id) VALUES ('poolA', ?1, 'datapi', 90)",
                [now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO signal_snapshots VALUES ('poolA', ?1, 5.0)",
                [now - 3_600_000],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO signal_snapshots VALUES ('poolA', ?1, 0.2)",
                [now],
            )
            .unwrap();
            // Open, immature (1h old), onchain (has a pubkey) position on a
            // pool with no snapshots yet.
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, position_pubkey, deposited_usd, current_value_usd, cumulative_fees_claimed_usd, cumulative_rewards_claimed_usd) VALUES ('pos-fresh', 'poolB', ?1, NULL, 'SomePubkey111', 500, 520, 10, 0)",
                [now - 3_600_000],
            )
            .unwrap();
            // Closed position must never appear.
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, position_pubkey) VALUES ('pos-closed', 'poolC', ?1, ?2, NULL)",
                [now - 100_000_000, now],
            )
            .unwrap();
        }
        // Wave 94/97: `known` is stats-map PRESENCE — poolA deliberately has
        // NO entry while its LATEST `pool_snapshots` row says `'datapi'` (the
        // seeded precedence pin: presence wins over TS-persisted state), and
        // poolB carries full stats with no row. The stat legs read from the
        // same map (wave 97). Bin history is the chain-fed RING: poolA gets
        // [100, 90] (drift −10), poolB is absent → cold None.
        let stats_by_pool: std::collections::HashMap<String, PoolStatEntry> = [(
            "poolB".to_string(),
            PoolStatEntry::from_datapi(stats_fixture(50_000.0, 250.0, 20, 1.23), None),
        )]
        .into_iter()
        .collect();
        let rings: std::collections::HashMap<String, Vec<i64>> =
            [("poolA".to_string(), vec![100, 90])].into_iter().collect();
        // Wave 100: ratio is HOST-COMPUTED and map-driven — poolA maps 1.7
        // while its seeded signal rows say 0.2/5.0 (any regression back to
        // the signal_snapshots SQL yields Some(0.2) and FAILS below); poolB
        // has no ratio (cold → None).
        let ratios: std::collections::HashMap<String, f64> =
            [("poolA".to_string(), 1.7)].into_iter().collect();
        let mut shadows = fee_il_shadows_capped(
            &path_str,
            config::MIN_YIELD_EXIT_AGE_DEFAULT_MS,
            &rings,
            10,
            12,
            &stats_by_pool,
            &ratios,
            600_000,
        );
        shadows.sort_by(|a, b| a.position_id.cmp(&b.position_id));
        let _ = std::fs::remove_file(&path);

        assert_eq!(shadows.len(), 2, "closed position must be excluded");

        let mature = &shadows[1]; // "pos-mature"
        assert_eq!(mature.position_id, "pos-mature");
        assert_eq!(mature.pool_address, "poolA");
        assert!(mature.mature, "14h old >= 12h default must be mature");
        assert!(
            !mature.known,
            "stats-map absence wins over the seeded stats_source row"
        );
        assert_eq!(
            mature.ratio,
            Some(1.7),
            "ratio from the host-computed map (1.7), not the seeded 0.2 row"
        );
        assert!(
            !mature.onchain,
            "NULL position_pubkey -> paper, not onchain"
        );

        let fresh = &shadows[0]; // "pos-fresh"
        assert_eq!(fresh.position_id, "pos-fresh");
        assert!(!fresh.mature, "1h old < 12h default must not be mature");
        assert!(
            fresh.known,
            "stats presence drives known without any DB row"
        );
        // Wave 97: the stat legs read from the SAME map as `known`.
        assert_eq!(fresh.pool_tvl_usd, Some(50_000.0), "tvl from the stats map");
        assert_eq!(
            fresh.pool_fees_24h_usd,
            Some(250.0),
            "fees from the stats map"
        );
        assert_eq!(fresh.pool_bin_step, Some(20), "bin_step from pool_config");
        assert_eq!(
            fresh.pool_current_price,
            Some(1.23),
            "price from the stats map"
        );
        assert_eq!(
            mature.pool_tvl_usd, None,
            "absent pool → stat legs fail open (None)"
        );
        assert_eq!(mature.pool_bin_step, None, "absent pool → bin_step None");
        assert_eq!(fresh.ratio, None, "no map entry → cold ratio None");
        assert!(fresh.onchain, "non-NULL position_pubkey -> onchain");
        // No price history in this fixture → TA no-vote, fail-open
        // (the builder reads TS `pool_snapshots`, absent here).
        assert_eq!(
            fresh.ta_closes_newest_first, None,
            "no price history → TA window None"
        );
        assert_eq!(
            mature.net_drift_bins,
            Some(-10.0),
            "drift = ring last(90) - first(100)"
        );
        assert_eq!(
            fresh.net_drift_bins, None,
            "no ring -> cold start, TS netDriftBins = 0"
        );
    }

    #[test]
    fn open_positions_count_excludes_closed_and_paper_exited() {
        // Same scratch schema as the shadow test: 2 active + closed and
        // paper-exited rows. Pending-close exposure still consumes capacity.
        // The capacity shadow must count only active rows (the rows
        // TS enforces MAX_OPEN_POSITIONS against).
        let path = std::env::temp_dir().join(format!("prismd-open-test-{}.db", std::process::id()));
        make_shadow_test_db(&path);
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        let now = 1_700_000_000_000i64;
        for (id, closed) in [("a", None), ("b", None), ("c", Some(now))] {
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at) VALUES (?1, 'poolX', ?2, ?3)",
                rusqlite::params![id, now, closed],
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO positions (position_id, pool_address, timestamp, close_pending_verification_at) VALUES ('pending', 'poolX', ?1, ?1)",
            rusqlite::params![now],
        )
        .unwrap();
        conn.execute(
            "INSERT INTO positions (position_id, pool_address, timestamp, paper_exited_at) VALUES ('paper', 'poolX', ?1, ?1)",
            rusqlite::params![now],
        )
        .unwrap();
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        assert_eq!(open_positions_count(&path_str), 3);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn open_positions_per_pool_groups_open_only() {
        // poolA: 2 open + 1 closed; poolB: 1 open. Closed rows must not
        // count; the pool-capacity shadow enforces MAX_POSITIONS_PER_POOL
        // against open rows per pool like TS.
        let path =
            std::env::temp_dir().join(format!("prismd-perpool-test-{}.db", std::process::id()));
        make_shadow_test_db(&path);
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        let now = 1_700_000_000_000i64;
        for (id, pool, closed) in [
            ("a1", "poolA", None),
            ("a2", "poolA", None),
            ("a3", "poolA", Some(now)),
            ("b1", "poolB", None),
        ] {
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at) VALUES (?1, ?2, ?3, ?4)",
                rusqlite::params![id, pool, now, closed],
            )
            .unwrap();
        }
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let mut got = open_positions_per_pool(&path_str);
        got.sort();
        assert_eq!(
            got,
            vec![("poolA".to_string(), 2), ("poolB".to_string(), 1)]
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn open_exposure_per_pool_sums_open_only() {
        // poolA: opens 600 + 400, plus a closed 9999 (must not count);
        // poolB: one open 250 with NULL current (coerced via COALESCE).
        // NULL current_value_usd would NULL the SUM without COALESCE.
        let path =
            std::env::temp_dir().join(format!("prismd-exposure-test-{}.db", std::process::id()));
        make_shadow_test_db(&path);
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        let now = 1_700_000_000_000i64;
        for (id, pool, current, closed) in [
            ("a1", "poolA", Some(600.0), None),
            ("a2", "poolA", Some(400.0), None),
            ("a3", "poolA", Some(9999.0), Some(now)),
            ("b1", "poolB", None, None),
        ] {
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, current_value_usd) VALUES (?1, ?2, ?3, ?4, ?5)",
                rusqlite::params![id, pool, now, closed, current],
            )
            .unwrap();
        }
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let mut got = open_exposure_per_pool(&path_str);
        got.sort_by(|a, b| a.0.cmp(&b.0));
        assert_eq!(got.len(), 2);
        assert_eq!(got[0].0, "poolA");
        assert!(
            (got[0].1 - 1000.0).abs() < 1e-9,
            "poolA must sum opens only, got {}",
            got[0].1
        );
        assert_eq!(got[1].0, "poolB");
        assert!(
            (got[1].1 - 0.0).abs() < 1e-9,
            "NULL current must coerce to 0, got {}",
            got[1].1
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn rolling_realized_pnl_halted_edges() {
        // Mirrors engine/pnl-halt.ts: window = max(1, floor); empty → false
        // (cold start never freezes); non-finite/None filtered; sum <
        // threshold halts (strict <, exact -20 holds). No baseline here:
        // unknown timestamps stay eligible (legacy whole-ledger window).
        let v = |realized_pnl_usd: Option<f64>| ClosedRealizedPnlEntry {
            realized_pnl_usd,
            closed_at: None,
        };
        assert!(!rolling_realized_pnl_halted(&[], 100, -20.0, None)); // empty
        assert!(!rolling_realized_pnl_halted(
            &[v(None), v(None)],
            100,
            -20.0,
            None
        )); // all-null
        assert!(rolling_realized_pnl_halted(
            &[v(Some(-15.0)), v(Some(-10.0))],
            100,
            -20.0,
            None
        )); // -25 halts
        assert!(!rolling_realized_pnl_halted(
            &[v(Some(-15.0)), v(Some(-5.0))],
            100,
            -20.0,
            None
        )); // exact -20 holds
        assert!(rolling_realized_pnl_halted(
            &[v(Some(-100.0)), v(Some(90.0))],
            1,
            -20.0,
            None
        )); // window 1 takes newest (-100) only → halts
        assert!(!rolling_realized_pnl_halted(
            &[v(Some(f64::NAN)), v(Some(-5.0))],
            100,
            -20.0,
            None
        )); // NaN filtered
        assert!(rolling_realized_pnl_halted(
            &[v(Some(-30.0))],
            0,
            -20.0,
            None
        )); // window 0 → max(1,·), -30 halts
    }

    #[test]
    fn rolling_realized_pnl_halted_filters_before_slice() {
        // Mirrors bench/pnl-halt.test.ts: unknowns never consume window
        // slots — filter (null/non-finite) BEFORE the window slice.
        let v = |realized_pnl_usd: Option<f64>| ClosedRealizedPnlEntry {
            realized_pnl_usd,
            closed_at: None,
        };
        // Window 2 over [null, -10, null, -10]: filter-first sees both -10s
        // (sum -20); slice-first (old semantics) would see only [null, -10].
        let interleaved = [v(None), v(Some(-10.0)), v(None), v(Some(-10.0))];
        // -20 is above -35 (no halt) and below -15 (halts).
        assert!(!rolling_realized_pnl_halted(&interleaved, 2, -35.0, None));
        assert!(rolling_realized_pnl_halted(&interleaved, 2, -15.0, None));
        // Non-finite values are unknowns too and likewise take no slot.
        assert!(rolling_realized_pnl_halted(
            &[v(Some(f64::NAN)), v(Some(-10.0)), v(Some(-10.0))],
            2,
            -15.0,
            None
        ));
    }

    #[test]
    fn rolling_realized_pnl_halted_override_baseline() {
        // Mirrors bench/pnl-halt.test.ts `rollingRealizedPnlHaltedFromCloses`:
        // ordering baseline → null filter → slice; closes at/before the
        // baseline excluded; unknown timestamps excluded only when active.
        let c = |realized_pnl_usd: Option<f64>, closed_at: i64| ClosedRealizedPnlEntry {
            realized_pnl_usd,
            closed_at: Some(closed_at),
        };
        let v = |realized_pnl_usd: Option<f64>| ClosedRealizedPnlEntry {
            realized_pnl_usd,
            closed_at: None,
        };
        // All closes pre-baseline → empty post-baseline window → not halted,
        // even though the legacy window sum (-15) is below the -10 threshold.
        let legacy = [
            c(Some(-1.0), 5000),
            c(Some(-2.0), 4000),
            c(Some(-3.0), 3000),
            c(Some(-4.0), 2000),
            c(Some(-5.0), 1000),
        ];
        assert!(rolling_realized_pnl_halted(&legacy, 5, -10.0, None));
        assert!(!rolling_realized_pnl_halted(&legacy, 5, -10.0, Some(6000)));
        // A close exactly at the baseline is excluded (strictly-after).
        let at_baseline = [c(Some(-100.0), 5000)];
        assert!(!rolling_realized_pnl_halted(
            &at_baseline,
            5,
            -10.0,
            Some(5000)
        ));
        assert!(rolling_realized_pnl_halted(
            &at_baseline,
            5,
            -10.0,
            Some(4999)
        ));
        // Post-baseline closes alone decide: fresh win → no halt even with
        // heavy pre-baseline losses; fresh losses re-arm the halt.
        let recovered = [
            c(Some(2.0), 9000),
            c(Some(-50.0), 1000),
            c(Some(-50.0), 900),
        ];
        assert!(!rolling_realized_pnl_halted(
            &recovered,
            5,
            -10.0,
            Some(5000)
        ));
        let bleeding = [
            c(Some(-8.0), 9000),
            c(Some(-8.0), 8000),
            c(Some(50.0), 1000),
        ];
        assert!(rolling_realized_pnl_halted(&bleeding, 5, -10.0, Some(5000)));
        // The window counts post-baseline closes only (filter before slice):
        // 1 post-baseline -20 then 10 pre-baseline +10s — window 5 over the
        // filtered set sees only -20 → halts; legacy unfiltered would not.
        let mut windowed = vec![c(Some(-20.0), 9000)];
        for i in 0..10 {
            windowed.push(c(Some(10.0), 1000 - i));
        }
        assert!(rolling_realized_pnl_halted(&windowed, 5, -10.0, Some(5000)));
        assert!(!rolling_realized_pnl_halted(&windowed, 5, -10.0, None));
        // Unknown timestamps: ignored without a baseline; excluded with one
        // (unknown time cannot prove a post-override close).
        let unknown = [v(Some(-100.0)), v(Some(-100.0))];
        assert!(rolling_realized_pnl_halted(&unknown, 5, -10.0, None));
        assert!(!rolling_realized_pnl_halted(&unknown, 5, -10.0, Some(1000)));
        // Ordering: post-baseline null, post-baseline -10, pre-baseline bait,
        // post-baseline -10 — window 2 must see [-10, -10] (sum -20).
        let ordered = [
            c(None, 9000),
            c(Some(-10.0), 8000),
            c(Some(999.0), 1000),
            c(Some(-10.0), 7000),
        ];
        assert!(!rolling_realized_pnl_halted(&ordered, 2, -35.0, Some(5000)));
        assert!(rolling_realized_pnl_halted(&ordered, 2, -15.0, Some(5000)));
    }

    #[test]
    fn parse_realized_pnl_halt_override_baseline_vectors() {
        // Mirrors bench/pnl-halt.test.ts `parseRealizedPnlHaltOverrideBaseline`.
        assert_eq!(
            parse_realized_pnl_halt_override_baseline(Some("1750000000000")),
            Some(1_750_000_000_000)
        );
        assert_eq!(parse_realized_pnl_halt_override_baseline(None), None);
        for bad in ["", "  ", "not-a-number", "0", "-5", "Infinity"] {
            assert_eq!(
                parse_realized_pnl_halt_override_baseline(Some(bad)),
                None,
                "{bad:?} is no override"
            );
        }
    }

    #[test]
    fn halt_shadow_reads_closes_and_override_baseline() {
        // Scratch DB: newest-first closes incl. a paper_exited_at-only row
        // (closed_at coalesce) and a NULL realized row, plus the override
        // baseline metadata row. Mirrors TS feeding `closedAt ??
        // paperExitedAt` + the parsed `sinceClosedAtMs` into the halt.
        let path = std::env::temp_dir().join(format!("prismd-halt-test-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE positions (realized_pnl_usd REAL, closed_at INTEGER, paper_exited_at INTEGER, entry_overhead_usd REAL);
             CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT);",
        )
        .expect("create scratch schema");
        for (pnl, closed, paper, overhead) in [
            (Some(-20.0), Some(9000), None, Some(0.05)),
            (Some(-5.0), None, Some(8000), Some(0.05)),
            (None, Some(7000), None, Some(0.05)),
            (Some(-100.0), Some(1000), None, Some(0.05)),
            (Some(-500.0), Some(9500), None, None),
        ] {
            conn.execute(
                "INSERT INTO positions (realized_pnl_usd, closed_at, paper_exited_at, entry_overhead_usd) VALUES (?1, ?2, ?3, ?4)",
                (pnl, closed, paper, overhead),
            )
            .unwrap();
        }
        conn.execute(
            "INSERT INTO metadata (key, value) VALUES ('realized_pnl_halt_override_at', '5000')",
            [],
        )
        .unwrap();
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let closes = read_closed_realized_pnl(&path_str);
        assert_eq!(closes.len(), 4);
        assert_eq!(closes[1].closed_at, Some(8000)); // paper_exited_at coalesce
        assert_eq!(closes[2].realized_pnl_usd, None);
        let baseline = read_realized_pnl_halt_baseline(&path_str);
        assert_eq!(baseline, Some(5000));
        // Post-baseline known window: -20 + -5 = -25 → above -100 (no halt),
        // below -10 (halts). Without the baseline the pre-baseline -100
        // joins the window (-125) and halts at -100.
        assert!(!rolling_realized_pnl_halted(&closes, 5, -100.0, baseline));
        assert!(rolling_realized_pnl_halted(&closes, 5, -10.0, baseline));
        assert!(rolling_realized_pnl_halted(&closes, 5, -100.0, None));
        // A corrupt baseline value fails open to "no override", like TS.
        let conn = rusqlite::Connection::open(&path).expect("reopen scratch db");
        conn.execute(
            "UPDATE metadata SET value = 'garbage' WHERE key = 'realized_pnl_halt_override_at'",
            [],
        )
        .unwrap();
        drop(conn);
        assert_eq!(read_realized_pnl_halt_baseline(&path_str), None);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn pool_pnl_kill_switch_trips_mirror_bench() {
        // Mirrors bench/pool-pnl-kill-switch.test.ts verbatim
        // (config { minClosedPositions: 3, thresholdUsd: -15 }).
        let obs = |position_id: &str, pool_address: &str, pnl: Option<f64>| PoolPnlObservation {
            position_id: position_id.to_string(),
            pool_address: pool_address.to_string(),
            realized_pnl_usd: pnl,
        };
        let trips = find_pool_pnl_kill_switch_trips(
            &[
                obs("a3", "A", Some(-8.0)),
                obs("a2", "A", Some(-5.0)),
                obs("a1", "A", Some(-3.0)),
                obs("old", "A", Some(-100.0)),
                obs("b3", "B", Some(10.0)),
                obs("b2", "B", Some(-10.0)),
                obs("b1", "B", Some(-10.0)),
            ],
            3,
            -15.0,
        );
        assert_eq!(trips.len(), 1);
        assert_eq!(trips[0].pool_address, "A");
        assert_eq!(trips[0].position_ids, ["a3", "a2", "a1"]);
        assert_eq!(trips[0].realized_pnl_usd, -16.0);
        // Bench: requires N KNOWN closes — one null leaves only 2 known.
        assert!(find_pool_pnl_kill_switch_trips(
            &[
                obs("a3", "A", Some(-8.0)),
                obs("a2", "A", None),
                obs("a1", "A", Some(-8.0)),
            ],
            3,
            -15.0,
        )
        .is_empty());
        // Bench: only the trailing window counts, not older losses.
        assert!(find_pool_pnl_kill_switch_trips(
            &[
                obs("a3", "A", Some(5.0)),
                obs("a2", "A", Some(5.0)),
                obs("a1", "A", Some(5.0)),
                obs("old", "A", Some(-100.0)),
            ],
            3,
            -15.0,
        )
        .is_empty());
        // Strict <: a trailing sum exactly at the threshold never trips.
        assert!(find_pool_pnl_kill_switch_trips(
            &[obs("a2", "A", Some(-10.0)), obs("a1", "A", Some(-5.0))],
            2,
            -15.0,
        )
        .is_empty());
        // min_closed floors at 1 (TS Math.max(1, Math.floor(...))).
        let floored = find_pool_pnl_kill_switch_trips(&[obs("a1", "A", Some(-20.0))], 0, -15.0);
        assert_eq!(floored.len(), 1);
        assert_eq!(floored[0].realized_pnl_usd, -20.0);
    }

    #[test]
    fn consecutive_loss_trips_mirror_bench() {
        // Mirrors bench/pool-pnl-kill-switch.test.ts AX-X cases: trip after
        // N consecutive priced losses; win/flat resets; NULL neither counts
        // nor breaks; off at 0.
        let obs = |position_id: &str, pool_address: &str, pnl: Option<f64>| PoolPnlObservation {
            position_id: position_id.to_string(),
            pool_address: pool_address.to_string(),
            realized_pnl_usd: pnl,
        };
        let trips = find_consecutive_loss_trips(
            &[
                obs("a3", "A", Some(-2.0)),
                obs("a2", "A", Some(-2.0)),
                obs("a1", "A", Some(-2.0)),
                obs("b1", "B", Some(-50.0)),
            ],
            3,
        );
        assert_eq!(trips.len(), 1);
        assert_eq!(trips[0].pool_address, "A");
        assert_eq!(trips[0].position_ids, vec!["a3", "a2", "a1"]);
        assert_eq!(trips[0].realized_pnl_usd, -6.0);
        // Win resets; NULL is invisible to the streak.
        assert!(find_consecutive_loss_trips(
            &[
                obs("a4", "A", Some(-2.0)),
                obs("a3", "A", Some(1.0)),
                obs("a2", "A", Some(-2.0)),
                obs("a1", "A", Some(-2.0)),
            ],
            3,
        )
        .is_empty());
        let null_trips = find_consecutive_loss_trips(
            &[
                obs("a4", "A", Some(-2.0)),
                obs("a3", "A", None),
                obs("a2", "A", Some(-2.0)),
                obs("a1", "A", Some(-2.0)),
            ],
            3,
        );
        assert_eq!(null_trips.len(), 1);
        assert_eq!(null_trips[0].position_ids, vec!["a4", "a2", "a1"]);
        // Off at 0.
        assert!(find_consecutive_loss_trips(&[obs("a1", "A", Some(-2.0))], 0,).is_empty());
        // Parse pins: absent defaults, clamp at TS max, below-min Err.
        assert_eq!(
            config::parse_pool_pnl_kill_switch_max_consec_losses(None),
            Ok(0)
        );
        assert_eq!(
            config::parse_pool_pnl_kill_switch_max_consec_losses(Some("999")),
            Ok(100)
        );
        assert!(config::parse_pool_pnl_kill_switch_max_consec_losses(Some("-1")).is_err());
        assert_eq!(
            config::parse_pool_pnl_kill_switch_consec_cooldown_ms(None, 123_456),
            Ok(123_456)
        );
    }

    #[test]
    fn pool_pnl_kill_switch_filters_before_slice() {
        // Filter-first distinguishing case: unknowns interspersed among
        // the newest closes must not consume window slots. N=2 over
        // [null, -10, null, -10] sees both -10s (sum -20 trips at -15);
        // slicing first would see [null, -10] and never trip.
        let obs = |position_id: &str, pnl: Option<f64>| PoolPnlObservation {
            position_id: position_id.to_string(),
            pool_address: "A".to_string(),
            realized_pnl_usd: pnl,
        };
        let interleaved = [
            obs("a4", None),
            obs("a3", Some(-10.0)),
            obs("a2", None),
            obs("a1", Some(-10.0)),
        ];
        assert!(find_pool_pnl_kill_switch_trips(&interleaved, 2, -35.0).is_empty());
        let trips = find_pool_pnl_kill_switch_trips(&interleaved, 2, -15.0);
        assert_eq!(trips.len(), 1);
        assert_eq!(trips[0].position_ids, ["a3", "a1"]);
        assert_eq!(trips[0].realized_pnl_usd, -20.0);
        // Non-finite values are unknowns too and likewise take no slot.
        let non_finite = [
            obs("a3", Some(f64::NAN)),
            obs("a2", Some(f64::INFINITY)),
            obs("a1", Some(-10.0)),
            obs("a0", Some(-10.0)),
        ];
        let trips = find_pool_pnl_kill_switch_trips(&non_finite, 2, -15.0);
        assert_eq!(trips.len(), 1);
        assert_eq!(trips[0].position_ids, ["a1", "a0"]);
    }

    #[test]
    fn kill_switch_rearm_skip_and_build() {
        // Mirrors TS shouldSkipKillSwitchRearm + buildKillSwitchCooldown
        // (engine/program.ts, exercised via bench cooldown vectors).
        let marker = "[pool-pnl-kill-switch] a3";
        // No existing row → never skip.
        assert!(!should_skip_kill_switch_rearm(None, marker, 9_000));
        // Same observation marker → skip even though the existing row
        // expires before the desired until (never re-arm the stale
        // ledger from an unchanged trailing window).
        assert!(should_skip_kill_switch_rearm(
            Some((
                "[pool-pnl-kill-switch] a3 trailing 3 known closes net $-16.00 below $-15.00",
                1_000
            )),
            marker,
            9_000,
        ));
        // Marker changed (newer close) but the existing cooldown already
        // runs at least to desired → skip.
        assert!(should_skip_kill_switch_rearm(
            Some(("[pool-pnl-kill-switch] a2 trailing 3 known closes", 9_000)),
            marker,
            5_000,
        ));
        // Marker changed and existing expires sooner → re-arm.
        assert!(!should_skip_kill_switch_rearm(
            Some(("[pool-pnl-kill-switch] a2 trailing 3 known closes", 1_000)),
            marker,
            9_000,
        ));
        // Build against an existing row: until = max, OOR count preserved,
        // reason carries the marker + window verbatim.
        let built =
            build_kill_switch_cooldown("A", 3, -16.0, Some((5_000, 2)), 9_000, -15.0, marker);
        assert_eq!(built.pool_address, "A");
        assert_eq!(built.cooldown_until, 9_000);
        assert_eq!(built.consecutive_oor_exits, 2);
        assert_eq!(
            built.reason,
            "[pool-pnl-kill-switch] a3 trailing 3 known closes net $-16.00 below $-15.00"
        );
        // Build with no existing row / longer existing cooldown.
        let fresh = build_kill_switch_cooldown("A", 10, -40.5, None, 9_000, -15.0, marker);
        assert_eq!(fresh.cooldown_until, 9_000);
        assert_eq!(fresh.consecutive_oor_exits, 0);
        let kept =
            build_kill_switch_cooldown("A", 3, -16.0, Some((12_000, 0)), 9_000, -15.0, marker);
        assert_eq!(kept.cooldown_until, 12_000);
    }

    #[test]
    fn pool_pnl_kill_switch_reads_closed_observations() {
        // Scratch DB: newest-first closes incl. a paper_exited_at-only
        // row and a NULL realized row. Pins the reader's column mapping
        // + ordering, then the trip math over the read rows.
        let path =
            std::env::temp_dir().join(format!("prismd-killswitch-test-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE positions (position_id TEXT, pool_address TEXT, realized_pnl_usd REAL, closed_at INTEGER, paper_exited_at INTEGER, entry_overhead_usd REAL);",
        )
        .expect("create scratch schema");
        for (id, pool, pnl, closed, paper, overhead) in [
            ("a3", "A", Some(-8.0), Some(9000), None, Some(0.05)),
            ("a2", "A", None, Some(8000), None, Some(0.05)),
            ("a1", "A", Some(-8.0), None, Some(7000), Some(0.05)),
            ("a0", "A", Some(-8.0), Some(6000), None, Some(0.05)),
            ("unmeasured", "A", Some(-99.0), Some(9500), None, None),
            ("open", "B", Some(-99.0), None, None, Some(0.05)),
        ] {
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, realized_pnl_usd, closed_at, paper_exited_at, entry_overhead_usd) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                (id, pool, pnl, closed, paper, overhead),
            )
            .unwrap();
        }
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let observations = read_closed_pool_pnl_observations(&path_str);
        // Open row excluded; newest-first by COALESCE(closed_at, paper).
        let ids: Vec<&str> = observations
            .iter()
            .map(|o| o.position_id.as_str())
            .collect();
        assert_eq!(ids, ["a3", "a2", "a1", "a0"]);
        assert_eq!(observations[1].realized_pnl_usd, None);
        assert_eq!(observations[0].pool_address, "A");
        // Filter-first: known [-8, -8, -8] (a2 null skipped) trips N=3.
        let trips = find_pool_pnl_kill_switch_trips(&observations, 3, -15.0);
        assert_eq!(trips.len(), 1);
        assert_eq!(trips[0].position_ids, ["a3", "a1", "a0"]);
        assert_eq!(trips[0].realized_pnl_usd, -24.0);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn evolve_shadow_reads_live_floors_and_lift() {
        // Live-shaped DB: 3 evolved_* metadata rows + 6 ENTER/HOLD outcome
        // rows (4 winners high-feeIl, 2 losers low-feeIl → positive fee lift).
        // Mirrors db-service getEvolvedThresholds/getClosedPositionOutcomes.
        let path =
            std::env::temp_dir().join(format!("prismd-evolve-test-{}.db", std::process::id()));
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
             CREATE TABLE signal_snapshots (pool_address TEXT, timestamp INTEGER, fee_il_ratio REAL, volume_authenticity REAL, bin_utilization REAL, action TEXT, outcome_pnl_usd REAL, outcome_recorded_at INTEGER);",
        )
        .expect("create scratch schema");
        for (k, v) in [
            ("evolved_min_fee_il_ratio", "1.5"),
            ("evolved_volume_auth_threshold", "0.8"),
            ("evolved_min_bin_utilization", "0.4"),
        ] {
            conn.execute(
                "INSERT INTO metadata (key, value, updated_at) VALUES (?1, ?2, 0)",
                [k, v],
            )
            .unwrap();
        }
        let rows: [(f64, f64, f64, &str, f64); 6] = [
            (5.0, 0.9, 0.7, "ENTER", 10.0),
            (4.0, 0.8, 0.6, "HOLD", 5.0),
            (6.0, 0.9, 0.7, "ENTER", 8.0),
            (5.5, 0.85, 0.65, "HOLD", 3.0),
            (0.5, 0.2, 0.1, "ENTER", -4.0),
            (0.4, 0.2, 0.1, "HOLD", -2.0),
        ];
        for (i, (fee, auth, util, act, pnl)) in rows.into_iter().enumerate() {
            conn.execute(
                "INSERT INTO signal_snapshots (pool_address, timestamp, fee_il_ratio, volume_authenticity, bin_utilization, action, outcome_pnl_usd, outcome_recorded_at) VALUES ('poolE', ?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                rusqlite::params![1000 + i as i64, fee, auth, util, act, pnl, 2000 + i as i64],
            )
            .unwrap();
        }
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let st = read_evolve_state(&path_str);
        assert_eq!(st.fee_floor, Some(1.5));
        assert_eq!(st.auth_floor, Some(0.8));
        assert_eq!(st.util_floor, Some(0.4));
        assert_eq!(st.outcome_count, 6);
        // Fee lift must be positive (winners ~5.1 mean vs losers ~0.45 mean).
        let fee_rows = vec![
            (5.0, 10.0),
            (4.0, 5.0),
            (6.0, 8.0),
            (5.5, 3.0),
            (0.5, -4.0),
            (0.4, -2.0),
        ];
        let lift = signal_lift(&fee_rows).expect("both sides present");
        assert!(
            lift > 0.0,
            "winners-higher signal must lift positive, got {lift}"
        );
        // One full leg through the real kernel stays banded (LAWS-proven).
        if let Some(lean_path) = lean_bin() {
            let next = lean::evolve_thr(&lean_path, 1.5, true, lift.abs(), 1.0, 0.2, 0.3, 3.0);
            let n = next.expect("lean kernel must answer");
            assert!(
                (0.3..=3.0).contains(&n),
                "evolved leg must stay banded, got {n}"
            );
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn cli_flags_exit_early_or_fail_closed() {
        let s = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert_eq!(classify_args(&s(&["--help"]), None), Ok(None));
        assert_eq!(classify_args(&s(&["-h"]), None), Ok(None));
        assert_eq!(
            classify_args(&s(&["--bogus"]), None),
            Err("unknown flag --bogus".into())
        );
        assert_eq!(classify_args(&s(&["--ticks", "3"]), Some(3)), Ok(Some(3)));
        assert_eq!(classify_args(&s(&["profile.env"]), None), Ok(None));
        // Usage vs daemon: bare/help print usage; a profile path with no
        // --ticks falls through to the infinite shadow loop (daemon mode —
        // the box prismd-shadow unit's exact shape).
        assert!(wants_usage(&s(&[])), "bare invocation = usage");
        assert!(wants_usage(&s(&["--help"])), "--help = usage");
        assert!(wants_usage(&s(&["-h"])), "-h = usage");
        assert!(
            wants_usage(&s(&["profile.env", "--help"])),
            "help wins over a profile"
        );
        assert!(
            !wants_usage(&s(&["profile.env"])),
            "profile without --ticks = daemon"
        );
        assert!(
            !wants_usage(&s(&["/root/.prismd/shadow.env"])),
            "absolute profile path = daemon"
        );
        // parse_cli_ticks: lone / unparsable --ticks fails closed (exit 2),
        // never collapses to None (which would loop forever).
        assert_eq!(
            parse_cli_ticks(&s(&["--ticks"])),
            Err("--ticks requires a value".into())
        );
        assert!(parse_cli_ticks(&s(&["--ticks", "abc"])).is_err());
        assert_eq!(parse_cli_ticks(&s(&["--ticks", "3"])), Ok(Some(3)));
        assert_eq!(parse_cli_ticks(&s(&[])), Ok(None));
        // --ticks 0 would exit instantly with no tick: fail closed instead.
        assert!(parse_cli_ticks(&s(&["--ticks", "0"])).is_err());
        // Index-based skip: a profile file literally named `3` is NOT a flag
        // value — classify passes it through (main loads it via the same
        // index skip, so both stay in sync).
        assert_eq!(
            classify_args(&s(&["3", "--ticks", "3"]), Some(3)),
            Ok(Some(3))
        );
        assert_eq!(
            classify_args(&s(&["--ticks", "3", "--ticks", "3"]), Some(3)),
            Ok(Some(3))
        );
    }

    #[test]
    fn loss_cap_danger_mirrors_ts_breach() {
        // Mirrors engine/position-loss-cap.ts isPositionLossCapBreached:
        // pnl = current + fees + rewards − deposited ≤ -(deposited × min(pct,1)).
        // 35% down on $1000 (650 + 0 + 0) breaches the 0.35 floor exactly.
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.0), Some(0.0), Some(0.0), 0.35),
            Some(true)
        );
        // Fees cushion: 650 + 60 claimed = 710 > 650 floor → holds.
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.0), Some(60.0), Some(0.0), 0.35),
            Some(false)
        );
        // Disabled at pct ≤ 0, matching TS (never fires).
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(0.0), Some(0.0), Some(0.0), 0.0),
            Some(false)
        );
        // Missing ledger inputs → None (never fires, fail-open).
        assert_eq!(
            loss_cap_danger(None, Some(650.0), Some(0.0), Some(0.0), 0.35),
            None
        );
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.0), Some(0.0), Some(0.0), f64::NAN),
            Some(false)
        );
    }

    #[test]
    fn ta_exhausted_truth_table() {
        // Fail-open without prism-kernels: bogus binary always yields None (meaningful
        // on machines without `prism-kernels`); truth table below runs when present.
        assert_eq!(
            lean::ta_exhausted("definitely-not-a-real-binary", true, true, false),
            None
        );
        assert_eq!(
            lean::ta_exhausted("definitely-not-a-real-binary", false, false, false),
            None
        );
        // Pure-bool confluence: RSI AND (BB OR MACD). Kernel probes only run
        // when `prism-kernels` is present (lean_available skip like the evolve test).
        if let Some(lean_path) = lean_bin() {
            assert_eq!(lean::ta_exhausted(&lean_path, true, true, true), Some(true));
            assert_eq!(
                lean::ta_exhausted(&lean_path, true, true, false),
                Some(true)
            );
            assert_eq!(
                lean::ta_exhausted(&lean_path, true, false, true),
                Some(true)
            );
            assert_eq!(
                lean::ta_exhausted(&lean_path, true, false, false),
                Some(false)
            );
            assert_eq!(
                lean::ta_exhausted(&lean_path, false, true, true),
                Some(false)
            );
            assert_eq!(
                lean::ta_exhausted(&lean_path, false, false, false),
                Some(false)
            );
        }
    }

    #[test]
    fn exit_order_precedence() {
        // Fail-open without prism-kernels: bogus binary always yields None.
        assert_eq!(
            lean::exit_order("definitely-not-a-real-binary", false, true, true),
            None
        );
        assert_eq!(
            lean::exit_order("definitely-not-a-real-binary", false, false, false),
            None
        );
        // TP(1n) > TA(2n) > loss(3n) > none(0n). Kernel-only probes, skipped
        // without `prism-kernels` — no tick wiring until ta-exhaustion.ts lands.
        if let Some(lean_path) = lean_bin() {
            assert_eq!(lean::exit_order(&lean_path, true, true, true), Some(1));
            assert_eq!(lean::exit_order(&lean_path, false, true, true), Some(2));
            assert_eq!(lean::exit_order(&lean_path, false, false, true), Some(3));
            assert_eq!(lean::exit_order(&lean_path, false, false, false), Some(0));
            assert_eq!(lean::exit_order(&lean_path, true, false, false), Some(1));
        }
    }

    #[test]
    fn lean_wrappers_fail_closed_on_nonfinite() {
        // Every float-taking wrapper collapses to None on non-finite input
        // without spawning a probe: fee_exit (ratio), enter_blocked
        // (ratio/floor), capital_exit (confidence). Mirrors the TS guards
        // that never feed NaN/Infinity into a gate. Bogus binary on purpose:
        // if the guard regressed, the probe would spawn and this would fail
        // on the missing binary instead of returning None.
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            assert_eq!(lean::fee_exit_fires("prism-kernels", true, true, bad), None);
            assert_eq!(
                lean::enter_blocked("prism-kernels", true, true, bad, 1.2),
                None
            );
            assert_eq!(
                lean::enter_blocked("prism-kernels", true, true, 0.4, bad),
                None
            );
            assert_eq!(lean::capital_exit("prism-kernels", true, bad), None);
        }
    }

    #[test]
    fn lean_tick_wrappers_match_kernels_when_present() {
        // Per-tick shadow surface vs kernels when `prism-kernels` exists: drift
        // strict-below-floor rejects / at-floor passes; fee_exit fires only
        // known+mature+below-0.5; enter_blocked needs il_on+known+below-floor;
        // capital_exit fires on danger alone; fee_known echoes host bool;
        // accrual_allowed needs paper+datapi without on-chain key.
        // Skipped (not failed) without `prism-kernels`; fail-open asserts above cover
        // the absent-binary path unconditionally.
        if let Some(lean_path) = lean_bin() {
            assert_eq!(lean::drift_rejects(&lean_path, -9.0, -8.0), Some(true));
            assert_eq!(lean::drift_rejects(&lean_path, -8.0, -8.0), Some(false));
            assert_eq!(lean::drift_rejects(&lean_path, 5.0, -8.0), Some(false));
            assert_eq!(
                lean::fee_exit_fires(&lean_path, true, true, 0.4),
                Some(true)
            );
            assert_eq!(
                lean::fee_exit_fires(&lean_path, true, true, 0.6),
                Some(false)
            );
            assert_eq!(
                lean::fee_exit_fires(&lean_path, true, true, 0.5),
                Some(false)
            );
            assert_eq!(
                lean::fee_exit_fires(&lean_path, true, true, 0.49),
                Some(true)
            );
            assert_eq!(
                lean::fee_exit_fires(&lean_path, false, true, 0.4),
                Some(false)
            );
            assert_eq!(
                lean::fee_exit_fires(&lean_path, true, false, 0.4),
                Some(false)
            );
            assert_eq!(
                lean::enter_blocked(&lean_path, true, true, 0.2, 1.2),
                Some(true)
            );
            assert_eq!(
                lean::enter_blocked(&lean_path, false, true, 0.2, 1.2),
                Some(false)
            );
            assert_eq!(
                lean::enter_blocked(&lean_path, true, false, 0.2, 1.2),
                Some(false)
            );
            assert_eq!(
                lean::enter_blocked(&lean_path, true, true, 2.0, 1.2),
                Some(false)
            );
            assert_eq!(
                lean::enter_blocked(&lean_path, true, true, 1.2, 1.2),
                Some(false)
            );
            assert_eq!(lean::capital_exit(&lean_path, true, 1.0), Some(true));
            assert_eq!(lean::capital_exit(&lean_path, false, 0.85), Some(false));
            assert_eq!(lean::fee_known(&lean_path, true), Some(true));
            assert_eq!(lean::fee_known(&lean_path, false), Some(false));
            assert_eq!(
                lean::accrual_allowed(&lean_path, true, false, true),
                Some(true)
            );
            assert_eq!(
                lean::accrual_allowed(&lean_path, true, false, false),
                Some(false)
            );
            assert_eq!(
                lean::accrual_allowed(&lean_path, true, true, true),
                Some(false)
            );
            assert_eq!(
                lean::accrual_allowed(&lean_path, false, false, true),
                Some(false)
            );
            // Loss-magnitude floor (2026-09-20 URANUS wave): kernel must
            // agree with the native `loss_cap_danger` vectors exactly —
            // at-or-below fires (35.00 loss vs 1000×0.35 floor), one cent
            // above holds, a profit never fires.
            assert_eq!(
                lean::loss_magnitude_fires(&lean_path, Some(-350.0), Some(1000.0), 0.35),
                Some(true)
            );
            assert_eq!(
                lean::loss_magnitude_fires(&lean_path, Some(-349.99), Some(1000.0), 0.35),
                Some(false)
            );
            assert_eq!(
                lean::loss_magnitude_fires(&lean_path, Some(50.0), Some(1000.0), 0.35),
                Some(false)
            );
            // URANUS-SOL legs: $30 deposit, -27.17% mark = -$8.15 → BELOW the
            // 35% floor → the loss-cap class must NOT fire (trailing stop owns
            // it). Guards against a kernel that fires the wrong direction.
            assert_eq!(
                lean::loss_magnitude_fires(&lean_path, Some(-8.15), Some(30.0), 0.35),
                Some(false)
            );
            // pct > 1 clamps like TS `min(pct, 1)`: a 2.0 pct behaves as 1.0,
            // so a -$2000 loss on a $1000 deposit fires (full-wipe floor).
            assert_eq!(
                lean::loss_magnitude_fires(&lean_path, Some(-2000.0), Some(1000.0), 2.0),
                Some(true)
            );
            // A profit never fires even with a huge pct (sign projection).
            assert_eq!(
                lean::loss_magnitude_fires(&lean_path, Some(500.0), Some(1000.0), 1.0),
                Some(false)
            );
            // Dust arm: strictly-below fires, at-floor holds, disabled floor
            // never fires even at a $0 mark.
            assert_eq!(
                lean::dust_exit_fires(&lean_path, true, Some(4.99), Some(5.0)),
                Some(true)
            );
            assert_eq!(
                lean::dust_exit_fires(&lean_path, true, Some(5.0), Some(5.0)),
                Some(false)
            );
            assert_eq!(
                lean::dust_exit_fires(&lean_path, false, Some(0.0), Some(5.0)),
                Some(false)
            );
        }
    }

    #[test]
    fn read_evolve_state_rejects_garbage_floors() {
        // Garbage metadata values (non-numeric / non-finite / empty) must
        // yield None floors, never a panic or a NaN floor downstream.
        let path =
            std::env::temp_dir().join(format!("prismd-evolve-garbage-{}.db", std::process::id()));
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
             CREATE TABLE signal_snapshots (pool_address TEXT, timestamp INTEGER, fee_il_ratio REAL, volume_authenticity REAL, bin_utilization REAL, action TEXT, outcome_pnl_usd REAL, outcome_recorded_at INTEGER);",
        )
        .expect("create scratch schema");
        for (k, v) in [
            ("evolved_min_fee_il_ratio", "garbage"),
            ("evolved_volume_auth_threshold", "NaN"),
            ("evolved_min_bin_utilization", ""),
        ] {
            conn.execute(
                "INSERT INTO metadata (key, value, updated_at) VALUES (?1, ?2, 0)",
                [k, v],
            )
            .unwrap();
        }
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let st = read_evolve_state(&path_str);
        assert_eq!(st.fee_floor, None);
        assert_eq!(st.auth_floor, None);
        assert_eq!(st.util_floor, None);
        assert_eq!(st.outcome_count, 0);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn lean_wrappers_none_on_missing_binary() {
        // Fail-open contract for every wrapper: a bogus binary path yields
        // None for fee_known/fee_exit/enter_blocked/capital_exit/ta/exit_order
        // /loss_magnitude/dust (extends lean_clamp_none_on_missing_binary to
        // the full surface). Unconditional (no prism-kernels required): the bogus path
        // proves the fail-open contract without a real probe.
        let bogus = "definitely-not-a-real-binary";
        assert_eq!(lean::fee_known(bogus, true), None);
        assert_eq!(lean::fee_exit_fires(bogus, true, true, 0.4), None);
        assert_eq!(lean::enter_blocked(bogus, true, true, 0.4, 1.2), None);
        assert_eq!(lean::capital_exit(bogus, true, 1.0), None);
        assert_eq!(lean::ta_exhausted(bogus, true, true, false), None);
        assert_eq!(lean::exit_order(bogus, false, true, true), None);
        assert_eq!(
            lean::loss_magnitude_fires(bogus, Some(-350.0), Some(1000.0), 0.35),
            None
        );
        assert_eq!(
            lean::dust_exit_fires(bogus, true, Some(4.99), Some(5.0)),
            None
        );
        // Non-finite/missing legs never spawn a probe either.
        assert_eq!(
            lean::loss_magnitude_fires(bogus, Some(f64::NAN), Some(1000.0), 0.35),
            None
        );
        assert_eq!(
            lean::loss_magnitude_fires(bogus, None, Some(1000.0), 0.35),
            None
        );
        assert_eq!(
            lean::loss_magnitude_fires(bogus, Some(-1.0), None, 0.35),
            None
        );
        assert_eq!(lean::dust_exit_fires(bogus, true, None, Some(5.0)), None);
        assert_eq!(
            lean::dust_exit_fires(bogus, true, Some(f64::NAN), Some(5.0)),
            None
        );
        // NOTE: the pct>1 clamp leg (`loss_magnitude_fires(..., 2.0)`) lives in
        // the Lean-gated tick test, not here: with a real `prism-kernels` on PATH it
        // consults and returns Some(true) (2000 loss > 1000 clamped floor),
        // so asserting None here would be environment-dependent — exactly the
        // flake the fail-open contract forbids.
    }

    #[test]
    fn ep_supertrend_and_lane_twins_guard() {
        // ATR: Wilder-smoothed |Δclose|. A flat series has TR 0 → ATR 0.
        assert_eq!(supertrend_atr(&[5.0; 30], 14), Some(0.0));
        // A constant-slope ramp has constant TR 1 → ATR converges to 1.
        let ramp: Vec<f64> = (0..40).map(|i| 100.0 + i as f64).collect();
        let atr = supertrend_atr(&ramp, 14).expect("ramp ATR");
        assert!(
            (atr - 1.0).abs() < 1e-9,
            "ramp ATR must converge to TR, got {atr}"
        );
        // Short/junk → None (fail-open no-signal, never an invented entry).
        assert_eq!(supertrend_atr(&[1.0, 2.0], 14), None);
        assert_eq!(supertrend_atr(&[1.0, f64::NAN, 3.0], 2), None);
        // Break-above: closes are NEWEST-FIRST (host order), so build the
        // ramp reversed — oldest at the end, newest (100+39) at index 0.
        // ATR ~1, mid = nf[14] = 125, upper ~128, last 139 → uptrend true.
        let mut ramp: Vec<f64> = (0..40).map(|i| 100.0 + i as f64).collect();
        ramp.reverse();
        assert_eq!(supertrend_break_above(&ramp, 14, 3.0), Some(true));
        // A falling ramp (newest is the lowest close) never breaks above.
        let mut down: Vec<f64> = (0..40).rev().map(|i| 100.0 + i as f64).collect();
        down.reverse();
        assert_eq!(supertrend_break_above(&down, 14, 3.0), Some(false));
        // Non-positive multiplier → None.
        assert_eq!(supertrend_break_above(&ramp, 14, 0.0), None);

        // EP lane: present legs must clear; bootcamp floors vol >= 1, fee >= 1%.
        assert!(ep_lane_admits(Some(2.5), 1.0, Some(1.0), 1.0));
        // Score below floor blocks (the "<1 volatility" rule).
        assert!(!ep_lane_admits(Some(0.5), 1.0, Some(1.0), 1.0));
        // Fee below the 1% floor blocks.
        assert!(!ep_lane_admits(Some(2.5), 1.0, Some(0.5), 1.0));
        // Absent legs never block (fail-open): the fee leg is permanently
        // absent on a ledger-only read, so fail-closed would make this gate
        // admit nothing on any real book. Present non-finite legs still block.
        assert!(ep_lane_admits(None, 1.0, Some(1.0), 1.0));
        assert!(ep_lane_admits(Some(2.5), 1.0, None, 1.0));
        assert!(ep_lane_admits(None, 1.0, None, 1.0));
        assert!(!ep_lane_admits(Some(f64::NAN), 1.0, Some(1.0), 1.0));
        assert!(!ep_lane_admits(Some(2.5), 1.0, Some(f64::NAN), 1.0));
        // Junk floor → disabled (never admit on an unparseable gate).
        assert!(!ep_lane_admits(Some(2.5), f64::NAN, Some(1.0), 1.0));

        // Exit bypass: confluence AND pnl above the -30% floor fires.
        assert_eq!(ep_exit_bypass(Some(true), Some(0.05), 0.30), Some(true));
        assert_eq!(ep_exit_bypass(Some(true), Some(-0.25), 0.30), Some(true));
        // Below the SL floor → holds (the SL arm owns it, not the bypass).
        assert_eq!(ep_exit_bypass(Some(true), Some(-0.35), 0.30), Some(false));
        // No confluence → never fires.
        assert_eq!(ep_exit_bypass(Some(false), Some(0.50), 0.30), Some(false));
        // Missing/non-finite legs or disabled SL → None (fail-open).
        assert_eq!(ep_exit_bypass(None, Some(0.05), 0.30), None);
        assert_eq!(ep_exit_bypass(Some(true), None, 0.30), None);
        assert_eq!(ep_exit_bypass(Some(true), Some(f64::NAN), 0.30), None);
        assert_eq!(ep_exit_bypass(Some(true), Some(0.05), 0.0), None);
    }

    #[test]
    fn shadow_log_write_seam_roundtrips() {
        // First non-shadow host capability: a tick verdict lands in the
        // host-owned `prismd_shadow_log` table. Contract: table created on
        // demand, row round-trips (tick + decision text), and the write is
        // additive — it must not touch TS-owned tables. Uses a scratch DB.
        let path = std::env::temp_dir().join(format!("prismd-shadowlog-{}.db", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let path_str = path.to_str().unwrap().to_string();

        write_shadow_observation(&path_str, 7, "open=3 exit_shadow=0 at_capacity=true");

        let conn = rusqlite::Connection::open(&path).expect("reopen scratch db");
        let (tick, decision): (i64, String) = conn
            .query_row(
                "SELECT tick, decision FROM prismd_shadow_log WHERE tick = 7",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .expect("row must round-trip");
        assert_eq!(tick, 7);
        assert_eq!(decision, "open=3 exit_shadow=0 at_capacity=true");

        // Additive: a second write appends (AUTOINCREMENT), never replaces.
        write_shadow_observation(&path_str, 8, "open=2 exit_shadow=1 at_capacity=false");
        let n: i64 = conn
            .query_row("SELECT COUNT(*) FROM prismd_shadow_log", [], |r| r.get(0))
            .expect("count");
        assert_eq!(n, 2, "second write must append, not replace");

        // TS-owned tables must not exist in a host-only scratch DB.
        let ts_tables: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('positions','audit','metadata','position_events')",
                [],
                |r| r.get(0),
            )
            .expect("table count");
        assert_eq!(ts_tables, 0, "write seam must not create TS-owned tables");
        drop(conn);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn shadow_log_write_failure_is_swallowed() {
        // Fail-open contract: a shadow that cannot write must never fail the
        // tick. Point the seam at a path that cannot be opened read-write
        // (an existing DIRECTORY) and assert it returns normally rather than
        // panicking — the happy-path row count above proves nothing here.
        let dir = std::env::temp_dir().join(format!("prismd-shadowlog-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create scratch dir");
        write_shadow_observation(dir.to_str().unwrap(), 1, "open=1 at_capacity=false");
        // Also a path under a nonexistent parent (open fails on the parent).
        let missing = std::env::temp_dir()
            .join(format!("prismd-nope-{}/twin.db", std::process::id()))
            .to_str()
            .unwrap()
            .to_string();
        write_shadow_observation(&missing, 2, "open=1 at_capacity=false");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn evolve_shadow_skips_below_interval() {
        // TS early-return (program.ts:6032-6042): fewer recorded outcomes
        // than EVOLUTION_INTERVAL -> evolve_shadow must not consult Lean at
        // all. Proved by a bogus binary: with 0 outcomes the shadow skips
        // before any probe, so no "unavailable" path is hit and outcome
        // count stays below interval.
        let path =
            std::env::temp_dir().join(format!("prismd-evolve-skip-{}.db", std::process::id()));
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);",
        )
        .expect("create scratch schema");
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let st = read_evolve_state(&path_str);
        assert_eq!(st.outcome_count, 0);
        assert!(
            st.outcome_count < 5,
            "0 outcomes must skip a 5-interval shadow"
        );
        // Exercise the real skip path: 0 outcomes < interval must return
        // quietly even with a bogus lean bin (early return before any probe;
        // would spawn a failing probe if the guard regressed).
        let cfg = config::Config {
            sqlite_path: path_str.clone(),
            scan_interval_ms: 10_000,
            paper_portfolio_usd: 10_000.0,
            systemone_enabled: false,
            cloudflare_account_id: String::new(),
            cloudflare_api_token: String::new(),
            systemone_timeout_ms: 10_000,
            lean_bin: "definitely-not-a-real-binary".to_string(),
            min_yield_exit_age_ms: 43_200_000,
            paper_trading: true,
            il_protection_enabled: true,
            min_fee_il_ratio: 1.2,
            max_negative_drift_bins: -8.0,
            volatility_lookback_snapshots: 12,
            volatility_exit_stddev: 5.0,
            oor_recovery_lookback_cycles: 10,
            max_position_loss_pct: 0.35,
            evolution_interval: 5,
            evolution_max_change_pct: 0.2,
            volume_auth_threshold: 0.7,
            min_bin_utilization: 0.3,
            enable_pool_discovery: false,
            discovery_min_tvl_usd: 1_000_000.0,
            discovery_min_fee_ratio: 1.5,
            meteora_pools_url: config::DEFAULT_METEORA_POOLS_URL.to_string(),
            max_open_positions: 3,
            max_positions_per_pool: 2,
            stop_loss_pct: 0.15,
            max_per_pool_allocation_pct: 0.4,
            max_entry_size_usd: 500.0,
            realized_pnl_halt_enabled: false,
            realized_pnl_halt_window: 100,
            realized_pnl_halt_threshold_usd: -20.0,
            pool_pnl_kill_switch_enabled: false,
            pool_pnl_kill_switch_min_closed_positions: 10,
            pool_pnl_kill_switch_threshold_usd: -15.0,
            pool_pnl_kill_switch_cooldown_ms: 172_800_000,
            pool_pnl_kill_switch_max_consec_losses: 0,
            pool_pnl_kill_switch_consec_cooldown_ms: 172_800_000,
            max_rebalance_range_bins: 200,
            rebalance_gas_cost_sol: 0.01,
            sol_price_usd: 150.0,
            solana_rpc_url: "https://example.com".to_string(),
            meteora_data_api_url: "https://datapi.example.test".to_string(),
            snapshot_retention_days: 14,
            gecko_terminal_enabled: true,
            gecko_base_url: "https://gecko.example.test".to_string(),
            wallet_pubkey: String::new(),
            jupiter_api_key: String::new(),
            gas_aware_min_days: 3.0,
            oor_recovery_hold_threshold: 0.6,
            oor_recovery_force_threshold: 0.2,
            min_rebalance_interval_ms: 86_400_000,
            oor_grace_period_cycles: 3,
            paper_validation_min_days: 7.0,
            paper_validation_enforce: false,
            il_dominance_exit_factor: 2.0,
            il_dominance_min_usd: 5.0,
            dust_exit_usd: 5.0,
            agent_http_port: 0,
            ticks: Some(1),
        };
        evolve_shadow(&cfg);
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn loss_cap_danger_guards() {
        // NaN/negative ledger inputs never breach: NaN max_loss_pct ->
        // Some(false) (disabled arm); NaN ledger leg -> None (missing arm);
        // negative fees -> None. Mirrors position-loss-cap.ts fail-closed.
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.0), Some(0.0), Some(0.0), f64::NAN),
            Some(false)
        );
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(f64::NAN), Some(0.0), Some(0.0), 0.35),
            None
        );
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.0), Some(-1.0), Some(0.0), 0.35),
            None
        );
        // Exact 35% breach fires; one cent above holds.
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.0), Some(0.0), Some(0.0), 0.35),
            Some(true)
        );
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(650.01), Some(0.0), Some(0.0), 0.35),
            Some(false)
        );
    }

    #[test]
    fn il_dominance_guards() {
        // Mirrors program.ts:4285-4292 `isIlDominant` + pnl.ts:71-79 HODL:
        // X leg moves with price ratio, Y constant; null on entry<=0.
        // Live case: 250/250 @ entry 10, now 9 → hodl 475; cur 460 → il 15
        // > 0×2 + 5 floor → fires. Flat price → il 0 → holds.
        let hodl = hodl_value_usd(Some(250.0), Some(250.0), Some(10.0), Some(9.0));
        assert_eq!(hodl, Some(475.0));
        let il = hodl.map(|h| h - 460.0);
        assert_eq!(il_dominant(il, Some(0.0), 2.0, 5.0), Some(true));
        let flat = hodl_value_usd(Some(250.0), Some(250.0), Some(10.0), Some(10.0));
        let il_flat = flat.map(|h| h - 500.0);
        assert_eq!(il_dominant(il_flat, Some(0.0), 2.0, 5.0), Some(false));
        // Fees cushion: il 15 vs fees 10 × 2 = 20 → holds.
        assert_eq!(il_dominant(Some(15.0), Some(10.0), 2.0, 5.0), Some(false));
        // Below floor: il 4 > 0 but < 5 → holds.
        assert_eq!(il_dominant(Some(4.0), Some(0.0), 2.0, 5.0), Some(false));
        // Zero/negative IL → holds (profit or flat, not bleed).
        assert_eq!(il_dominant(Some(0.0), Some(0.0), 2.0, 5.0), Some(false));
        // Missing/non-finite legs → None (fail-open, never fires).
        assert_eq!(il_dominant(None, Some(0.0), 2.0, 5.0), None);
        assert_eq!(il_dominant(Some(15.0), Some(f64::NAN), 2.0, 5.0), None);
        // Live close 2026-09-20 (CTMV/SOL SsJMY5): OOR $6.65 IL vs $0 fees
        // fires at factor 2 / min $5 (the lane that named the 80th-wave gap).
        // Live realized -$4.40 = withdrawn $25.60 − deposit $30 (both legs).
        assert_eq!(il_dominant(Some(6.65), Some(0.0), 2.0, 5.0), Some(true));
        // Strict > on all three arms: exact-boundary holds, never fires.
        assert_eq!(il_dominant(Some(0.0), Some(0.0), 2.0, 5.0), Some(false)); // il>0
        assert_eq!(il_dominant(Some(10.0), Some(5.0), 2.0, 5.0), Some(false)); // il>fees×2
        assert_eq!(il_dominant(Some(5.0), Some(0.0), 2.0, 5.0), Some(false)); // il>min
        assert_eq!(
            hodl_value_usd(Some(250.0), Some(250.0), Some(0.0), Some(9.0)),
            None
        );
        assert_eq!(
            hodl_value_usd(None, Some(250.0), Some(10.0), Some(9.0)),
            None
        );
        // Parsers mirror validatedNumber fallbacks 2 / 5, fail-closed garbage.
        assert_eq!(config::parse_il_dominance_factor(None), Ok(2.0));
        assert_eq!(config::parse_il_dominance_min(None), Ok(5.0));
        assert!(config::parse_il_dominance_factor(Some("garbage")).is_err());
        assert!(config::parse_il_dominance_min(Some("-1")).is_err());
    }
    #[test]
    fn wallet_pubkey_and_rpc_url_guards() {
        // Absent / empty / whitespace -> walletless + public mainnet fallback
        // (TS hasWallet() false, PUBLIC_SOLANA_RPC_URL).
        assert_eq!(config::parse_wallet_pubkey(None), Ok(String::new()));
        assert_eq!(config::parse_wallet_pubkey(Some("")), Ok(String::new()));
        assert_eq!(config::parse_wallet_pubkey(Some("   ")), Ok(String::new()));
        // No key in this process env (CI never sets HELIUS_API_KEY) → public.
        assert_eq!(
            config::parse_solana_rpc_url(None),
            "https://api.mainnet-beta.solana.com"
        );
        assert_eq!(
            config::parse_solana_rpc_url(Some("  ")),
            "https://api.mainnet-beta.solana.com"
        );
        // TS `resolvePrimaryRpcUrl` twin via the pure helper (no env
        // mutation — race-free under the parallel harness): blank URL +
        // key → derived Helius URL; whitespace key → public fallback.
        assert_eq!(
            config::resolve_solana_rpc_url(None, Some("probe-key-123")),
            "https://mainnet.helius-rpc.com/?api-key=probe-key-123"
        );
        assert_eq!(
            config::resolve_solana_rpc_url(Some("  "), Some("   ")),
            "https://api.mainnet-beta.solana.com"
        );
        assert_eq!(
            config::resolve_solana_rpc_url(Some(" https://rpc.example/x "), Some("k")),
            "https://rpc.example/x"
        );
        assert_eq!(
            config::parse_solana_rpc_url(Some(" https://rpc.example/x ")),
            "https://rpc.example/x"
        );
        // Valid base58 32-byte addresses round-trip unchanged.
        for good in [
            "11111111111111111111111111111111", // System Program (32 zero bytes)
            "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", // random valid
            "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA", // Token Program
        ] {
            assert_eq!(
                config::parse_wallet_pubkey(Some(good)),
                Ok(good.to_string())
            );
        }
        // Rejections: bad alphabet (0/O/I/l), wrong decoded length, too short.
        for bad in [
            "0OIl",                                              // alphabet violations
            "abc",                                               // decodes to < 32 bytes
            "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWMextra", // too long
            "not a pubkey at all!",                              // spaces/punctuation
        ] {
            assert!(
                config::parse_wallet_pubkey(Some(bad)).is_err(),
                "{bad} must be rejected"
            );
        }
    }

    #[test]
    fn stop_loss_veto_guards() {
        // Mirrors checkStopLossGate exactly: `lossPct < -pct`, no disabled
        // arm (pct 0 vetoes any loss); None on missing/non-finite legs,
        // non-positive deposited, or non-finite pct.
        assert_eq!(stop_loss_veto(Some(1000.0), Some(840.0), 0.15), Some(true)); // -16% breaches
        assert_eq!(stop_loss_veto(Some(1000.0), Some(860.0), 0.15), Some(false)); // -14% holds
        assert_eq!(stop_loss_veto(Some(1000.0), Some(850.0), 0.15), Some(false)); // exact -15% holds (strict <)
        assert_eq!(stop_loss_veto(None, Some(840.0), 0.15), None);
        assert_eq!(stop_loss_veto(Some(1000.0), Some(f64::NAN), 0.15), None);
        assert_eq!(stop_loss_veto(Some(0.0), Some(840.0), 0.15), None);
        assert_eq!(stop_loss_veto(Some(1000.0), Some(840.0), 0.0), Some(true)); // pct 0 vetoes any loss
        assert_eq!(stop_loss_veto(Some(1000.0), Some(840.0), f64::NAN), None); // non-finite pct
    }

    #[test]
    fn drawdown_veto_guards() {
        // Mirrors checkDrawdownGate: non-finite portfolio → veto; <=0 →
        // free; else pnl<0 && |pnl|/portfolio > 0.1. Spot legs only;
        // missing legs skipped, non-finite legs → None, d<=0 skipped.
        assert_eq!(
            drawdown_veto(&[(Some(1000.0), Some(800.0))], 1000.0),
            Some(true)
        ); // -20% vetoes
        assert_eq!(
            drawdown_veto(&[(Some(1000.0), Some(950.0))], 1000.0),
            Some(false)
        ); // -5% holds
        assert_eq!(
            drawdown_veto(&[(Some(1000.0), Some(900.0))], 1000.0),
            Some(false)
        ); // exact -10% holds (strict >)
        assert_eq!(
            drawdown_veto(&[(Some(1000.0), Some(1100.0))], 1000.0),
            Some(false)
        ); // profit holds
        assert_eq!(drawdown_veto(&[], 1000.0), Some(false)); // empty book, pnl 0
        assert_eq!(drawdown_veto(&[(None, Some(800.0))], 1000.0), Some(false)); // missing skipped
        assert_eq!(
            drawdown_veto(&[(Some(0.0), Some(800.0))], 1000.0),
            Some(false)
        ); // d<=0 skipped
        assert_eq!(
            drawdown_veto(&[(Some(f64::NAN), Some(800.0))], 1000.0),
            None
        ); // non-finite leg
        assert_eq!(
            drawdown_veto(&[(Some(1000.0), Some(800.0))], f64::NAN),
            Some(true)
        ); // non-finite portfolio
        assert_eq!(
            drawdown_veto(&[(Some(1000.0), Some(800.0))], 0.0),
            Some(false)
        ); // non-positive portfolio
    }

    #[test]
    fn drawdown_portfolio_guards() {
        // A MEASURED zero-balance wallet (`Some(0.0)`) must not fall back to
        // the configured paper portfolio (a fabricated $10k denominator masks
        // a real drawdown and shrinks any measured one). `None` — failed
        // lamports read, or paper mode — is the only config-fallback case.
        assert_eq!(drawdown_portfolio_usd(Some(0.0), 984.46, 10_000.0), 984.46); // measured zero → open legs only
        assert_eq!(drawdown_portfolio_usd(Some(150.0), 0.0, 10_000.0), 150.0); // priced wallet-only value
        assert_eq!(
            drawdown_portfolio_usd(Some(150.0), 984.46, 10_000.0),
            1_134.46
        ); // wallet + open legs
        assert_eq!(drawdown_portfolio_usd(None, 984.46, 10_000.0), 10_000.0); // read failed → config

        // End-to-end: with Some(0.0) + a -20% book the veto MUST fire; under
        // the old lamport-mapping guard this read fell to the $10k config and
        // returned Some(false) — the regression this pins.
        assert_eq!(
            drawdown_veto(
                &[(Some(984.46), Some(787.57))],
                drawdown_portfolio_usd(Some(0.0), 787.57, 10_000.0)
            ),
            Some(true)
        );
        assert_eq!(
            drawdown_veto(
                &[(Some(984.46), Some(787.57))],
                drawdown_portfolio_usd(None, 787.57, 10_000.0)
            ),
            Some(false)
        );
    }

    #[test]
    fn wallet_total_usd_skips_unpriced_fail_closed() {
        // One Jupiter price map values native SOL + both programs' rows; an
        // unpriced asset contributes NOTHING and is reported (TS
        // readWalletSnapshot :2952-2980 — under-report, never a fallback price).
        use std::collections::HashMap;
        let mut prices = HashMap::new();
        prices.insert(rpc::SOL_MINT.to_string(), 150.0);
        prices.insert("MintA".to_string(), 2.0);
        let legacy = rpc::Holding {
            mint: "MintA".to_string(),
            amount_atomic: 1_500_000, // 1.5 tokens @ 6 decimals
            decimals: 6,
        };
        let next = rpc::Holding {
            mint: "MintB".to_string(),
            amount_atomic: 7,
            decimals: 0,
        };
        // 1 SOL × $150 + 1.5 MintA × $2 = $153; MintB unpriced → skipped.
        let (total, skipped) = wallet_total_usd(1_000_000_000, &[legacy, next], &prices);
        assert!((total - 153.0).abs() < 1e-9, "got {total}");
        assert_eq!(skipped, ["MintB".to_string()]);

        // Price outage (empty map): measured $0, every held asset reported —
        // the TS `catch → {}` outcome the tick warns once per mint.
        let empty = HashMap::new();
        let holding = rpc::Holding {
            mint: "MintA".to_string(),
            amount_atomic: 1,
            decimals: 0,
        };
        let (zero, skipped) = wallet_total_usd(1_000_000_000, &[holding], &empty);
        assert_eq!(zero, 0.0);
        assert_eq!(skipped, [rpc::SOL_MINT.to_string(), "MintA".to_string()]);

        // Empty wallet with no price call: measured zero, nothing skipped
        // (lamports == 0 must not demand a SOL price).
        assert_eq!(
            wallet_total_usd(0, &[], &prices),
            (0.0, Vec::<String>::new())
        );
    }

    #[test]
    fn jupiter_price_parse_guards() {
        // Live v3 shape (verified 2026-09-22): numeric `usdPrice` per mint.
        // String rows, non-positive numbers, and absent mints are ABSENT —
        // never parsed into a price (TS isNumberValue parity).
        let mints: Vec<String> = ["A", "B", "C", "D"].iter().map(|s| s.to_string()).collect();
        let v: serde_json::Value = serde_json::json!({
            "A": { "usdPrice": 1.25 },
            "B": { "usdPrice": "2.5" },
            "C": { "usdPrice": -3.0 },
            "data": { "D": { "price": 3.5 } }
        });
        let prices = rpc::parse_jupiter_prices(&v, &mints);
        assert_eq!(prices.len(), 2);
        assert_eq!(prices.get("A"), Some(&1.25)); // direct v3 field
        assert_eq!(prices.get("D"), Some(&3.5)); // nested v2-compat field
        assert!(!prices.contains_key("B")); // string → absent
        assert!(!prices.contains_key("C")); // non-positive → absent
                                            // Unrequested mint ignored; non-object payload → empty, no panic.
        assert_eq!(prices.len(), 2);
        let absent: Vec<String> = vec!["E".to_string()];
        assert!(rpc::parse_jupiter_prices(&serde_json::Value::Null, &absent).is_empty());
    }

    #[test]
    fn data_api_url_defaults_like_the_rpc_url() {
        assert_eq!(
            config::parse_data_api_url(None),
            datapi::DEFAULT_BASE_URL,
            "absent -> TS default"
        );
        assert_eq!(
            config::parse_data_api_url(Some("  ")),
            datapi::DEFAULT_BASE_URL
        );
        assert_eq!(
            config::parse_data_api_url(Some(" https://alt.example ")),
            "https://alt.example",
            "trimmed custom URL wins"
        );
    }

    #[test]
    fn gecko_parse_fixture_and_guards() {
        // Live-captured ZEC-SOL payload (2026-09-23): GT mixes JSON numbers
        // and numeric STRINGS — the parser accepts both (TS readFiniteNumber).
        // `pool_fee_percentage` is null for this CL pool (AGENTS live-verified
        // class), so fees use the binStep-modeled rate: volume × 0.0045
        // (0.0025 + 20/1e4).
        let v: serde_json::Value =
            serde_json::from_str(include_str!("gecko_zec_sol.json")).expect("fixture json");
        assert!(v["data"]["attributes"]["pool_fee_percentage"].is_null());
        let s = gecko::parse_pool_stats(&v, 0.0045).expect("fixture parses");
        assert!(s.tvl_usd > 0.0, "reserve required");
        assert!(s.volume_24h_usd > 0.0, "volume24 required");
        let expected_fees = s.volume_24h_usd * 0.0045;
        assert!(
            (s.fees_24h_usd - expected_fees).abs() < 1e-9,
            "modeled fee = volume × base rate"
        );
        assert!(s.current_price.is_some(), "base price parsed");

        // An explicit percent fee WINS over the modeled rate (TS
        // parseFeePercentageFraction: percent/100).
        let mut custom = v.clone();
        custom["data"]["attributes"]["pool_fee_percentage"] = serde_json::json!("0.5");
        let s2 = gecko::parse_pool_stats(&custom, 0.0045).expect("parsed");
        let expected2 = s2.volume_24h_usd * 0.005;
        assert!((s2.fees_24h_usd - expected2).abs() < 1e-9, "percent → /100");

        // Guards: null reserve → unavailable (TS get rejects), volume missing
        // or non-positive → unusable, shape drift → None.
        let mut no_reserve = v.clone();
        no_reserve["data"]["attributes"]["reserve_in_usd"] = serde_json::Value::Null;
        assert!(
            gecko::parse_pool_stats(&no_reserve, 0.0045).is_none(),
            "null reserve"
        );
        let mut zero_volume = v.clone();
        zero_volume["data"]["attributes"]["volume_usd"] = serde_json::json!({ "h24": "0" });
        assert!(
            gecko::parse_pool_stats(&zero_volume, 0.0045).is_none(),
            "zero volume"
        );
        assert!(
            gecko::parse_pool_stats(&serde_json::Value::Null, 0.0045).is_none(),
            "shape drift"
        );
    }

    #[test]
    fn gecko_reserve_slot_matches_ts_claim() {
        // TS claimGeckoRequestSlot (gecko-terminal-service.ts:182): wait to
        // the reserved slot (or now), then push one interval past max(now,slot).
        let now = std::time::Instant::now();
        // No slot yet → start now, next one interval out.
        let (start, next) = gecko::reserve_slot(None, now);
        assert_eq!(start, now);
        assert_eq!(next, now + Duration::from_millis(2_100));
        // Future slot → wait for it untouched.
        let future = now + Duration::from_millis(500);
        let (start2, next2) = gecko::reserve_slot(Some(future), now);
        assert_eq!(start2, future);
        assert_eq!(next2, future + Duration::from_millis(2_100));
        // Stale (past) slot → restart from now, never sleep backwards.
        let past = now - Duration::from_millis(9_000);
        let (start3, next3) = gecko::reserve_slot(Some(past), now);
        assert_eq!(start3, now);
        assert_eq!(next3, now + Duration::from_millis(2_100));
    }

    #[test]
    fn gecko_config_defaults_like_ts() {
        assert_eq!(
            config::parse_gecko_base_url(None),
            gecko::DEFAULT_BASE_URL,
            "absent -> TS default"
        );
        assert_eq!(
            config::parse_gecko_base_url(Some("  ")),
            gecko::DEFAULT_BASE_URL
        );
        assert_eq!(
            config::parse_gecko_base_url(Some(" https://alt.example/v2/ ")),
            "https://alt.example/v2/",
            "trimmed custom URL wins"
        );
        // Default-ON tier (TS `GECKO_TERMINAL_ENABLED !== false`).
        assert!(config::parse_gecko_enabled(None));
        assert!(config::parse_gecko_enabled(Some("garbage")));
        assert!(!config::parse_gecko_enabled(Some("false")));
        assert!(!config::parse_gecko_enabled(Some("0")));
        assert!(!config::parse_gecko_enabled(Some("NO")));
    }

    #[test]
    fn gecko_entry_feeds_legs_but_never_known() {
        // THE wave-98 semantic split: a geckoterminal overlay entry carries
        // the gas/shape legs but `measured=false`, so `known` (datapi-only
        // in TS — feeIlRatioKnown/accrual) stays FALSE. Absent entry →
        // every leg None, known false.
        let path =
            std::env::temp_dir().join(format!("prismd-gecko-entry-test-{}.db", std::process::id()));
        make_shadow_test_db(&path);
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64;
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, position_pubkey) VALUES ('pos-geo', 'poolGeo', ?1, NULL, NULL)",
                [now],
            )
            .unwrap();
            drop(conn);
        }
        let path_str = path.to_str().unwrap().to_string();
        let gecko_stats = gecko::GeckoStats {
            tvl_usd: 111_000.0,
            volume_24h_usd: 5_000.0,
            fees_24h_usd: 22.5,
            current_price: Some(1.5),
        };
        let stats: std::collections::HashMap<String, PoolStatEntry> = [(
            "poolGeo".to_string(),
            PoolStatEntry::from_gecko(gecko_stats, Some(64)),
        )]
        .into_iter()
        .collect();
        let shadows = fee_il_shadows_capped(
            &path_str,
            0,
            &std::collections::HashMap::new(),
            10,
            12,
            &stats,
            &std::collections::HashMap::new(),
            600_000,
        );
        let _ = std::fs::remove_file(&path);
        assert_eq!(shadows.len(), 1);
        let s = &shadows[0];
        assert!(!s.known, "gecko NEVER sets the datapi-only flag");
        assert_eq!(s.pool_tvl_usd, Some(111_000.0), "legs survive the overlay");
        assert_eq!(s.pool_fees_24h_usd, Some(22.5));
        assert_eq!(s.pool_bin_step, Some(64), "chain bin_step");
        assert_eq!(s.pool_current_price, Some(1.5));
    }

    #[test]
    fn pool_history_snapshots_window_ta() {
        // Builder TA window reads 35 newest `pool_snapshots.current_price`
        // DESC — TS's own rows (`readTaCloses` source). Direct inserts pin
        // the window; the `write_pool_history` writer half below stays
        // covered for the flag-gated twin/compare path.
        let path = std::env::temp_dir().join(format!(
            "prismd-pool-history-test-{}.db",
            std::process::id()
        ));
        make_shadow_test_db(&path);
        let path_str = path.to_str().unwrap().to_string();
        {
            let conn = rusqlite::Connection::open(&path).unwrap();
            // `make_shadow_test_db` already creates `pool_snapshots`;
            // add the price column (TS migration v4 shape) for this test.
            conn.execute_batch(
                "ALTER TABLE pool_snapshots ADD COLUMN current_price REAL NOT NULL DEFAULT 0.0;",
            )
            .unwrap();
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_millis() as i64;
            conn.execute(
                "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, position_pubkey) VALUES ('pos-ta', 'poolTA', ?1, NULL, NULL)",
                [now],
            )
            .unwrap();
            // 40 ascending prices, 60s apart → the window keeps the newest
            // 35 DESC (cutoff = now − max(1h, 70 intervals) keeps all 40).
            for (i, price) in (10..50).enumerate() {
                conn.execute(
                    "INSERT INTO pool_snapshots (pool_address, timestamp, stats_source, current_price) VALUES ('poolTA', ?1, 'datapi', ?2)",
                    rusqlite::params![now - 39 * 60_000 + (i as i64) * 60_000, price as f64],
                )
                .unwrap();
            }
            // Same shape, heuristic source → never votes (TS drops it); and a
            // stale row outside the window → aged out like `taWindowMs`.
            conn.execute(
                "INSERT INTO pool_snapshots (pool_address, timestamp, stats_source, current_price) VALUES ('poolTA', ?1, 'heuristic', 999.0)",
                [now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO pool_snapshots (pool_address, timestamp, stats_source, current_price) VALUES ('poolTA', ?1, 'datapi', 0.01)",
                [now - 4_200_000],
            )
            .unwrap();
            drop(conn);
        }
        let shadows = fee_il_shadows_capped(
            &path_str,
            0,
            &std::collections::HashMap::new(),
            10,
            12,
            &std::collections::HashMap::new(),
            &std::collections::HashMap::new(),
            600_000,
        );
        let _ = std::fs::remove_file(&path);
        assert_eq!(shadows.len(), 1);
        let ta = shadows[0]
            .ta_closes_newest_first
            .clone()
            .expect("35 closes");
        assert_eq!(ta.len(), 35, "window caps at 35");
        assert_eq!(ta.first(), Some(&49.0), "newest first");
        assert_eq!(ta.last(), Some(&15.0), "35 newest = 49..=15");

        // The writer itself: create + append + RETENTION semantics (two
        // calls → rows accumulate, values round-trip; an ancient row is
        // swept by the second call's prune — bounded mirror of TS
        // SNAPSHOT_RETENTION_DAYS).
        let wpath = std::env::temp_dir().join(format!(
            "prismd-pool-history-writer-{}.db",
            std::process::id()
        ));
        let wstr = wpath.to_str().unwrap().to_string();
        write_pool_history(
            &wstr,
            &[("poolA".to_string(), 1.5), ("poolB".to_string(), 2.5)],
            14,
        );
        {
            let conn = rusqlite::Connection::open(&wpath).unwrap();
            conn.execute(
                "INSERT INTO prismd_pool_history (pool_address, timestamp, current_price) VALUES ('poolA', 1, 9.9)",
                [],
            )
            .unwrap();
            drop(conn);
        }
        write_pool_history(&wstr, &[("poolA".to_string(), 3.5)], 14);
        {
            let conn = rusqlite::Connection::open(&wpath).unwrap();
            let total: i64 = conn
                .query_row("SELECT COUNT(*) FROM prismd_pool_history", [], |r| r.get(0))
                .unwrap();
            let pool_a: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM prismd_pool_history WHERE pool_address = 'poolA'",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let ancient: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM prismd_pool_history WHERE current_price = 9.9",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            let last: f64 = conn
                .query_row(
                    "SELECT current_price FROM prismd_pool_history WHERE pool_address = 'poolA' ORDER BY id DESC LIMIT 1",
                    [],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(total, 3, "appends, never replaces");
            assert_eq!(pool_a, 2, "per-pool rows accumulate");
            assert_eq!(ancient, 0, "retention swept the pre-cutoff row");
            assert_eq!(last, 3.5, "value round-trips");

            // Absurd retention must DEGRADE TO PRUNE-NOTHING, never
            // DELETE-ALL: the sweep saturates (`now − days·86_400_000` →
            // i64::MIN), so `timestamp < cutoff` matches no row. A
            // wrapping/wrong cutoff would wipe everything and fail HERE.
            write_pool_history(&wstr, &[("poolC".to_string(), 4.5)], i64::MAX);
            let total_after: i64 = conn
                .query_row("SELECT COUNT(*) FROM prismd_pool_history", [], |r| r.get(0))
                .unwrap();
            assert_eq!(total_after, 4, "oversized retention pruned nothing");
        }
        let _ = std::fs::remove_file(&wpath);
    }

    #[test]
    fn estimate_daily_il_and_fee_ratio_vectors() {
        // Ported TS vectors (bench/metrics-data-path.test.ts) with reference
        // values captured FROM THE TS ENGINE itself via bun (2026-09-23) —
        // the host must land on the same doubles for the same inputs.
        // Concentrated fixture: 41 bins (active±20), liquidity at |d| <= 1
        // (1e9 each), binStep 10 — TS makeConcentratedBinArray.
        let concentrated: Vec<rpc::BinSlot> = (0..=40)
            .filter_map(|i| {
                let bin_id: i64 = 4980 + i;
                let d = (bin_id - 5000).abs();
                (d <= 1).then_some(rpc::BinSlot {
                    bin_id,
                    reserve_x: 0,
                    reserve_y: 0,
                    liquidity_supply: 1_000_000_000,
                })
            })
            .collect();
        let conc = concentration_multiplier(&concentrated, 5000);
        let t: i64 = 1_800_000_000_000;
        let mk_drift = || {
            Some(PriceDrift {
                previous_price: 150.0,
                previous_timestamp_ms: t - 600_000,
            })
        };

        // (i) low-fee / high-drift < 1.2 floor (TS: not-999 + below-min).
        let low = compute_fee_il_ratio(100_000.0, 50.0, 154.5, t, 10, conc, mk_drift());
        assert!(low < 1.2, "low={low}");
        assert!((low - 0.003_179_533_169_528_944).abs() < 1e-12, "low={low}");
        // (ii) calm fees+small drift beats wild (TS engine exact):
        let calm = compute_fee_il_ratio(100_000.0, 500.0, 150.3, t, 10, conc, mk_drift());
        let wild = compute_fee_il_ratio(100_000.0, 50.0, 157.5, t, 10, conc, mk_drift());
        assert!((calm - 6.958_338_543_726_566).abs() < 1e-12, "calm={calm}");
        assert!(
            (wild - 0.001_167_187_474_173_445).abs() < 1e-15,
            "wild={wild}"
        );
        assert!(calm > wild, "high fees + low drift outranks the reverse");
        // (iv) 24h anchored: calm day > 1.8, crash day < 1.2 (TS engine exact).
        let calm24 = compute_fee_il_ratio(
            100_000.0,
            800.0,
            125.0,
            86_400_000,
            10,
            conc,
            Some(PriceDrift {
                previous_price: 122.5,
                previous_timestamp_ms: 0,
            }),
        );
        let crash24 = compute_fee_il_ratio(
            100_000.0,
            800.0,
            159.25,
            86_400_000,
            10,
            conc,
            Some(PriceDrift {
                previous_price: 122.5,
                previous_timestamp_ms: 0,
            }),
        );
        assert!(
            (calm24 - 15.681_199_989_832_617).abs() < 1e-12,
            "calm24={calm24}"
        );
        assert!(
            (crash24 - 0.093_642_728_492_944_33).abs() < 1e-15,
            "crash24={crash24}"
        );
        // No drift at all → binStep proxy path (TS ii-b: binStep changes the ratio).
        let proxy_narrow = compute_fee_il_ratio(100_000.0, 100.0, 150.0, t, 10, conc, None);
        let proxy_wide = compute_fee_il_ratio(100_000.0, 100.0, 150.0, t, 100, conc, None);
        assert_ne!(proxy_narrow, proxy_wide, "proxy varies with binStep");
        // Unknown reserves (TS reservesKnown=false → concentration 1).
        assert_eq!(concentration_multiplier(&[], 5000), 1.0, "unknown → 1");
        // tvl 0 → 0; NO price move (IL fraction exactly 0) + fees → MAX —
        // the `il <= 0` arm, the only route to it (proxy IL is always > 0);
        // proxy-path IL with no fees → 0.
        assert_eq!(
            compute_fee_il_ratio(0.0, 500.0, 150.0, t, 10, conc, None),
            0.0,
            "tvl 0 → 0"
        );
        let no_move = compute_fee_il_ratio(
            100_000.0,
            500.0,
            150.0,
            t,
            10,
            conc,
            Some(PriceDrift {
                previous_price: 150.0,
                previous_timestamp_ms: t - 600_000,
            }),
        );
        assert_eq!(
            no_move, MAX_FEE_IL_RATIO,
            "zero price move + fees → MAX (the il <= 0 arm)"
        );
        let no_move_no_fees = compute_fee_il_ratio(
            100_000.0,
            0.0,
            150.0,
            t,
            10,
            conc,
            Some(PriceDrift {
                previous_price: 150.0,
                previous_timestamp_ms: t - 600_000,
            }),
        );
        assert_eq!(
            no_move_no_fees, 0.0,
            "zero price move + no fees → 0 (the il <= 0, fees <= 0 arm)"
        );
        assert_eq!(
            compute_fee_il_ratio(100_000.0, 0.0, 150.0, t, 10, conc, None),
            0.0,
            "proxy-path IL with no fees → 0"
        );
    }

    #[test]
    fn parse_bin_array_fixture_and_guards() {
        // Real ZEC-SOL BinArray captured 2026-09-23 via the SDK's own
        // lb_pair memcmp filter: index 35 → range [2450, 2519] contains the
        // active bin 2461; 70/70 bins hold liquidity; disc exact.
        let raw = include_bytes!("binarray_8eyb.bin");
        let (index, slots) = rpc::parse_bin_array(raw).expect("fixture parses");
        assert_eq!(index, 35, "index → lower = index × 70 = 2450");
        assert_eq!(slots.len(), 70, "full BIN_ARRAY_SIZE slots");
        assert_eq!(
            slots[0].bin_id, 2450,
            "lower + 0 (SDK getBinIdIndexInBinArray inverse)"
        );
        assert_eq!(slots[69].bin_id, 2519, "lower + 69");
        assert!(
            slots.iter().all(|s| s.liquidity_supply > 0),
            "70/70 liquid on the live capture"
        );
        // SIZE cross-check (advisory): the ACCOUNT-derived slot count equals
        // the SDK CONSTANTS MAX_BIN_PER_ARRAY — the account is the truth,
        // the constant only cross-pins it.
        assert_eq!(
            (raw.len() - 56) / 144,
            rpc::BIN_ARRAY_SIZE as usize,
            "CONSTANTS cross-check"
        );
        // Containment (the picker's test): 2461 ∈ [2450, 2519]; the neighbor
        // array index 15 → [1050, 1119] does not contain it; and SIGNED index
        // math mirrors the JS BN floor semantics — index −1 covers −70..−1
        // (pure comparison, no division anywhere, so no truncation hazard).
        assert!(
            rpc::bin_array_contains(index, 2461, slots.len() as i64),
            "captured array (index 35) holds the active bin"
        );
        assert!(
            !rpc::bin_array_contains(15, 2461, rpc::BIN_ARRAY_SIZE),
            "neighbor array [1050, 1119] does not contain 2461"
        );
        assert!(
            rpc::bin_array_contains(-1, -1, 70),
            "negative: −1 ∈ [−70, −1] (JS floor semantics)"
        );
        assert!(
            !rpc::bin_array_contains(-1, 0, 70),
            "negative: 0 ∉ [−70, −1]"
        );
        assert!(
            !rpc::bin_array_contains(0, -1, 70),
            "negative: −1 ∉ [0, 69]"
        );
        // Synthetic NEGATIVE index through the full parser: a complete
        // 70-slot account at index −1 floors bin ids exactly like the JS BN
        // math (first bin −70), proving the signed id stride end-to-end.
        let mut neg = vec![0u8; 56 + 70 * 144];
        neg[..8].copy_from_slice(&rpc::BIN_ARRAY_DISCRIMINATOR);
        neg[8..16].copy_from_slice(&(-1i64).to_le_bytes());
        let (nidx, nslots) = rpc::parse_bin_array(&neg).expect("negative parses");
        assert_eq!(nidx, -1);
        assert_eq!(nslots.len(), 70);
        assert_eq!(nslots[0].bin_id, -70, "index −1 × 70 + 0");
        assert_eq!(nslots[69].bin_id, -1, "index −1 × 70 + 69");
        // Guards: wrong discriminator, short buffer, overflow-safe ids.
        let mut bad = raw.to_vec();
        bad[0] ^= 0xff;
        assert!(
            rpc::parse_bin_array(&bad).is_err(),
            "discriminator mismatch"
        );
        assert!(rpc::parse_bin_array(&raw[..10]).is_err(), "short buffer");
        // Real-pool concentration: deep 70-bin liquidity sits near the
        // reference width → multiplier in (1, 10], TS-engine ratio caps at 20
        // for both the drift and proxy arms (cross-checked via bun).
        let real_conc = concentration_multiplier(&slots, 2461);
        assert!(
            real_conc > 1.0 && real_conc <= 10.0,
            "real_conc={real_conc}"
        );
        let t: i64 = 1_800_000_000_000;
        let ratio_drift = compute_fee_il_ratio(
            281889.5393,
            2_164.232_204_510_240_5,
            1_606.797_106_8,
            t,
            20,
            real_conc,
            Some(PriceDrift {
                previous_price: 1_590.0,
                previous_timestamp_ms: t - 86_400_000,
            }),
        );
        assert_eq!(ratio_drift, MAX_FEE_IL_RATIO, "TS engine pins 20 (capped)");
        let ratio_proxy = compute_fee_il_ratio(
            281889.5393,
            2_164.232_204_510_240_5,
            1_606.797_106_8,
            t,
            20,
            real_conc,
            None,
        );
        assert_eq!(ratio_proxy, MAX_FEE_IL_RATIO, "proxy arm also caps at 20");
    }

    #[test]
    fn snapshot_price_drift_anchor_vectors() {
        // Ported TS vectors (bench/scan-set.test.ts): anchor = OLDEST row,
        // None on cold start AND when span < 1h (jitter guard).
        let rows: Vec<(f64, i64)> = vec![
            (100.0, 1_000),
            (101.0, 2_000),
            (102.0, 3_000 + MIN_FEE_WINDOW_SPAN_MS),
        ];
        let drift = snapshot_price_drift(&rows).expect("window spans the floor");
        assert_eq!(drift, (100.0, 1_000), "oldest in-window row anchors");
        assert_eq!(
            snapshot_price_drift(&[]),
            None,
            "cold start → binStep proxy"
        );
        assert_eq!(
            snapshot_price_drift(&[(100.0, 1_000), (101.0, 2_000)]),
            None,
            "span < 1h → jitter guard → proxy"
        );
    }

    #[test]
    fn push_bin_history_cap_evicts_oldest() {
        // TS pushBinHistory (program.ts:5973-5976): chronological append,
        // evict beyond cap — the cap that used to live in the SQL LIMIT.
        let mut ring = Vec::new();
        for id in [100, 90, 80, 70, 60] {
            push_bin_history(&mut ring, id, 3);
        }
        assert_eq!(
            ring,
            vec![80, 70, 60],
            "cap=3 keeps the 3 newest, oldest-first"
        );
        let mut cold = Vec::new();
        push_bin_history(&mut cold, 7, 3);
        assert_eq!(
            cold,
            vec![7],
            "first sample lands; drift stays None until a second"
        );
    }

    #[test]
    fn parse_lb_pair_guards_and_fixture() {
        // Real ZEC-SOL `LbPair` account captured 2026-09-22 — active_id
        // matched the TS SDK's `DLMM.getActiveBin().binId` EXACTLY in the
        // same run (raw@76 == SDK binId == 2463; this file froze at 2461)
        // and bin_step 20 matches the Data API's `pool_config.bin_step`
        // (two independent sources, same value).
        let fixture = include_bytes!("lbpair_8eyb.bin");
        assert_eq!(
            rpc::parse_lb_pair(fixture).expect("fixture parses"),
            (2461, 20),
            "fixture (active_id, bin_step) — offsets 76/80"
        );
        // Synthetic: discriminator + NEGATIVE i32 id + a distinct u16 step.
        let mut raw = vec![0u8; rpc::BIN_STEP_OFFSET + 2];
        raw[..8].copy_from_slice(&rpc::LB_PAIR_DISCRIMINATOR);
        raw[rpc::ACTIVE_ID_OFFSET..][..4].copy_from_slice(&(-7i32).to_le_bytes());
        raw[rpc::BIN_STEP_OFFSET..][..2].copy_from_slice(&250u16.to_le_bytes());
        assert_eq!(rpc::parse_lb_pair(&raw).unwrap(), (-7, 250));
        // Guards: wrong discriminator and a short buffer both fail closed.
        let mut bad = raw.clone();
        bad[0] ^= 0xff;
        assert!(rpc::parse_lb_pair(&bad).is_err(), "discriminator mismatch");
        assert!(
            rpc::parse_lb_pair(&fixture[..rpc::BIN_STEP_OFFSET + 1]).is_err(),
            "short buffer"
        );
    }

    #[test]
    fn loss_cap_tighter_is_monotone_superset() {
        // Halving the cap can only add danger flags, never remove: tighter
        // is a monotone superset of live on every ledger point. Pure fn,
        // no Lean kernels, no DB.
        let legs = [
            (Some(1000.0), Some(650.0), Some(0.0), Some(0.0)),
            (Some(1000.0), Some(700.0), Some(0.0), Some(0.0)),
            (Some(1000.0), Some(950.0), Some(60.0), Some(0.0)),
            (Some(1000.0), Some(990.0), Some(0.0), Some(0.0)),
        ];
        for (d, c, f, r) in legs {
            let live = loss_cap_danger(d, c, f, r, 0.35);
            let tight = loss_cap_danger(d, c, f, r, 0.175);
            match (live, tight) {
                (Some(true), v) => {
                    assert_eq!(v, Some(true), "live breach must stay breached tighter")
                }
                (Some(false), Some(false)) | (Some(false), Some(true)) | (None, None) => {}
                (a, b) => panic!("non-monotone: live={a:?} tighter={b:?}"),
            }
        }
        // Disabled live cap stays disabled-holder: tighter of a disabled
        // (<=0) live pct is still computed independently — here 0.0 live
        // disables, tighter 0.0 also disables.
        assert_eq!(
            loss_cap_danger(Some(1000.0), Some(0.0), Some(0.0), Some(0.0), 0.0),
            Some(false)
        );
    }

    #[test]
    fn signal_lift_edges() {
        // Empty -> None; one-sided (winners-only / losers-only) -> None;
        // non-finite signal or pnl -> None. Mirrors computeSignalLift guards.
        assert_eq!(signal_lift(&[]), None);
        assert_eq!(signal_lift(&[(5.0, 10.0), (4.0, 5.0)]), None);
        assert_eq!(signal_lift(&[(0.5, -4.0), (0.4, -2.0)]), None);
        assert_eq!(signal_lift(&[(f64::NAN, 1.0), (0.5, -1.0)]), None);
        assert_eq!(signal_lift(&[(1.0, f64::INFINITY), (0.5, -1.0)]), None);
        // Zero-spread (winners == losers mean) lifts 0, not None.
        assert_eq!(signal_lift(&[(1.0, 2.0), (1.0, -2.0)]), Some(0.0));
    }

    #[test]
    fn drift_shadow_reads_bin_ring() {
        // Wave 95: drift derives from the chain-fed ring (chrono), NOT
        // persisted snapshots. Full ring [100, 90, 80, 70] → 70-100 = -30;
        // a cap-2 ring [90, 80] → 80-90 = -10 (the cap itself now applies
        // at push — push_bin_history_cap_evicts_oldest pins that).
        let path =
            std::env::temp_dir().join(format!("prismd-drift-cap-test-{}.db", std::process::id()));
        let conn = rusqlite::Connection::open(&path).expect("open scratch db");
        conn.execute_batch(
            "CREATE TABLE positions (position_id TEXT, pool_address TEXT, timestamp INTEGER, closed_at INTEGER, position_pubkey TEXT, deposited_usd REAL, current_value_usd REAL, cumulative_fees_claimed_usd REAL, cumulative_rewards_claimed_usd REAL, active_bin_id INTEGER, lower_bin_id INTEGER, upper_bin_id INTEGER, last_rebalance_at INTEGER, oor_cycle_count INTEGER, paper_exited_at INTEGER, close_pending_verification_at INTEGER);
             CREATE TABLE signal_snapshots (pool_address TEXT, timestamp INTEGER, fee_il_ratio REAL);",
        )
        .expect("create scratch schema");
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as i64;
        conn.execute(
            "INSERT INTO positions (position_id, pool_address, timestamp, closed_at, position_pubkey) VALUES ('pos-cap', 'poolCap', ?1, NULL, NULL)",
            [now],
        )
        .unwrap();
        drop(conn);
        let path_str = path.to_str().unwrap().to_string();
        let full: std::collections::HashMap<String, Vec<i64>> =
            [("poolCap".to_string(), vec![100, 90, 80, 70])]
                .into_iter()
                .collect();
        let uncapped = fee_il_shadows_capped(
            &path_str,
            0,
            &full,
            10,
            12,
            &std::collections::HashMap::new(),
            &std::collections::HashMap::new(),
            600_000,
        );
        assert_eq!(
            uncapped[0].net_drift_bins,
            Some(-30.0),
            "full ring sees all 4"
        );
        let sliced: std::collections::HashMap<String, Vec<i64>> =
            [("poolCap".to_string(), vec![90, 80])]
                .into_iter()
                .collect();
        let capped = fee_il_shadows_capped(
            &path_str,
            0,
            &sliced,
            10,
            12,
            &std::collections::HashMap::new(),
            &std::collections::HashMap::new(),
            600_000,
        );
        assert_eq!(
            capped[0].net_drift_bins,
            Some(-10.0),
            "cap-2 ring sees 2 newest only"
        );
        let _ = std::fs::remove_file(&path);
    }
    #[test]
    fn rebalance_range_invalid_guards() {
        // Mirrors checkRebalanceRangeGate width arm (risk-service.ts:264-277):
        // upper<=lower invalid, width>max invalid, boundary holds, missing None.
        assert_eq!(rebalance_range_invalid(Some(10), Some(10), 200), Some(true));
        assert_eq!(rebalance_range_invalid(Some(20), Some(10), 200), Some(true));
        assert_eq!(rebalance_range_invalid(Some(0), Some(201), 200), Some(true));
        assert_eq!(
            rebalance_range_invalid(Some(0), Some(200), 200),
            Some(false)
        );
        assert_eq!(rebalance_range_invalid(Some(0), Some(50), 200), Some(false));
        assert_eq!(rebalance_range_invalid(None, Some(50), 200), None);
        assert_eq!(
            config::parse_max_rebalance_range_bins(Some("0")),
            Err("MAX_REBALANCE_RANGE_BINS=0 outside [1, 200]".to_string())
        );
        assert_eq!(config::parse_max_rebalance_range_bins(None), Ok(200));
    }
    #[test]
    fn gas_rebalance_justified_guards() {
        // Mirrors evaluateGasGate (risk-service.ts:721-769): justified iff
        // gas <= fees*days; non-finite/unknown -> None; non-positive gas or
        // fees -> Some(false) (refuse). Share helper: capped 100%, 0 on junk.
        assert_eq!(
            gas_rebalance_justified(Some(1.5), Some(10.0), 3.0),
            Some(true)
        );
        assert_eq!(
            gas_rebalance_justified(Some(1.5), Some(0.4), 3.0),
            Some(false)
        );
        assert_eq!(
            gas_rebalance_justified(Some(0.0), Some(10.0), 3.0),
            Some(false)
        );
        assert_eq!(
            gas_rebalance_justified(Some(1.5), Some(0.0), 3.0),
            Some(false)
        );
        assert_eq!(gas_rebalance_justified(None, Some(10.0), 3.0), None);
        assert_eq!(gas_rebalance_justified(Some(1.5), None, 3.0), None);
        assert_eq!(
            gas_rebalance_justified(Some(f64::NAN), Some(10.0), 3.0),
            None
        );
        assert_eq!(position_share_pct(1000.0, 500.0), 0.5);
        assert_eq!(position_share_pct(1000.0, 2000.0), 1.0);
        assert_eq!(position_share_pct(0.0, 500.0), 0.0);
        assert_eq!(position_share_pct(1000.0, -5.0), 0.0);
        assert_eq!(position_share_pct(f64::NAN, 500.0), 0.0);
        assert_eq!(config::parse_rebalance_gas_cost_sol(None), Ok(0.00003));
        assert_eq!(config::parse_sol_price_usd(None), Ok(150.0));
        assert_eq!(config::parse_gas_aware_min_days(None), Ok(3.0));
        assert_eq!(
            config::parse_sol_price_usd(Some("20000")),
            Err("SOL_PRICE_USD=20000 outside [0, 10000]".to_string())
        );
    }
    #[test]
    fn recovery_hold_guards() {
        // Mirrors estimateRecoveryProbability + shouldHoldForRecovery
        // (strategy-service.ts:678-706): <2 bins → 0.5; flat → drift<=0?1:0;
        // else mean|Δ|/(mean|Δ|+drift) pinned [0,1], hold iff >= threshold.
        assert_eq!(recovery_probability(&[100], 5.0), Some(0.5));
        assert_eq!(recovery_probability(&[100, 100, 100], 5.0), Some(0.0));
        assert_eq!(recovery_probability(&[100, 100, 100], 0.0), Some(1.0));
        assert_eq!(
            recovery_probability(&[100, 110, 100, 110], 5.0),
            Some(10.0 / 15.0)
        );
        assert_eq!(recovery_probability(&[100, 110], f64::NAN), None);
        assert_eq!(recovery_hold(&[100], 5.0, 0.6), Some(false));
        assert_eq!(recovery_hold(&[100, 110, 100, 110], 5.0, 0.6), Some(true));
        assert_eq!(recovery_hold(&[100, 110, 100, 110], 5.0, 0.7), Some(false));
        assert_eq!(recovery_hold(&[100], 5.0, f64::NAN), None);
        assert_eq!(config::parse_oor_recovery_hold(None), Ok(0.6));
        assert_eq!(config::parse_oor_recovery_force(None), Ok(0.2));
        assert_eq!(
            config::parse_oor_recovery_hold(Some("x")),
            Err("OOR_RECOVERY_HOLD_THRESHOLD=\"x\" is not a number".to_string())
        );
    }
    #[test]
    fn interval_paper_guards() {
        // Mirrors capital-gate min-interval arm (risk-service.ts:665-673):
        // grace bypasses; else now-last >= min cools; missing clock → None.
        // F6 (risk-service.ts:950-982): paper → pass; days>=min → pass;
        // !enforce → warn-pass (Some(true)); else Some(false).
        assert_eq!(
            rebalance_interval_cooled(Some(1000), Some(0), 500, false),
            Some(true)
        );
        assert_eq!(
            rebalance_interval_cooled(Some(1000), Some(800), 500, false),
            Some(false)
        );
        assert_eq!(
            rebalance_interval_cooled(Some(1000), Some(800), 500, true),
            Some(true)
        );
        assert_eq!(rebalance_interval_cooled(None, Some(0), 500, false), None);
        assert_eq!(paper_validation_pass(true, None, 7.0, true), Some(true));
        assert_eq!(
            paper_validation_pass(false, Some(7.0), 7.0, true),
            Some(true)
        );
        assert_eq!(
            paper_validation_pass(false, Some(1.0), 7.0, false),
            Some(true)
        );
        assert_eq!(
            paper_validation_pass(false, Some(1.0), 7.0, true),
            Some(false)
        );
        assert_eq!(paper_validation_pass(false, None, 7.0, true), None);
        assert_eq!(
            paper_validation_pass(false, Some(f64::NAN), 7.0, true),
            None
        );
        assert_eq!(
            config::parse_min_rebalance_interval_ms(None),
            Ok(86_400_000)
        );
        assert_eq!(config::parse_oor_grace_period_cycles(None), Ok(3));
        assert_eq!(config::parse_paper_validation_min_days(None), Ok(7.0));
        assert_eq!(
            config::parse_min_rebalance_interval_ms(Some("-1")),
            Err("MIN_REBALANCE_INTERVAL_MS=-1 below min 0".to_string())
        );
    }
    #[test]
    fn pool_cooldown_free_guards() {
        // Mirrors checkEnterCooldownGate (program.ts:11870-11906): no row is
        // handled at the tick (absent = free, not counted); here: now>=until
        // → free, now<until → hold; missing clock → None (never flags).
        assert_eq!(pool_cooldown_free(Some(1000), Some(1000),), Some(true));
        assert_eq!(pool_cooldown_free(Some(2000), Some(1000),), Some(false));
        assert_eq!(pool_cooldown_free(Some(1000), None), None);
        assert_eq!(pool_cooldown_free(None, Some(1000)), None);
    }
    #[test]
    fn compound_approved_guards() {
        // Mirrors evaluateCompoundGate (risk-service.ts:793-838): net clears
        // min+buffer+gas → approve; net<=0 / savings<=0 → refuse; non-finite
        // / unknown → None. PARKED: no tick call (needs per-claim net leg).
        assert_eq!(compound_approved(Some(2.0), 0.5, 0.05, 1.5), Some(false));
        assert_eq!(compound_approved(Some(5.0), 0.5, 0.05, 1.5), Some(true));
        assert_eq!(compound_approved(Some(0.0), 0.5, 0.05, 1.5), Some(false));
        assert_eq!(compound_approved(Some(-1.0), 0.5, 0.05, 1.5), Some(false));
        assert_eq!(compound_approved(None, 0.5, 0.05, 1.5), None);
        assert_eq!(compound_approved(Some(f64::NAN), 0.5, 0.05, 1.5), None);
        assert_eq!(compound_approved(Some(5.0), f64::NAN, 0.05, 1.5), None);
        assert_eq!(config::parse_min_compound_fees_usd(None), Ok(0.5));
        assert_eq!(config::parse_compound_gas_buffer_usd(None), Ok(0.05));
        assert_eq!(
            config::parse_min_compound_fees_usd(Some("-1")),
            Err("MIN_COMPOUND_FEES_USD=-1 must be finite and >= 0".to_string())
        );
    }
    #[test]
    fn vol_exit_and_stddev_guards() {
        // Mirrors decidePhase2Exit vol arm (program.ts:11364-11398) +
        // computeBinVolatilityStddev (strategy-service.ts:299-305): EXIT iff
        // high-vol AND drifted AND cooled; runner exempt; unknown → None.
        assert_eq!(bin_volatility_stddev(&[]), 0.0);
        assert_eq!(bin_volatility_stddev(&[100]), 0.0);
        assert_eq!(bin_volatility_stddev(&[90, 100]), 50.0_f64.sqrt());
        assert_eq!(
            vol_exit_fires(false, Some(5.0), 5.0, Some(0.7), Some(true), false),
            Some(true)
        );
        assert_eq!(
            vol_exit_fires(false, Some(4.9), 5.0, Some(0.7), Some(true), false),
            Some(false)
        );
        assert_eq!(
            vol_exit_fires(true, Some(9.0), 5.0, Some(0.9), Some(true), false),
            Some(false)
        );
        assert_eq!(
            vol_exit_fires(false, Some(9.0), 5.0, Some(0.6), Some(true), false),
            Some(false)
        );
        assert_eq!(
            vol_exit_fires(false, Some(9.0), 5.0, Some(0.7), Some(false), false),
            Some(false)
        );
        assert_eq!(
            vol_exit_fires(false, Some(9.0), 5.0, Some(0.7), Some(false), true),
            Some(true)
        );
        assert_eq!(
            vol_exit_fires(false, Some(9.0), 5.0, Some(0.7), None, true),
            Some(true)
        );
        assert_eq!(
            vol_exit_fires(false, None, 5.0, Some(0.7), Some(true), false),
            None
        );
        assert_eq!(
            vol_exit_fires(false, Some(f64::NAN), 5.0, Some(0.7), Some(true), false),
            None
        );
        assert_eq!(config::parse_volatility_exit_stddev(None), Ok(5.0));
        assert_eq!(
            config::parse_volatility_exit_stddev(Some("-1")),
            Err("VOLATILITY_EXIT_STDDEV=-1 below min 0".to_string())
        );
        assert_eq!(config::parse_agent_http_port(None), Ok(0));
        assert_eq!(config::parse_agent_http_port(Some("8080")), Ok(8080));
        assert_eq!(
            config::parse_agent_http_port(Some("99999")),
            Err("AGENT_HTTP_PORT=99999 outside [0, 65535]".to_string())
        );
    }
    #[test]
    fn recommend_entry_strategy_guards() {
        // Mirrors recommendStrategy (strategy-service.ts:483-492):
        // |drift| >= max(3, 2σ) → bidask; else σ >= thr → spot; else curve.
        // Non-finite → curve (TS falls through both comparisons to curve).
        assert_eq!(recommend_entry_strategy(1.0, 5.0, 0.0), "curve");
        assert_eq!(recommend_entry_strategy(0.0, 5.0, 0.0), "curve");
        assert_eq!(recommend_entry_strategy(6.0, 5.0, 1.0), "spot");
        assert_eq!(recommend_entry_strategy(5.0, 5.0, 1.0), "spot");
        assert_eq!(recommend_entry_strategy(1.0, 5.0, 3.0), "bidask");
        assert_eq!(recommend_entry_strategy(1.0, 5.0, -4.0), "bidask");
        assert_eq!(recommend_entry_strategy(6.0, 5.0, 12.0), "bidask");
        assert_eq!(recommend_entry_strategy(f64::NAN, 5.0, 0.0), "curve");
        assert_eq!(recommend_entry_strategy(1.0, 5.0, f64::NAN), "curve");
    }
    #[test]
    fn ta_indicator_twins_guard() {
        // Mirrors engine/ta-exhaustion.ts: RSI(2) Wilder, BB-upper (20,2sd),
        // MACD(12,26,9) histogram. Short/junk → None (fail-open).
        assert_eq!(ta_rsi2(&[]), None);
        assert_eq!(ta_rsi2(&[1.0, 2.0]), None);
        assert_eq!(ta_rsi2(&[f64::NAN, 2.0, 3.0]), None);
        // Flat series → RSI 50 (no gain, no loss).
        assert_eq!(ta_rsi2(&[5.0; 40]), Some(50.0));
        // Monotone rise → RSI 100; monotone fall → RSI 0.
        let up: Vec<f64> = (0..40).map(|i| i as f64).rev().collect();
        assert_eq!(ta_rsi2(&up), Some(100.0));
        let down: Vec<f64> = (0..40).map(|i| i as f64).collect();
        assert_eq!(ta_rsi2(&down), Some(0.0));
        // BB-upper: short → None; flat-20 → upper == close.
        assert_eq!(ta_bb_upper(&[1.0; 10]), None);
        assert_eq!(ta_bb_upper(&[7.0; 20]), Some(7.0));
        // Ramp newest-first (20..=1): trailing window is the ascending ramp;
        // upper must exceed the latest close (catches oldest-20 slicing).
        let ramp_nf: Vec<f64> = (1..=20).rev().map(|i| i as f64).collect();
        let upper = ta_bb_upper(&ramp_nf).unwrap();
        assert!(upper > 20.0, "ramp upper {upper} must exceed close 20");
        // MACD hist: short → None; junk → None.
        assert_eq!(ta_macd_hist(&[1.0; 20]), None);
        let mut junk = [1.0; 40];
        junk[5] = f64::NAN;
        assert_eq!(ta_macd_hist(&junk), None);
        // Flat-40 → hist (0,0): no first-green.
        let (h, pr) = ta_macd_hist(&[3.0; 40]).unwrap();
        assert!((h.abs() < 1e-9) && (pr.abs() < 1e-9));
    }
    #[test]
    fn resolve_range_half_width_guards() {
        // Mirrors resolveRangeHalfWidth (strategy-service.ts:429-467):
        // tier base (None/0 → 25, 20 → 20, 100 → 15) + coverage floor +
        // sigma clamp(σ/2, 0.5, 2) + half-cap min(maxFull/2, 34) + floor 5.
        assert_eq!(resolve_range_half_width(None, 0, true, 0.0, 200, 5.0), 25);
        assert_eq!(
            resolve_range_half_width(Some(20), 0, false, 0.0, 200, 0.0),
            20
        );
        assert_eq!(
            resolve_range_half_width(Some(100), 0, false, 0.0, 200, 0.0),
            15
        );
        assert_eq!(
            resolve_range_half_width(Some(4), 0, true, 6.0, 200, 5.0),
            34
        );
        assert_eq!(
            resolve_range_half_width(Some(4), 0, true, 0.5, 200, 5.0),
            17
        );
        assert_eq!(
            resolve_range_half_width(Some(4), 0, true, f64::NAN, 200, 5.0),
            34
        );
    }

    // ─── Wave 101: discovery + screener (cross-language gold) ─────────────
    // The SAME fixture feeds bench/screener-discover.test.ts: the TS output
    // persisted under `expected` is the gold these tests reproduce
    // field-for-field (floats included — TS's own chains land on
    // 0.19999999999999996-class doubles no hand-pin would guess).
    // Regenerate: PRISM_WRITE_GOLD=1 bun run test -- bench/screener-discover.test.ts.

    const SCREENER_GOLD: &str = include_str!("../fixtures/screener-page.json");
    const MALFORMED_PAGINATION: &str =
        "Meteora API returned malformed pagination metadata from https://x/pools";

    fn screener_gold() -> serde_json::Value {
        serde_json::from_str(SCREENER_GOLD).expect("fixture json parses")
    }

    fn gold_cfg(v: &serde_json::Value) -> super::discovery::ScreenerCfg {
        let c = &v["config"];
        super::discovery::ScreenerCfg {
            min_tvl_usd: c["minTvlUsd"].as_f64().expect("minTvlUsd"),
            min_fee_ratio: c["minFeeRatio"].as_f64().expect("minFeeRatio"),
            volume_auth_threshold: c["volumeAuthThreshold"]
                .as_f64()
                .expect("volumeAuthThreshold"),
            min_bin_utilization: c["minBinUtilization"].as_f64().expect("minBinUtilization"),
        }
    }

    fn pool_row(address: &str, tvl: f64, volume: f64, fees: f64) -> serde_json::Value {
        serde_json::json!({
            "address": address, "tvl": tvl, "apr": 55.0,
            "name": "SOX/SOY", "created_at": 1_700_000_000_000_u64,
            "token_x": {"address": "X111111111111111111111111111111111111111", "symbol": "SOX"},
            "token_y": {"address": "Y111111111111111111111111111111111111111", "symbol": "SOY"},
            "pool_config": {"bin_step": 25, "base_fee_pct": 1.0},
            "volume": {"24h": volume, "1h": volume / 24.0},
            "fees": {"24h": fees, "1h": fees / 24.0},
            "fee_tvl_ratio": {"24h": 0.02},
        })
    }

    fn page(rows: Vec<serde_json::Value>) -> serde_json::Value {
        serde_json::json!({
            "current_page": 1, "page_size": 1000, "pages": 1,
            "total": rows.len() as i64, "data": rows,
        })
    }

    fn envelope_f(total: f64, pages: f64, current: f64, page_size: f64) -> serde_json::Value {
        serde_json::json!({
            "total": total, "pages": pages, "current_page": current,
            "page_size": page_size, "data": [],
        })
    }

    #[test]
    fn discovery_envelope_and_pagination_errors_mirror_ts() {
        use super::discovery::parse_discovery_page;
        let url = "https://x/pools";
        // describe() variants — serde's preserve_order keeps TS's key order.
        let e = parse_discovery_page(&serde_json::json!({"foo": 1}), url, None, 1000)
            .expect_err("bare object is not an envelope");
        assert_eq!(
            e,
            format!("Meteora API returned non-envelope payload (object(keys=foo)) from {url}")
        );
        let e = parse_discovery_page(&serde_json::json!("hi"), url, None, 1000).unwrap_err();
        assert_eq!(
            e,
            format!("Meteora API returned non-envelope payload (string) from {url}")
        );
        let e = parse_discovery_page(&serde_json::json!([1, 2]), url, None, 1000).unwrap_err();
        assert_eq!(
            e,
            format!("Meteora API returned non-envelope payload (array(length=2)) from {url}")
        );
        let e = parse_discovery_page(
            &serde_json::json!({"total": "7", "pages": 1, "current_page": 1, "page_size": 1000, "data": []}),
            url,
            None,
            1000,
        )
        .unwrap_err();
        assert!(
            e.starts_with("Meteora API returned non-envelope payload"),
            "{e}"
        );
        // Pagination numbers (isSafeInteger + sign bounds):
        assert_eq!(
            parse_discovery_page(&envelope_f(-1.0, 1.0, 1.0, 1000.0), url, None, 1000).unwrap_err(),
            MALFORMED_PAGINATION
        );
        assert_eq!(
            parse_discovery_page(&envelope_f(1.5, 1.0, 1.0, 1000.0), url, None, 1000).unwrap_err(),
            MALFORMED_PAGINATION
        );
        assert_eq!(
            parse_discovery_page(&envelope_f(0.0, 1.0, 0.0, 1000.0), url, None, 1000).unwrap_err(),
            MALFORMED_PAGINATION
        );
        // Range arm (total > 0): current > pages, zero response size,
        // requested-page mismatch (the rotation-path guards — ported even
        // though the host's no-arg path always passes None).
        assert_eq!(
            parse_discovery_page(&envelope_f(1.0, 1.0, 2.0, 1000.0), url, None, 1000).unwrap_err(),
            MALFORMED_PAGINATION
        );
        assert_eq!(
            parse_discovery_page(&envelope_f(1.0, 1.0, 1.0, 0.0), url, None, 1000).unwrap_err(),
            MALFORMED_PAGINATION
        );
        assert_eq!(
            parse_discovery_page(&envelope_f(10.0, 2.0, 1.0, 1000.0), url, Some(2), 1000)
                .unwrap_err(),
            MALFORMED_PAGINATION
        );
        // Range arm (total == 0): requested page/size must still match.
        assert_eq!(
            parse_discovery_page(&envelope_f(0.0, 1.0, 1.0, 500.0), url, Some(1), 1000)
                .unwrap_err(),
            MALFORMED_PAGINATION
        );
        assert_eq!(
            parse_discovery_page(&envelope_f(0.0, 1.0, 1.0, 1000.0), url, Some(2), 1000)
                .unwrap_err(),
            MALFORMED_PAGINATION
        );
        // Valid: no-arg empty page + total==0 without a requested page.
        assert!(parse_discovery_page(&page(vec![]), url, None, 1000).is_ok());
        assert!(parse_discovery_page(&envelope_f(0.0, 0.0, 1.0, 0.0), url, None, 1000).is_ok());
    }

    #[test]
    fn discovery_row_validity_launchpad_and_created_at() {
        use super::discovery::parse_discovery_page;
        let url = "https://x/pools";
        let good = "G111111111111111111111111111111111111111";
        // Each of TS's seven shape checks drops exactly its row.
        type Mutation = (&'static str, Box<dyn FnOnce(&mut serde_json::Value)>);
        let mut mutations: Vec<Mutation> = Vec::new();
        mutations.push((
            "address missing",
            Box::new(|r: &mut _| {
                r.as_object_mut().unwrap().remove("address");
            }),
        ));
        mutations.push((
            "tvl is string",
            Box::new(|r: &mut _| {
                r["tvl"] = serde_json::json!("150000");
            }),
        ));
        mutations.push((
            "apr missing",
            Box::new(|r: &mut _| {
                r.as_object_mut().unwrap().remove("apr");
            }),
        ));
        mutations.push((
            "token_x has no address",
            Box::new(|r: &mut _| {
                r["token_x"] = serde_json::json!({});
            }),
        ));
        mutations.push((
            "token_y missing",
            Box::new(|r: &mut _| {
                r.as_object_mut().unwrap().remove("token_y");
            }),
        ));
        mutations.push((
            "pool_config has no bin_step",
            Box::new(|r: &mut _| {
                r["pool_config"] = serde_json::json!({});
            }),
        ));
        mutations.push((
            "volume has no 24h",
            Box::new(|r: &mut _| {
                r["volume"] = serde_json::json!({"1h": 1.0});
            }),
        ));
        mutations.push((
            "fees has no 24h",
            Box::new(|r: &mut _| {
                r["fees"] = serde_json::json!({"1h": 0.1});
            }),
        ));
        for (label, mutate) in mutations {
            let mut bad = pool_row(
                "B111111111111111111111111111111111111111",
                150_000.0,
                300_000.0,
                500.0,
            );
            mutate(&mut bad);
            let pools = parse_discovery_page(
                &page(vec![bad, pool_row(good, 150_000.0, 300_000.0, 500.0)]),
                url,
                None,
                1000,
            )
            .unwrap_or_else(|e| panic!("{label}: unexpected err {e}"));
            assert_eq!(pools.len(), 1, "{label}: invalid row must be dropped");
            assert_eq!(pools[0].address, good, "{label}: valid row must survive");
        }
        // ALL rows invalid → the schema-change error (fail the cycle loudly).
        let mut bad = pool_row(
            "X111111111111111111111111111111111111111",
            150_000.0,
            300_000.0,
            500.0,
        );
        bad.as_object_mut().expect("row").remove("fees");
        let e = parse_discovery_page(&page(vec![bad]), url, None, 1000).expect_err("all-invalid");
        assert_eq!(
            e,
            "Meteora API returned 1 pool rows but none matched the expected shape. Likely a schema change. Pool discovery disabled for this cycle."
        );
        // Launchpad truthiness (TS `!p.launchpad` filter).
        for kept in [
            serde_json::Value::Null,
            serde_json::json!(""),
            serde_json::json!(0),
            serde_json::json!(false),
        ] {
            let mut row = pool_row(
                "K111111111111111111111111111111111111111",
                150_000.0,
                300_000.0,
                500.0,
            );
            row["launchpad"] = kept.clone();
            let pools = parse_discovery_page(&page(vec![row]), url, None, 1000)
                .unwrap_or_else(|e| panic!("launchpad {kept}: {e}"));
            assert_eq!(pools.len(), 1, "launchpad {kept} must be kept");
        }
        for dropped in [
            serde_json::json!("pump.fun"),
            serde_json::json!(5),
            serde_json::json!(true),
        ] {
            let mut row = pool_row(
                "D111111111111111111111111111111111111111",
                150_000.0,
                300_000.0,
                500.0,
            );
            row["launchpad"] = dropped.clone();
            let pools = parse_discovery_page(&page(vec![row]), url, None, 1000).unwrap();
            assert!(pools.is_empty(), "launchpad {dropped} must be dropped");
        }
        // created_at: ms verbatim, seconds ×1000, non-positive/non-number absent.
        let ms = pool_row(
            "M111111111111111111111111111111111111111",
            150_000.0,
            300_000.0,
            500.0,
        );
        let secs = {
            let mut r = pool_row(
                "S111111111111111111111111111111111111111",
                150_000.0,
                300_000.0,
                500.0,
            );
            r["created_at"] = serde_json::json!(1_730_000_000_u64);
            r
        };
        let zero = {
            let mut r = pool_row(
                "Z111111111111111111111111111111111111111",
                150_000.0,
                300_000.0,
                500.0,
            );
            r["created_at"] = serde_json::json!(0);
            r
        };
        let stringy = {
            let mut r = pool_row(
                "T111111111111111111111111111111111111111",
                150_000.0,
                300_000.0,
                500.0,
            );
            r["created_at"] = serde_json::json!("soon");
            r
        };
        let pools =
            parse_discovery_page(&page(vec![ms, secs, zero, stringy]), url, None, 1000).unwrap();
        assert_eq!(pools.len(), 4);
        assert_eq!(pools[0].created_at_ms, Some(1_700_000_000_000.0));
        assert_eq!(pools[1].created_at_ms, Some(1_730_000_000_000.0));
        assert_eq!(pools[2].created_at_ms, None);
        assert_eq!(pools[3].created_at_ms, None);
    }

    #[test]
    fn discovery_gold_parity() {
        use super::discovery::{adapter_discover, screen};
        let gold = screener_gold();
        let cfg = gold_cfg(&gold);
        let url = gold["url"].as_str().expect("url");

        // 1) adapter chain: envelope + validity + launchpad + TVL floor + top-50.
        let pools =
            adapter_discover(&gold["payload"], url, cfg.min_tvl_usd).expect("fixture parses");
        let expected_discovered: Vec<super::discovery::DiscoveredPool> = gold["expected"]
            ["discovered"]
            .as_array()
            .expect("gold discovered")
            .iter()
            .map(|e| super::discovery::DiscoveredPool {
                address: e["address"].as_str().expect("address").to_string(),
                tvl_usd: e["tvlUsd"].as_f64().expect("tvlUsd"),
                volume24h_usd: e["volume24hUsd"].as_f64().expect("volume24hUsd"),
                fees24h_usd: e["fees24hUsd"].as_f64().expect("fees24hUsd"),
                apr: e["apr"].as_f64().expect("apr"),
                bin_step: e["binStep"].as_f64().expect("binStep"),
                token_x: e["tokenX"].as_str().expect("tokenX").to_string(),
                token_y: e["tokenY"].as_str().expect("tokenY").to_string(),
                created_at_ms: e["createdAtMs"].as_f64(),
            })
            .collect();
        assert_eq!(pools, expected_discovered, "adapter chain vs TS gold");

        // 2) screener: gates + stable sort + top-10 enrichment (fixture windows).
        let windows = gold["bin_windows"].as_object().expect("windows");
        let mut fetches = 0usize;
        let mut fetched_addresses: Vec<String> = Vec::new();
        let screened = screen(pools, &cfg, |address| {
            fetches += 1;
            fetched_addresses.push(address.to_string());
            let w = windows.get(address)?;
            let parts = w.as_array()?;
            if !parts[0].as_bool()? {
                return None; // known=false → TS pass-through
            }
            Some(parts[1].as_f64()? / parts[2].as_f64()?)
        });
        assert_eq!(
            fetches,
            gold["fetch_count_expected"].as_u64().expect("count") as usize,
            "bin-window fetches bounded to the top 10"
        );
        let expected_screened: Vec<super::discovery::ScreenedPool> = gold["expected"]["screened"]
            .as_array()
            .expect("gold screened")
            .iter()
            .map(|e| {
                let address = e["address"].as_str().expect("address");
                let known = fetched_addresses.iter().any(|fetched| fetched == address)
                    && windows
                        .get(address)
                        .and_then(|window| window.as_array())
                        .and_then(|parts| parts.first())
                        .and_then(|known| known.as_bool())
                        .unwrap_or(false);
                super::discovery::ScreenedPool {
                    address: address.to_string(),
                    tvl_usd: e["tvlUsd"].as_f64().expect("tvlUsd"),
                    volume24h_usd: e["volume24hUsd"].as_f64().expect("volume24hUsd"),
                    fees24h_usd: e["fees24hUsd"].as_f64().expect("fees24hUsd"),
                    apr: e["apr"].as_f64().expect("apr"),
                    fee_il_ratio: e["feeIlRatio"].as_f64().expect("feeIlRatio"),
                    volume_auth: e["volumeAuth"].as_f64().expect("volumeAuth"),
                    bin_utilization: e["binUtilization"].as_f64().expect("binUtilization"),
                    bin_utilization_known: known,
                    token_x: e["tokenX"].as_str().expect("tokenX").to_string(),
                    token_y: e["tokenY"].as_str().expect("tokenY").to_string(),
                    created_at_ms: e["createdAtMs"].as_f64(),
                }
            })
            .collect();
        assert_eq!(screened, expected_screened, "screen chain vs TS gold");

        // 3) the top-3 candidate lines.
        let candidates: Vec<&str> = screened
            .iter()
            .take(3)
            .map(|p| p.address.as_str())
            .collect();
        let expected_candidates: Vec<&str> = gold["expected"]["candidates"]
            .as_array()
            .expect("candidates")
            .iter()
            .map(|c| c.as_str().expect("candidate"))
            .collect();
        assert_eq!(candidates, expected_candidates);

        // 4) volume-authenticity gold: every leg, TS's own float chains.
        for (i, expected) in gold["expected"]["auth"]
            .as_array()
            .expect("auth gold")
            .iter()
            .enumerate()
        {
            let v = &gold["auth_vectors"][i];
            let score = super::discovery::check_volume_authenticity(
                v["tvl"].as_f64().expect("tvl"),
                v["volume"].as_f64().expect("volume"),
                v["fees"].as_f64().expect("fees"),
                v["measured"].as_bool().expect("measured"),
            );
            assert_eq!(
                score,
                expected["score"].as_f64().expect("score"),
                "{}",
                v["name"]
            );
        }

        // 5) bin-utilization gold: TS computeBinUtilization over fixture bins
        //    (the known-false/empty arms are structural: the host collapses
        //    both into the fetch-Err pass-through pinned in top10 below).
        for c in gold["util_vectors"].as_array().expect("util vectors") {
            let slots: Vec<super::rpc::BinSlot> = c["bins"]
                .as_array()
                .expect("bins")
                .iter()
                .enumerate()
                .map(|(i, b)| super::rpc::BinSlot {
                    bin_id: i as i64,
                    reserve_x: b[0].as_str().expect("rx").parse().expect("rx int"),
                    reserve_y: b[1].as_str().expect("ry").parse().expect("ry int"),
                    liquidity_supply: b[2].as_str().expect("liq").parse().expect("liq int"),
                })
                .collect();
            let known = c["known"].as_bool().expect("known");
            let active = slots.iter().filter(|s| super::rpc::slot_active(s)).count();
            let util = if !known || slots.is_empty() {
                0.0
            } else {
                active as f64 / slots.len() as f64
            };
            assert_eq!(util, c["expect"].as_f64().expect("expect"), "{}", c["name"]);
        }
    }

    #[test]
    fn screener_gate_boundaries() {
        use super::discovery::{
            check_volume_authenticity, screen_gates, DiscoveredPool, ScreenerCfg,
        };
        let pool = |address: &str, tvl: f64, volume: f64, fees: f64| DiscoveredPool {
            address: address.to_string(),
            tvl_usd: tvl,
            volume24h_usd: volume,
            fees24h_usd: fees,
            apr: 55.0,
            bin_step: 25.0,
            token_x: "X".to_string(),
            token_y: "Y".to_string(),
            created_at_ms: Some(1_700_000_000_000.0),
        };
        let cfg = ScreenerCfg {
            min_tvl_usd: 100_000.0,
            min_fee_ratio: 1.5,
            volume_auth_threshold: 0.7,
            min_bin_utilization: 0.3,
        };
        // TVL floor is inclusive (TS: `pool.tvlUsd < minTvlUsd` → null).
        assert_eq!(
            screen_gates(vec![pool("T1", 100_000.0, 300_000.0, 600.0)], &cfg).len(),
            1
        );
        assert!(screen_gates(vec![pool("T2", 99_999.99, 300_000.0, 600.0)], &cfg).is_empty());
        // Auth boundary: vol/tvl 11× loses exactly 0.3 → score == threshold → KEPT.
        let gated = screen_gates(vec![pool("A1", 1_000_000.0, 11_000_000.0, 11_000.0)], &cfg);
        assert_eq!(gated.len(), 1, "auth == threshold must keep");
        assert_eq!(gated[0].volume_auth, 0.7);
        // One more penalty (fee-rate outlier below the band) → 0.5 → DROPPED.
        assert!(screen_gates(vec![pool("A2", 1_000_000.0, 6_000_000.0, 300.0)], &cfg).is_empty());
        // Fee/TVL floor is inclusive; the f64 chain is exact (1.5*365/365).
        let loose = ScreenerCfg {
            min_tvl_usd: 0.0,
            ..cfg
        };
        let kept = screen_gates(vec![pool("F1", 365.0, 0.0, 1.5)], &loose);
        assert_eq!(kept.len(), 1, "feeToTvl == minFeeRatio must keep");
        assert_eq!(kept[0].fee_il_ratio, 1.5);
        assert!(screen_gates(vec![pool("F2", 365.0, 0.0, 1.49)], &loose).is_empty());
        // Non-positive fees → ratio 0 → dropped.
        assert!(screen_gates(vec![pool("F3", 1_000_000.0, 300_000.0, 0.0)], &loose).is_empty());
        // Zero TVL fails authenticity first (score 0), never a divide panic.
        assert!(screen_gates(vec![pool("Z1", 0.0, 300_000.0, 500.0)], &loose).is_empty());
        assert_eq!(check_volume_authenticity(0.0, 300_000.0, 500.0, true), 0.0);
        // Stable ties: equal fee/TVL keeps payload order (TS Array.sort).
        let ties = vec![
            pool("C3", 1_000_000.0, 500_000.0, 100_000.0),
            pool("A3", 1_000_000.0, 500_000.0, 100_000.0),
            pool("B3", 1_000_000.0, 500_000.0, 100_000.0),
        ];
        let gated_ties = screen_gates(ties, &cfg);
        let order: Vec<&str> = gated_ties.iter().map(|p| p.address.as_str()).collect();
        assert_eq!(order, ["C3", "A3", "B3"]);
    }

    #[test]
    fn screener_top10_bound_and_pass_through() {
        use super::discovery::{screen, DiscoveredPool, ScreenerCfg, MAX_BIN_UTILIZATION_CHECKS};
        let pools: Vec<DiscoveredPool> = (0..11)
            .map(|i| DiscoveredPool {
                address: format!("P{i}"),
                tvl_usd: 1_000_000.0,
                volume24h_usd: 500_000.0,
                fees24h_usd: 100_000.0,
                apr: 55.0,
                bin_step: 25.0,
                token_x: "X".to_string(),
                token_y: "Y".to_string(),
                created_at_ms: None,
            })
            .collect();
        let cfg = ScreenerCfg {
            min_tvl_usd: 100_000.0,
            min_fee_ratio: 1.5,
            volume_auth_threshold: 0.7,
            min_bin_utilization: 0.3,
        };
        // Equal fee/TVL → payload order; probe outcomes by call index:
        // 0 annotated (0.9), 1 fetch-fail → pass-through, 2 dropped (0.1),
        // 3.. annotated (0.5); the 11th survivor must never be fetched.
        let mut fetches = 0usize;
        let screened = screen(pools, &cfg, |_address| {
            let i = fetches;
            fetches += 1;
            match i {
                0 => Some(0.9),
                1 => None,
                2 => Some(0.1),
                _ => Some(0.5),
            }
        });
        assert_eq!(fetches, MAX_BIN_UTILIZATION_CHECKS, "only the top 10 probe");
        let addrs: Vec<&str> = screened.iter().map(|p| p.address.as_str()).collect();
        assert_eq!(
            addrs,
            ["P0", "P1", "P3", "P4", "P5", "P6", "P7", "P8", "P9", "P10"],
            "P2 dropped by the util gate; P10 appended unenriched"
        );
        assert_eq!(screened[0].bin_utilization, 0.9, "annotated");
        assert_eq!(
            screened[1].bin_utilization, 0.0,
            "fetch fail → pass-through at 0"
        );
        assert_eq!(screened[2].bin_utilization, 0.5, "mid-range annotated");
        assert_eq!(
            screened.last().expect("rest").bin_utilization,
            0.0,
            "beyond the top 10 the candidate is appended untouched"
        );
    }

    #[test]
    fn bin_window_core_and_slot_active() {
        use super::rpc::{slot_active, window_utilization, BinSlot};
        let slot = |bin_id: i64, reserve_x: u64, reserve_y: u64, liquidity_supply: u128| BinSlot {
            bin_id,
            reserve_x,
            reserve_y,
            liquidity_supply,
        };
        // A covers 2450..=2519 (all liquid); B covers 2520..=2589 (only
        // 2520..=2525 liquid). active 2515 → window [2495, 2535]:
        // present 25+16 = 41 (inclusive both ends), active 25+6 = 31.
        let make_a = || -> Vec<BinSlot> { (2450..=2519).map(|id| slot(id, 1, 0, 0)).collect() };
        let b: Vec<BinSlot> = (2520..=2589)
            .map(|id| slot(id, if id <= 2525 { 1 } else { 0 }, 0, 0))
            .collect();
        let arrays = vec![(35i64, make_a()), (36i64, b)];
        assert_eq!(
            window_utilization(&arrays, 2515).expect("crossing window"),
            31.0 / 41.0,
            "crossing-array window: inclusive ±20 span over both arrays"
        );
        // Coverage shrinks to what the pool's arrays hold (the SDK's
        // account-derived bins — ids outside every array exist nowhere):
        // only A here, active 2510 → [2490, 2530] ∩ A = 30 slots.
        assert_eq!(
            window_utilization(&[(35, make_a())], 2510).expect("single array"),
            1.0
        );
        // No coverage at all → Err (the screener's pass-through arm).
        assert!(window_utilization(&[(35, make_a())], 99_999).is_err());
        assert!(window_utilization(&[], 2461).is_err());
        // slot_active = TS's per-bin OR (reserveX || reserveY || supply).
        assert!(slot_active(&slot(0, 1, 0, 0)), "reserve_x alone is active");
        assert!(slot_active(&slot(0, 0, 1, 0)), "reserve_y alone is active");
        assert!(slot_active(&slot(0, 0, 0, 1)), "supply alone is active");
        assert!(!slot_active(&slot(0, 0, 0, 0)), "all-zero is inactive");
        assert!(slot_active(&slot(0, u64::MAX, 0, 0)), "u64 max is active");
    }

    #[test]
    fn discovery_config_parsers_mirror_ts() {
        use super::config::{
            parse_discovery_min_fee_ratio, parse_discovery_min_tvl_usd, parse_meteora_pools_url,
            DEFAULT_METEORA_POOLS_URL,
        };
        use super::discovery::should_discover;
        // DISCOVERY_MIN_TVL_USD: absent = 1,000,000; 0 is a legal floor;
        // garbage/negative/∞ fail closed (the house divergence from TS's
        // clamp-and-warn, documented at the consts).
        assert_eq!(parse_discovery_min_tvl_usd(None), Ok(1_000_000.0));
        assert_eq!(parse_discovery_min_tvl_usd(Some("0")), Ok(0.0));
        assert_eq!(parse_discovery_min_tvl_usd(Some("250000")), Ok(250_000.0));
        assert_eq!(parse_discovery_min_tvl_usd(Some("1e6")), Ok(1_000_000.0));
        assert!(parse_discovery_min_tvl_usd(Some("-1")).is_err());
        assert!(parse_discovery_min_tvl_usd(Some("abc")).is_err());
        assert!(parse_discovery_min_tvl_usd(Some("inf")).is_err());
        // DISCOVERY_MIN_FEE_RATIO: absent = 1.5, open range above.
        assert_eq!(parse_discovery_min_fee_ratio(None), Ok(1.5));
        assert_eq!(parse_discovery_min_fee_ratio(Some("0")), Ok(0.0));
        assert_eq!(parse_discovery_min_fee_ratio(Some("0.5")), Ok(0.5));
        assert!(parse_discovery_min_fee_ratio(Some("-0.1")).is_err());
        assert!(parse_discovery_min_fee_ratio(Some("x")).is_err());
        // METEORA_POOLS_URL: default only on absence; verbatim otherwise.
        assert_eq!(parse_meteora_pools_url(None), DEFAULT_METEORA_POOLS_URL);
        assert_eq!(parse_meteora_pools_url(Some("")), "");
        assert_eq!(
            parse_meteora_pools_url(Some("https://custom/pools?x=1")),
            "https://custom/pools?x=1"
        );
        // Net TS gate: enable ∧ paper (autonomous mode is never on here).
        assert!(should_discover(true, true));
        assert!(!should_discover(true, false));
        assert!(!should_discover(false, true));
        assert!(!should_discover(false, false));
    }

    // ── BR26: shared compressed HTTP client + sliced RPC reads ────────────

    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};

    fn http_read_request(stream: &mut std::net::TcpStream) -> (String, String) {
        let mut buf = Vec::new();
        let mut tmp = [0u8; 4096];
        let header_end = loop {
            let n = stream.read(&mut tmp).expect("read headers");
            if n == 0 {
                panic!("eof before http headers");
            }
            buf.extend_from_slice(&tmp[..n]);
            if let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n") {
                break pos + 4;
            }
        };
        let headers = String::from_utf8_lossy(&buf[..header_end]).to_string();
        let content_length = headers
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("content-length")
                    .then(|| value.trim().parse::<usize>().ok())
                    .flatten()
            })
            .unwrap_or(0);
        let mut body = buf[header_end..].to_vec();
        while body.len() < content_length {
            let n = stream.read(&mut tmp).expect("read body");
            if n == 0 {
                break;
            }
            body.extend_from_slice(&tmp[..n]);
        }
        body.truncate(content_length);
        (headers, String::from_utf8(body).expect("utf8 body"))
    }

    fn http_response(
        status: &str,
        content_type: &str,
        extra_headers: &[(&str, &str)],
        body: &[u8],
    ) -> Vec<u8> {
        let mut out = format!(
            "HTTP/1.1 {status}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nConnection: close\r\n",
            body.len()
        );
        for (name, value) in extra_headers {
            out.push_str(&format!("{name}: {value}\r\n"));
        }
        out.push_str("\r\n");
        let mut bytes = out.into_bytes();
        bytes.extend_from_slice(body);
        bytes
    }

    struct StubServer {
        url: String,
        stop: Arc<AtomicBool>,
        requests: Arc<Mutex<Vec<(String, String)>>>,
        handle: Option<std::thread::JoinHandle<()>>,
    }

    impl StubServer {
        fn start<F>(responder: F) -> Self
        where
            F: Fn(&str, &str) -> Vec<u8> + Send + 'static,
        {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind stub");
            listener
                .set_nonblocking(true)
                .expect("nonblocking listener");
            let addr = listener.local_addr().expect("stub addr");
            let stop = Arc::new(AtomicBool::new(false));
            let requests: Arc<Mutex<Vec<(String, String)>>> = Arc::new(Mutex::new(Vec::new()));
            let stop_thread = stop.clone();
            let requests_thread = requests.clone();
            let handle = std::thread::spawn(move || {
                while !stop_thread.load(Ordering::Relaxed) {
                    match listener.accept() {
                        Ok((mut stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                            let (headers, body) = http_read_request(&mut stream);
                            requests_thread
                                .lock()
                                .unwrap()
                                .push((headers.clone(), body.clone()));
                            let response = responder(&headers, &body);
                            let _ = stream.write_all(&response);
                            let _ = stream.flush();
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(2));
                        }
                        Err(_) => break,
                    }
                }
            });
            Self {
                url: format!("http://{addr}"),
                stop,
                requests,
                handle: Some(handle),
            }
        }

        fn request_count(&self) -> usize {
            self.requests.lock().unwrap().len()
        }

        fn requests(&self) -> Vec<(String, String)> {
            self.requests.lock().unwrap().clone()
        }
    }

    impl Drop for StubServer {
        fn drop(&mut self) {
            self.stop.store(true, Ordering::Relaxed);
            if let Some(handle) = self.handle.take() {
                let _ = handle.join();
            }
        }
    }

    fn crc32(data: &[u8]) -> u32 {
        let mut crc = 0xFFFF_FFFFu32;
        for &byte in data {
            crc ^= u32::from(byte);
            for _ in 0..8 {
                let mask = (crc & 1).wrapping_neg();
                crc = (crc >> 1) ^ (0xEDB8_8320 & mask);
            }
        }
        !crc
    }

    /// gzip stream with a single stored DEFLATE block — enough to prove
    /// reqwest's gzip feature decompresses an active Content-Encoding
    /// response without adding a compression dev-dependency.
    fn gzip_stored(data: &[u8]) -> Vec<u8> {
        let mut out = vec![0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0x00, 0xff];
        out.push(0x01); // BFINAL=1, BTYPE=stored
        let len = data.len() as u16;
        out.extend_from_slice(&len.to_le_bytes());
        out.extend_from_slice(&(!len).to_le_bytes());
        out.extend_from_slice(data);
        out.extend_from_slice(&crc32(data).to_le_bytes());
        out.extend_from_slice(&(data.len() as u32).to_le_bytes());
        out
    }

    #[test]
    fn shared_http_client_reused_and_compression_negotiated() {
        let client_a = super::shared_http_client().expect("build shared client");
        let client_b = super::shared_http_client().expect("build shared client");
        assert!(
            std::ptr::eq(client_a, client_b),
            "shared client must be one OnceLock instance (keep-alive/TLS reuse)"
        );

        let payload = r#"{"ok":true,"encoding":"gzip"}"#;
        let gz = gzip_stored(payload.as_bytes());
        let server = StubServer::start(move |_headers, _body| {
            http_response(
                "200 OK",
                "application/json",
                &[("Content-Encoding", "gzip")],
                &gz,
            )
        });
        let res = client_a
            .get(format!("{}/probe", server.url))
            .timeout(Duration::from_secs(5))
            .send()
            .expect("send");
        assert!(res.status().is_success());
        let text = res.text().expect("auto-decompressed body");
        assert_eq!(text, payload);

        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        let accept_encoding = requests[0]
            .0
            .lines()
            .find_map(|line| {
                let (name, value) = line.split_once(':')?;
                name.eq_ignore_ascii_case("accept-encoding")
                    .then(|| value.trim().to_lowercase())
            })
            .expect("Accept-Encoding header present");
        for encoding in ["gzip", "br", "zstd"] {
            assert!(
                accept_encoding.contains(encoding),
                "Accept-Encoding must negotiate {encoding}: {accept_encoding}"
            );
        }
    }

    #[test]
    fn lb_pair_active_slice_matches_full_account_decoding() {
        use super::rpc::{
            decode_active_slice, parse_lb_pair, ACTIVE_ID_OFFSET, LB_PAIR_ACTIVE_SLICE_LEN,
        };
        let fixture = include_bytes!("lbpair_8eyb.bin");
        assert_eq!(fixture.len(), 904);
        let full = parse_lb_pair(fixture).expect("full fixture parses");
        assert_eq!(full, (2461, 20));
        let slice = &fixture[ACTIVE_ID_OFFSET..ACTIVE_ID_OFFSET + LB_PAIR_ACTIVE_SLICE_LEN];
        assert_eq!(slice.len(), 6);
        assert_eq!(
            decode_active_slice(slice).expect("slice parses"),
            full,
            "6 B slice matches full 904 B LbPair decode"
        );
        // Wrong length (short or provider-ignored full account) fails closed.
        assert!(decode_active_slice(&slice[..4]).is_err());
        assert!(decode_active_slice(fixture).is_err());
    }

    #[test]
    fn bin_layout_pda_and_sliced_window_match_full_account_bytes() {
        use super::rpc::{
            bin_array_index_for, decode_bin_slot, decode_sliced_array_window, derive_bin_array_pda,
            parse_bin_array, slice_window_for_array, slot_index_for, BIN_ARRAY_BINS_OFFSET,
            BIN_SLOT_SIZE, BIN_WINDOW_HALF,
        };
        // TS bench/bin-layout.test.ts vectors.
        assert_eq!(bin_array_index_for(-6997), -100);
        assert_eq!(slot_index_for(-6997, -100), 3);
        assert_eq!(bin_array_index_for(5000), 71);
        assert_eq!(slot_index_for(5000, 71), 30);
        let w1 = slice_window_for_array(-7010, -6990, -101).expect("w1");
        assert_eq!(w1.array_index, -101);
        assert_eq!(w1.offset, BIN_ARRAY_BINS_OFFSET + 60 * BIN_SLOT_SIZE);
        assert_eq!(w1.length, 10 * BIN_SLOT_SIZE);
        assert_eq!(w1.start_bin_id, -7010);
        let w2 = slice_window_for_array(-7010, -6990, -100).expect("w2");
        assert_eq!(w2.start_bin_id, -7000);
        assert_eq!(w2.length, 11 * BIN_SLOT_SIZE);
        assert!(slice_window_for_array(-7010, -6990, -99).is_none());
        let w3 = slice_window_for_array(4980, 5020, 71).expect("w3");
        assert_eq!(w3.offset, BIN_ARRAY_BINS_OFFSET + 10 * BIN_SLOT_SIZE);
        assert_eq!(w3.length, 41 * BIN_SLOT_SIZE);

        // Live-validated PDA goldens (TS deriveBinArray).
        let pool = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
        let pda = derive_bin_array_pda(pool, -100).expect("pda");
        assert_eq!(pda, "FYuaTCtscMm819tP6Aekiz4zMUa5n4fjvkr9KqbK9f1Q");
        assert_eq!(
            pda,
            derive_bin_array_pda(pool, -100).expect("deterministic")
        );
        assert_ne!(
            pda,
            derive_bin_array_pda(pool, -99).expect("distinct index")
        );
        let other = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        assert_eq!(
            derive_bin_array_pda(other, 71).expect("other pda"),
            "ATHrZF6chh3C9m3HWi1sZUpahodHCSEnTNchfmv2ykDT"
        );
        assert_ne!(
            derive_bin_array_pda(other, 71).expect("other"),
            derive_bin_array_pda(pool, 71).expect("pool")
        );

        // Captured ZEC-SOL BinArray (index 35) decoded full vs sliced window.
        let full_raw = include_bytes!("binarray_8eyb.bin");
        let (index, full_slots) = parse_bin_array(full_raw).expect("fixture parses");
        assert_eq!(index, 35);
        let active = 2461i64;
        let lo = active - BIN_WINDOW_HALF;
        let hi = active + BIN_WINDOW_HALF;
        let window35 = slice_window_for_array(lo, hi, 35).expect("window35");
        let sliced = &full_raw[window35.offset..window35.offset + window35.length];
        let decoded = decode_sliced_array_window(Some(sliced), &window35, active)
            .expect("sliced window decodes");
        let expected: Vec<_> = full_slots
            .iter()
            .filter(|slot| {
                slot.bin_id >= window35.start_bin_id
                    && slot.bin_id < window35.start_bin_id + window35.slot_count as i64
            })
            .cloned()
            .collect();
        assert_eq!(
            decoded, expected,
            "±20 sliced window matches full-account decode slot-for-slot"
        );
        for (slot_idx, expected_slot) in expected.iter().enumerate() {
            let base = slot_idx * BIN_SLOT_SIZE;
            let direct = decode_bin_slot(&sliced[base..base + BIN_SLOT_SIZE], expected_slot.bin_id)
                .expect("slot decodes");
            assert_eq!(&direct, expected_slot);
        }
        // Strict length validation + missing-account semantics.
        assert!(
            decode_sliced_array_window(Some(&sliced[..sliced.len() - 1]), &window35, active)
                .is_err()
        );
        assert!(decode_sliced_array_window(None, &window35, active).is_err());
        let window34 = slice_window_for_array(lo, hi, 34).expect("window34");
        let zeros = decode_sliced_array_window(None, &window34, active).expect("zero fill");
        assert_eq!(zeros.len(), 9);
        assert!(zeros.iter().all(|slot| !super::rpc::slot_active(slot)));
    }

    #[test]
    fn token_account_72b_slice_decodes_like_json_parsed() {
        use super::rpc::{
            decode_token_account_slice, get_spl_holdings, mint_decimals_cache_clear_for_test,
            TOKEN_ACCOUNT_SLICE_LEN, TOKEN_PROGRAM_ID,
        };
        let mint_str = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
        let owner_str = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
        let mint = super::base58_decode(mint_str).expect("mint decode");
        let owner = super::base58_decode(owner_str).expect("owner decode");
        assert_eq!(mint.len(), 32);
        assert_eq!(owner.len(), 32);
        let amount: u64 = 123_456_789;
        let mut full = [0u8; 165];
        full[0..32].copy_from_slice(&mint);
        full[32..64].copy_from_slice(&owner);
        full[64..72].copy_from_slice(&amount.to_le_bytes());

        let parsed = serde_json::json!({
            "account": {
                "data": {
                    "parsed": {
                        "type": "account",
                        "info": {
                            "mint": mint_str,
                            "owner": owner_str,
                            "tokenAmount": {
                                "amount": amount.to_string(),
                                "decimals": 6,
                                "uiAmountString": "123.456789"
                            }
                        }
                    },
                    "program": "spl-token",
                    "space": 165
                },
                "owner": TOKEN_PROGRAM_ID
            }
        });
        let parsed_info = &parsed["account"]["data"]["parsed"]["info"];
        let slice = &full[..TOKEN_ACCOUNT_SLICE_LEN];
        assert_eq!(slice.len(), 72);
        let decoded = decode_token_account_slice(slice).expect("72 B decode");
        assert_eq!(decoded.mint, parsed_info["mint"].as_str().unwrap());
        assert_eq!(decoded.owner, parsed_info["owner"].as_str().unwrap());
        assert_eq!(
            decoded.amount_atomic,
            parsed_info["tokenAmount"]["amount"]
                .as_str()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        );
        assert!(decode_token_account_slice(&slice[..71]).is_err());

        // Wire-shape proof through rpc::get_spl_holdings: base64 + 72 B
        // dataSlice, then a batched mint-decimals 1 B slice (offset 44).
        use base64::Engine as _;
        let b64_slice = base64::engine::general_purpose::STANDARD.encode(slice);
        let mint_decimals_b64 = base64::engine::general_purpose::STANDARD.encode([6u8]);
        mint_decimals_cache_clear_for_test();
        let server = StubServer::start(move |_headers, body| {
            let req: serde_json::Value = serde_json::from_str(body).expect("rpc json");
            let id = req["id"].clone();
            let result = match req["method"].as_str().expect("method") {
                "getTokenAccountsByOwner" => {
                    assert_eq!(req["params"][2]["encoding"], "base64");
                    assert_eq!(req["params"][2]["commitment"], "confirmed");
                    assert_eq!(req["params"][2]["dataSlice"]["offset"], 0);
                    assert_eq!(req["params"][2]["dataSlice"]["length"], 72);
                    assert!(!body.contains("jsonParsed"));
                    serde_json::json!({
                        "value": [{
                            "pubkey": "acct",
                            "account": {
                                "owner": TOKEN_PROGRAM_ID,
                                "data": [b64_slice.clone(), "base64"]
                            }
                        }]
                    })
                }
                "getMultipleAccounts" => {
                    assert_eq!(req["params"][1]["encoding"], "base64");
                    assert_eq!(req["params"][1]["dataSlice"]["offset"], 44);
                    assert_eq!(req["params"][1]["dataSlice"]["length"], 1);
                    assert_eq!(req["params"][0][0], mint_str);
                    serde_json::json!({
                        "value": [{
                            "owner": TOKEN_PROGRAM_ID,
                            "data": [mint_decimals_b64.clone(), "base64"]
                        }]
                    })
                }
                other => panic!("unexpected method {other}"),
            };
            let payload = serde_json::json!({
                "jsonrpc": "2.0",
                "id": id,
                "result": result
            })
            .to_string();
            http_response("200 OK", "application/json", &[], payload.as_bytes())
        });
        let holdings = get_spl_holdings(
            &server.url,
            owner_str,
            TOKEN_PROGRAM_ID,
            Duration::from_secs(5),
        )
        .expect("holdings decode through slices");
        assert_eq!(
            holdings,
            vec![super::rpc::Holding {
                mint: mint_str.to_string(),
                amount_atomic: u128::from(amount),
                decimals: 6,
            }]
        );
        assert_eq!(
            server.request_count(),
            2,
            "token accounts + mint decimals batch"
        );
        mint_decimals_cache_clear_for_test();
    }

    // ── Rust host hardening: SQLite policy, redaction, wire caps ─────────

    fn unique_temp_path(stem: &str) -> std::path::PathBuf {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        std::env::temp_dir().join(format!("{stem}-{}-{nanos}.db", std::process::id()))
    }

    #[test]
    fn sqlite_open_policy_pragmas_and_permissions() {
        let path = unique_temp_path("prismd-sqlite-policy");
        let parent = path.parent().expect("temp parent").to_path_buf();
        // Use a private nested dir to exercise the 0700 parent harden.
        let dir = parent.join(format!(
            "prismd-sqlite-policy-dir-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create private dir");
        let db = dir.join("policy.db");
        let db_str = db.to_str().expect("utf8 path").to_string();

        let writer = open_write(&db_str).expect("open write");
        let busy: i64 = writer
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .expect("busy_timeout");
        assert_eq!(busy, 5000);
        let temp_store: i64 = writer
            .query_row("PRAGMA temp_store", [], |r| r.get(0))
            .expect("temp_store");
        assert_eq!(temp_store, 2, "PRAGMA temp_store = MEMORY (2)");
        let journal_mode: String = writer
            .query_row("PRAGMA journal_mode", [], |r| r.get(0))
            .expect("journal_mode");
        assert_eq!(journal_mode.to_ascii_lowercase(), "wal");
        let synchronous: i64 = writer
            .query_row("PRAGMA synchronous", [], |r| r.get(0))
            .expect("synchronous");
        assert_eq!(synchronous, 1, "PRAGMA synchronous = NORMAL (1)");
        let journal_limit: i64 = writer
            .query_row("PRAGMA journal_size_limit", [], |r| r.get(0))
            .expect("journal_size_limit");
        assert_eq!(journal_limit, 67_108_864);
        let autocheckpoint: i64 = writer
            .query_row("PRAGMA wal_autocheckpoint", [], |r| r.get(0))
            .expect("wal_autocheckpoint");
        assert_eq!(autocheckpoint, 4000);
        writer
            .execute_batch("CREATE TABLE t (x INTEGER); INSERT INTO t VALUES (1);")
            .expect("write to force WAL/SHM creation");
        drop(writer);

        let reader = open_read(&db_str).expect("open read");
        let read_busy: i64 = reader
            .query_row("PRAGMA busy_timeout", [], |r| r.get(0))
            .expect("read busy_timeout");
        assert_eq!(read_busy, 5000);
        let read_temp: i64 = reader
            .query_row("PRAGMA temp_store", [], |r| r.get(0))
            .expect("read temp_store");
        assert_eq!(read_temp, 2);
        let n: i64 = reader
            .query_row("SELECT COUNT(*) FROM t", [], |r| r.get(0))
            .expect("read count");
        assert_eq!(n, 1);
        drop(reader);

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for suffix in ["", "-wal", "-shm"] {
                let mut os = db.as_os_str().to_os_string();
                os.push(suffix);
                let p = std::path::PathBuf::from(os);
                if p.exists() {
                    let mode = std::fs::metadata(&p)
                        .expect("metadata")
                        .permissions()
                        .mode()
                        & 0o777;
                    assert_eq!(mode, 0o600, "{} must be 0600, got {mode:o}", p.display());
                }
            }
            let dir_mode = std::fs::metadata(&dir)
                .expect("dir metadata")
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(dir_mode, 0o700, "parent dir must be 0700, got {dir_mode:o}");
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn sqlite_wal_allows_concurrent_reader_while_writer_transaction_open() {
        let dir = std::env::temp_dir().join(format!(
            "prismd-wal-concurrent-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).expect("create dir");
        let db = dir.join("concurrent.db");
        let db_str = db.to_str().expect("utf8").to_string();
        let writer = open_write(&db_str).expect("open writer");
        writer
            .execute_batch(
                "CREATE TABLE positions (id TEXT); INSERT INTO positions VALUES ('committed');",
            )
            .expect("seed");
        writer
            .execute_batch("BEGIN IMMEDIATE; INSERT INTO positions VALUES ('uncommitted');")
            .expect("hold write txn");
        let reader_path = db_str.clone();
        let count = std::thread::spawn(move || -> Result<i64, String> {
            let reader = crate::open_read(&reader_path).map_err(|e| e.to_string())?;
            reader
                .query_row("SELECT COUNT(*) FROM positions", [], |r| r.get::<_, i64>(0))
                .map_err(|e| e.to_string())
        })
        .join()
        .expect("reader thread");
        assert_eq!(count.expect("WAL reader succeeds under writer lock"), 1);
        writer.execute_batch("ROLLBACK").expect("rollback");
        drop(writer);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn shadow_log_retention_prunes_old_rows_and_caps_max_rows() {
        let path = unique_temp_path("prismd-shadow-retention");
        let path_str = path.to_str().expect("utf8").to_string();
        write_shadow_observation(&path_str, 1, "seed");
        {
            let conn = rusqlite::Connection::open(&path).expect("open scratch");
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            conn.execute(
                "INSERT INTO prismd_shadow_log (tick, decision, created_at) VALUES (0, 'ancient', ?1)",
                rusqlite::params![now.saturating_sub(SHADOW_LOG_RETENTION_MS + 86_400_000)],
            )
            .expect("seed ancient row");
        }
        write_shadow_observation(&path_str, 2, "fresh");
        {
            let conn = rusqlite::Connection::open(&path).expect("reopen");
            let ancient: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM prismd_shadow_log WHERE decision = 'ancient'",
                    [],
                    |r| r.get(0),
                )
                .expect("count ancient");
            assert_eq!(ancient, 0, "14d retention must prune ancient rows");
            let total: i64 = conn
                .query_row("SELECT COUNT(*) FROM prismd_shadow_log", [], |r| r.get(0))
                .expect("count");
            assert_eq!(total, 2);
        }
        // Cap rows: seed 50_005 rows then one write leaves exactly 50_000.
        {
            let mut conn = rusqlite::Connection::open(&path).expect("reopen");
            let tx = conn.transaction().expect("tx");
            tx.execute("DELETE FROM prismd_shadow_log", [])
                .expect("clear");
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0);
            {
                let mut stmt = tx
                    .prepare("INSERT INTO prismd_shadow_log (tick, decision, created_at) VALUES (?1, 'bulk', ?2)")
                    .expect("prepare");
                for i in 0..50_005i64 {
                    stmt.execute(rusqlite::params![i, now])
                        .expect("bulk insert");
                }
            }
            tx.commit().expect("commit seed");
        }
        write_shadow_observation(&path_str, 999_999, "newest");
        {
            let conn = rusqlite::Connection::open(&path).expect("reopen");
            let total: i64 = conn
                .query_row("SELECT COUNT(*) FROM prismd_shadow_log", [], |r| r.get(0))
                .expect("count");
            assert_eq!(total, 50_000, "max rows cap must hold after write");
            let newest: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM prismd_shadow_log WHERE tick = 999999",
                    [],
                    |r| r.get(0),
                )
                .expect("count newest");
            assert_eq!(newest, 1, "newest row survives pruning");
        }
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn redact_url_strips_userinfo_query_and_path_secrets() {
        let helius = "https://mainnet.helius-rpc.com/?api-key=HELIUS-SECRET-VALUE";
        let redacted = crate::redact_url(helius);
        assert_eq!(redacted, "https://mainnet.helius-rpc.com/");
        assert!(!redacted.contains("HELIUS-SECRET-VALUE"));
        assert!(!redacted.contains("api-key"));

        let userinfo = "https://user:USER-SECRET@rpc.example.com/v1/pools?token=QUERY-SECRET#frag";
        let redacted = crate::redact_url(userinfo);
        assert_eq!(redacted, "https://rpc.example.com/v1/pools");
        for secret in ["USER-SECRET", "QUERY-SECRET", "token=", "frag"] {
            assert!(!redacted.contains(secret), "{redacted} leaked {secret}");
        }

        let hex_path = "https://rpc.example.com/v1/0123456789abcdef0123456789abcdef";
        let redacted = crate::redact_url(hex_path);
        assert_eq!(redacted, "https://rpc.example.com/v1/[redacted]");
        assert!(!redacted.contains("0123456789abcdef"));

        let token_path = "https://rpc.example.com/api/AbCdEf1234567890AbCdEf1234567890/rest";
        let redacted = crate::redact_url(token_path);
        assert_eq!(redacted, "https://rpc.example.com/api/[redacted]");
        assert!(!redacted.contains("AbCdEf"));

        let opaque = crate::redact_url("not a url token=OPAQUE-SECRET");
        assert_eq!(opaque, "[redacted-url]");
        assert!(!opaque.contains("OPAQUE-SECRET"));

        assert_eq!(crate::redact_url("https://x/pools"), "https://x/pools");
    }

    #[test]
    fn error_strings_never_leak_url_secrets() {
        let secret = "SUPER-SECRET-KEY-9876543210";
        // Unreachable port to exercise reqwest's send error (which may carry URL).
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().expect("addr").port();
        drop(listener);
        let unreachable = format!("http://user:{secret}@127.0.0.1:{port}/v1?api-key={secret}");
        let err = rpc::get_json(&unreachable, Duration::from_millis(200), None)
            .expect_err("connection refused");
        assert!(!err.contains(secret), "send error leaked secret: {err}");
        assert!(!err.contains("api-key"), "send error leaked query: {err}");

        // HTTP error path against a stub.
        let server = StubServer::start(|_headers, _body| {
            http_response("429 Too Many Requests", "application/json", &[], b"{}")
        });
        let http_secret_url = format!(
            "http://user:{secret}@127.0.0.1:{}/v1/{secret}?token={secret}",
            server.url.rsplit(':').next().unwrap_or("0")
        );
        let err =
            rpc::get_json(&http_secret_url, Duration::from_secs(5), None).expect_err("429 error");
        assert!(!err.contains(secret), "http error leaked secret: {err}");
        assert!(err.contains("[redacted]"), "path secret redacted: {err}");

        // datapi error path.
        let datapi_base = format!(
            "http://user:{secret}@127.0.0.1:{}",
            server.url.rsplit(':').next().unwrap_or("0")
        );
        let err = datapi::fetch_pool_stats_err(&datapi_base, "pool", Duration::from_secs(5))
            .expect_err("429 error");
        assert!(!err.contains(secret), "datapi error leaked secret: {err}");

        // discovery parse error path.
        let url = format!("https://user:{secret}@x.test/pools?api-key={secret}");
        let err = discovery::parse_discovery_page(&serde_json::json!({"foo": 1}), &url, None, 1000)
            .expect_err("non-envelope");
        assert!(
            !err.contains(secret),
            "discovery error leaked secret: {err}"
        );
        assert!(err.contains("https://x.test/pools"), "{err}");
    }

    #[test]
    fn rpc_balance_commitment_and_null_error_are_accepted() {
        let server = StubServer::start(|_headers, body| {
            let req: serde_json::Value = serde_json::from_str(body).expect("rpc json");
            assert_eq!(req["method"], "getBalance");
            assert_eq!(req["params"][1]["commitment"], "confirmed");
            let payload = serde_json::json!({
                "jsonrpc": "2.0",
                "id": req["id"],
                "result": {"value": 42},
                "error": null
            })
            .to_string();
            http_response("200 OK", "application/json", &[], payload.as_bytes())
        });
        let lamports = rpc::get_balance_lamports(&server.url, "pubkey", Duration::from_secs(5))
            .expect("error:null is a success envelope");
        assert_eq!(lamports, 42);
    }

    #[test]
    fn rpc_oversized_body_fails_closed() {
        let server = StubServer::start(|_headers, _body| {
            b"HTTP/1.1 200 OK\r\nContent-Length: 999999999999\r\nConnection: close\r\n\r\n{}"
                .to_vec()
        });
        let err = rpc::get_json(&server.url, Duration::from_secs(5), None)
            .expect_err("declared oversized body must fail closed");
        assert!(err.contains("too large"), "{err}");
    }

    #[test]
    fn jupiter_prices_batch_at_most_50_mints_per_request() {
        let mints: Vec<String> = (0..120).map(|i| format!("Mint{i}")).collect();
        let requests = Arc::new(Mutex::new(Vec::<String>::new()));
        let seen = requests.clone();
        let server = StubServer::start(move |headers, _body| {
            let request_line = headers.lines().next().unwrap_or("").to_string();
            seen.lock().unwrap().push(request_line.clone());
            let ids = request_line
                .split_once("ids=")
                .map(|(_, rest)| rest.split_whitespace().next().unwrap_or(""))
                .unwrap_or("");
            let mut map = serde_json::Map::new();
            for id in ids.split(',').filter(|s| !s.is_empty()) {
                map.insert(id.to_string(), serde_json::json!({"usdPrice": 1.5}));
            }
            let body = serde_json::Value::Object(map).to_string();
            http_response("200 OK", "application/json", &[], body.as_bytes())
        });
        let primary = format!("{}/price/v3", server.url);
        let lite = format!("{}/lite/v3", server.url);
        let prices =
            rpc::get_jupiter_prices_from(&primary, &lite, "key", &mints, Duration::from_secs(5));
        assert_eq!(prices.len(), 120, "all 120 mints priced across batches");
        let lines = requests.lock().unwrap().clone();
        assert_eq!(lines.len(), 3, "120 mints => 3 batches of <=50");
        for line in lines {
            let ids = line
                .split_once("ids=")
                .map(|(_, rest)| rest.split_whitespace().next().unwrap_or(""))
                .unwrap_or("");
            let count = ids.split(',').filter(|s| !s.is_empty()).count();
            assert!(count <= 50, "batch sent {count} ids: {line}");
        }
    }

    #[test]
    fn sliced_bin_window_rpc_shape_cache_and_payload_reduction() {
        use super::rpc::{
            bin_window_cache_clear_for_test, derive_bin_array_pda, get_bin_array_with_ttl,
            resolve_bin_window_cache_ttl_ms, BIN_ARRAY_BINS_OFFSET, BIN_SLOT_SIZE,
        };
        use base64::Engine as _;
        bin_window_cache_clear_for_test();
        let pool = "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6";
        let pda71 = derive_bin_array_pda(pool, 71).expect("pda71");
        let server = StubServer::start(move |_headers, body| {
            let req: serde_json::Value = serde_json::from_str(body).expect("rpc json");
            assert_eq!(req["method"], "getMultipleAccounts");
            assert_eq!(req["params"][1]["encoding"], "base64");
            let offset = req["params"][1]["dataSlice"]["offset"]
                .as_u64()
                .expect("offset") as usize;
            let length = req["params"][1]["dataSlice"]["length"]
                .as_u64()
                .expect("length") as usize;
            assert!(offset >= BIN_ARRAY_BINS_OFFSET);
            assert!(length.is_multiple_of(BIN_SLOT_SIZE));
            let slot_count = length / BIN_SLOT_SIZE;
            let start_slot = (offset - BIN_ARRAY_BINS_OFFSET) / BIN_SLOT_SIZE;
            let mut data = vec![0u8; length];
            for slot in 0..slot_count {
                let base = slot * BIN_SLOT_SIZE;
                let tag = (start_slot + slot) as u64 + 1;
                data[base..base + 8].copy_from_slice(&tag.to_le_bytes());
                data[base + 8..base + 16].copy_from_slice(&(tag * 2).to_le_bytes());
                let supply = u128::from(tag) * 1_000_000_000_000_000_000u128;
                data[base + 32..base + 48].copy_from_slice(&supply.to_le_bytes());
            }
            let b64 = base64::engine::general_purpose::STANDARD.encode(data);
            let keys = req["params"][0].as_array().expect("keys");
            let values: Vec<serde_json::Value> = keys
                .iter()
                .map(|_| {
                    serde_json::json!({
                        "owner": super::rpc::DLMM_PROGRAM_ID,
                        "data": [b64.clone(), "base64"]
                    })
                })
                .collect();
            let payload = serde_json::json!({
                "jsonrpc": "2.0",
                "id": req["id"],
                "result": {"value": values}
            })
            .to_string();
            http_response("200 OK", "application/json", &[], payload.as_bytes())
        });

        let ttl = Duration::from_secs(60);
        let first = get_bin_array_with_ttl(&server.url, pool, 5000, Duration::from_secs(5), ttl)
            .expect("sliced window");
        assert_eq!(first.0, 71);
        assert_eq!(first.1.len(), 41);
        assert_eq!(first.1.first().unwrap().bin_id, 4980);
        assert_eq!(first.1.last().unwrap().bin_id, 5020);
        assert_eq!(server.request_count(), 1, "single array window is one RPC");
        let request: serde_json::Value = {
            let requests = server.requests();
            serde_json::from_str(&requests[0].1).expect("request json")
        };
        assert_eq!(request["params"][0][0], pda71);
        assert_eq!(
            request["params"][1]["dataSlice"]["offset"],
            BIN_ARRAY_BINS_OFFSET + 10 * BIN_SLOT_SIZE
        );
        assert_eq!(
            request["params"][1]["dataSlice"]["length"],
            41 * BIN_SLOT_SIZE
        );

        // Same active (or still inside the cached window) within TTL = 0 RPC.
        let warm = get_bin_array_with_ttl(&server.url, pool, 5005, Duration::from_secs(5), ttl)
            .expect("cache hit");
        assert_eq!(warm.1.len(), 41);
        assert_eq!(server.request_count(), 1, "TTL cache hit issues no RPC");

        // Active moves out of the cached window → refetch (crosses arrays 71/72).
        let moved = get_bin_array_with_ttl(&server.url, pool, 5050, Duration::from_secs(5), ttl)
            .expect("refetch after moving out of window");
        assert_eq!(moved.1.len(), 41);
        assert_eq!(moved.1.first().unwrap().bin_id, 5030);
        assert_eq!(moved.1.last().unwrap().bin_id, 5070);
        assert!(server.request_count() >= 2, "moving out refetches");
        bin_window_cache_clear_for_test();

        // TS BR15 TTL clamp parity.
        assert_eq!(resolve_bin_window_cache_ttl_ms(10_000), 60_000);
        assert_eq!(resolve_bin_window_cache_ttl_ms(60_000), 120_000);
        assert_eq!(resolve_bin_window_cache_ttl_ms(600_000), 180_000);
    }

    #[test]
    fn sliced_payload_sizes_show_wire_reduction() {
        use super::rpc::{
            slice_window_for_array, ACTIVE_ID_OFFSET, DLMM_PROGRAM_ID, LB_PAIR_ACTIVE_SLICE_LEN,
            TOKEN_ACCOUNT_SLICE_LEN,
        };
        use base64::Engine as _;
        let b64 = base64::engine::general_purpose::STANDARD;

        // LbPair: full 904 B base64 vs 6 B slice base64.
        let full_lb = include_bytes!("lbpair_8eyb.bin");
        assert_eq!(full_lb.len(), 904);
        let active_slice = &full_lb[ACTIVE_ID_OFFSET..ACTIVE_ID_OFFSET + LB_PAIR_ACTIVE_SLICE_LEN];
        let lb_full_wire = serde_json::json!({
            "jsonrpc": "2.0", "id": 1,
            "result": {"context": {"slot": 1}, "value": {
                "data": [b64.encode(full_lb), "base64"],
                "owner": DLMM_PROGRAM_ID, "lamports": 1_000_000, "executable": false, "rentEpoch": 0
            }}
        })
        .to_string();
        let lb_sliced_wire = serde_json::json!({
            "jsonrpc": "2.0", "id": 1,
            "result": {"context": {"slot": 1}, "value": {
                "data": [b64.encode(active_slice), "base64"],
                "owner": DLMM_PROGRAM_ID, "lamports": 1_000_000, "executable": false, "rentEpoch": 0
            }}
        })
        .to_string();
        assert!(
            lb_sliced_wire.len() * 5 < lb_full_wire.len(),
            "lbPair wire {} vs full {}",
            lb_sliced_wire.len(),
            lb_full_wire.len()
        );

        // BinArray: old full gPA (31 accounts × 10,136 B) vs one ±20 window.
        let full_array = include_bytes!("binarray_8eyb.bin");
        assert_eq!(full_array.len(), 10_136);
        let window = slice_window_for_array(4980, 5020, 71).expect("window");
        let full_gpa_wire = serde_json::json!({
            "jsonrpc": "2.0", "id": 1,
            "result": (0..31).map(|_| serde_json::json!({
                "pubkey": "pda",
                "account": {
                    "data": [b64.encode(full_array), "base64"],
                    "owner": DLMM_PROGRAM_ID, "lamports": 1_000_000, "executable": false, "rentEpoch": 0
                }
            })).collect::<Vec<_>>()
        })
        .to_string();
        let sliced_window_wire = serde_json::json!({
            "jsonrpc": "2.0", "id": 1,
            "result": {"context": {"slot": 1}, "value": [{
                "data": [b64.encode(vec![0u8; window.length]), "base64"],
                "owner": DLMM_PROGRAM_ID, "lamports": 1_000_000, "executable": false, "rentEpoch": 0
            }]}
        })
        .to_string();
        assert!(
            sliced_window_wire.len() * 30 < full_gpa_wire.len(),
            "bin window wire {} vs full gPA {}",
            sliced_window_wire.len(),
            full_gpa_wire.len()
        );
        assert!(sliced_window_wire.len() < 9_000);

        // Wallet token account: jsonParsed JSON vs 72 B base64 slice.
        let parsed_account = serde_json::json!({
            "account": {
                "data": {"parsed": {"info": {
                    "mint": "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
                    "owner": "5rCf1DM8LjKTw4YqhnoLcngyZYeNnQqztScTogYHAS6",
                    "tokenAmount": {"amount": "123456789", "decimals": 6, "uiAmount": 123.456789, "uiAmountString": "123.456789"}
                }}, "program": "spl-token", "space": 165},
                "owner": super::rpc::TOKEN_PROGRAM_ID,
                "lamports": 2_039_280, "executable": false, "rentEpoch": 0
            }
        })
        .to_string();
        let sliced_account = serde_json::json!({
            "account": {
                "data": [b64.encode(vec![7u8; TOKEN_ACCOUNT_SLICE_LEN]), "base64"],
                "owner": super::rpc::TOKEN_PROGRAM_ID,
                "lamports": 2_039_280, "executable": false, "rentEpoch": 0
            }
        })
        .to_string();
        assert!(
            sliced_account.len() * 5 < parsed_account.len() * 4,
            "token account wire {} vs parsed {}",
            sliced_account.len(),
            parsed_account.len()
        );
        // Raw data bytes: 72 B slice vs 165 B base account (and ~60+ bytes gone).
        assert_eq!(TOKEN_ACCOUNT_SLICE_LEN, 72);
    }

    #[test]
    fn gecko_stats_fallback_is_ttl_cached() {
        super::gecko::cache_clear_for_test();
        let payload = serde_json::json!({
            "data": {"attributes": {
                "volume_usd": {"h24": "10000"},
                "reserve_in_usd": "500000",
                "pool_fee_percentage": null,
                "base_token_price_usd": "2.5"
            }}
        })
        .to_string();
        let server = StubServer::start(move |_headers, _body| {
            http_response("200 OK", "application/json", &[], payload.as_bytes())
        });
        let base = format!("{}/api/v2", server.url);
        let first = super::gecko::get_pool_stats(&base, "poolA", 0.0045, Duration::from_secs(5))
            .expect("gecko stats");
        assert_eq!(first.tvl_usd, 500_000.0);
        assert_eq!(server.request_count(), 1);
        let second = super::gecko::get_pool_stats(&base, "poolA", 0.0045, Duration::from_secs(5))
            .expect("cached gecko stats");
        assert_eq!(second.fees_24h_usd, first.fees_24h_usd);
        assert_eq!(server.request_count(), 1, "5-min cache hit issues no HTTP");
        assert_eq!(super::gecko::cache_len_for_test(), 1);
        super::gecko::cache_clear_for_test();
    }

    #[test]
    fn discovery_url_page_size_is_right_sized() {
        use super::discovery::{recurring_discovery_url, safe_meteora_page_size};
        let default = super::config::DEFAULT_METEORA_POOLS_URL;
        assert_eq!(safe_meteora_page_size(default), Some(1000));
        let capped = recurring_discovery_url(default);
        assert!(capped.contains("page_size=100"), "{capped}");
        assert!(!capped.contains("page_size=1000"), "{capped}");
        assert!(capped.contains("filter_by=is_blacklisted=false"));
        assert!(capped.contains("sort_by=tvl:desc"));
        // Operator smaller page_size kept; absent/malformed defaults to 100.
        assert_eq!(
            recurring_discovery_url("https://x.test/pools?page=1&page_size=50&x=1"),
            "https://x.test/pools?page=1&page_size=50&x=1"
        );
        assert_eq!(
            recurring_discovery_url("https://x.test/pools?page=1"),
            "https://x.test/pools?page=1&page_size=100"
        );
        assert_eq!(
            recurring_discovery_url("https://x.test/pools?page_size=bad"),
            "https://x.test/pools?page_size=100"
        );
        assert_eq!(safe_meteora_page_size("not a url"), None);
        assert_eq!(recurring_discovery_url("not a url"), "not a url");
    }
}
