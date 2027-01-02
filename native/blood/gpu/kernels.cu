// Prism integer kernels: GPU batch mirrors of the Blood kernel families
// (`pool-score`, `config-units`, `fee-il`) for the opt-in GPU dev path.
//
// Every function here is a line-for-line port of the matching `.blood` kernel
// with identical unsigned 64-bit wrapping arithmetic, so the GPU answer is
// bit-identical to the Blood CPU binary on the same rows. Compiled to PTX by
// `clang -x cuda --cuda-device-only` (no CUDA toolkit needed) and launched via
// the CUDA driver API; see `scripts/blood/gpu-cuda.ts` and `docs/blood-gpu.md`.
//
// Row layout: flat little-endian u64 columns, row-major (`in[row * COLS + k]`);
// booleans are 0/1. Outputs use the same flat layout.
#define __global__ __attribute__((global))
#define __device__ __attribute__((device))

typedef unsigned long long u64;
typedef long long i64;

// ─── Shared helpers ──────────────────────────────────────────────────────────

__device__ static u64 min_u64(u64 a, u64 b) {
  return a < b ? a : b;
}

__device__ static u64 max_u64(u64 a, u64 b) {
  return a > b ? a : b;
}

// ─── pool-score (native/blood/pool_score_kernels.blood) ─────────────────────

// Input columns (12): depth_known, depth_usd, turnover_milli, fee_bps,
// fee_ceiling_bps, fees_measured, age_known, age_hours, snapshots_provided,
// valid_snapshots, volume24h_usd, weighted_centi.
// Output columns (2): penaltyBps, finalCenti.
extern "C" __global__ void pool_score_batch(const u64 *in, u64 *out, unsigned int n) {
  unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  const u64 *r = in + (u64)i * 12;
  u64 depth_known = r[0];
  u64 depth_usd = r[1];
  u64 turnover_milli = r[2];
  u64 fee_bps = r[3];
  u64 fee_ceiling_bps = r[4];
  u64 fees_measured = r[5];
  u64 age_known = r[6];
  u64 age_hours = r[7];
  u64 snapshots_provided = r[8];
  u64 valid_snapshots = r[9];
  u64 volume24h_usd = r[10];
  u64 weighted_centi = r[11];

  u64 thin = !depth_known ? 10000ULL : (depth_usd < 1000ULL ? 2500ULL : (depth_usd < 5000ULL ? 7500ULL : 10000ULL));
  u64 turnover = turnover_milli > 10000ULL ? 5000ULL : (turnover_milli > 5000ULL ? 7500ULL : 10000ULL);
  u64 fee = (fees_measured && (fee_bps < 2ULL || fee_ceiling_bps < fee_bps)) ? 6000ULL : 10000ULL;
  u64 wash = (depth_known && depth_usd < 5000ULL && volume24h_usd > 100000ULL) ? 5000ULL : 10000ULL;
  u64 young = !age_known ? 10000ULL : (age_hours < 1ULL ? 7000ULL : (age_hours < 24ULL ? 8500ULL : 10000ULL));
  u64 history = (snapshots_provided && valid_snapshots < 2ULL) ? 9000ULL : 10000ULL;

  u64 bps = min_u64(min_u64(thin, turnover), min_u64(min_u64(fee, wash), min_u64(young, history)));
  u64 final_centi = min_u64(10000ULL, weighted_centi * bps / 10000ULL);
  out[i * 2] = bps;
  out[i * 2 + 1] = final_centi;
}

// ─── config-units (native/blood/config_units_kernels.blood) ─────────────────

// Volatility input columns (3): stddev_milli_bins, bin_step_bps, threshold_bps.
// Volatility output columns (2): price_bps_milli, high.
extern "C" __global__ void config_units_volatility_batch(const u64 *in, u64 *out, unsigned int n) {
  unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  const u64 *r = in + (u64)i * 3;
  u64 price = r[0] * r[1];
  u64 high = r[2] * 1000ULL <= price ? 1ULL : 0ULL;
  out[i * 2] = price;
  out[i * 2 + 1] = high;
}

// Cycle input columns (2): duration_ms, cycle_ms.
// Cycle output columns (1): effective_cycles.
extern "C" __global__ void config_units_cycles_batch(const u64 *in, u64 *out, unsigned int n) {
  unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  const u64 *r = in + (u64)i * 2;
  u64 duration_ms = r[0];
  u64 cycle_ms = r[1];
  u64 cycles;
  if (duration_ms == 0ULL) {
    cycles = 0ULL;
  } else if (cycle_ms == 0ULL) {
    cycles = 2ULL;
  } else {
    u64 ceil_div = (duration_ms + cycle_ms - 1ULL) / cycle_ms;
    cycles = ceil_div < 2ULL ? 2ULL : ceil_div;
  }
  out[i] = cycles;
}

// ─── fee-il (native/blood/fee_il_kernels.blood) ─────────────────────────────

#define PPM 1000000ULL
#define PPB 1000000000ULL
#define PPT 1000000000000ULL
#define FEMTO 1000000000000000ULL
#define RATIO_SCALE 1000000000000ULL
#define DAILY_IL_CAP 1000000000000000000ULL
#define MAX_RATIO_PPB 20000000000ULL
#define FINE_T_LIMIT 1000000000ULL
#define EXIT_FLOOR_PPB 500000000ULL

__device__ static u64 fee_mul_div(u64 a, u64 b, u64 c) {
  if (c == 0ULL) return 0ULL;
  u64 q = a / c;
  u64 r = a % c;
  u64 acc = 0ULL;
  u64 rem = 0ULL;
  for (unsigned int i = 0; i < 64; i++) {
    unsigned int shift = 63 - i;
    u64 bit = (b >> shift) & 1ULL;
    u64 add = bit == 1ULL ? r : 0ULL;
    u64 t = rem * 2ULL + add;
    acc = acc * 2ULL + t / c;
    rem = t % c;
  }
  return q * b + acc;
}

__device__ static u64 fee_mul_div_capped(u64 a, u64 b, u64 c, u64 cap) {
  if (c == 0ULL) return cap;
  u64 q = a / c;
  if (q > 0ULL) {
    if (b > cap / q) return cap;
  }
  u64 r = a % c;
  u64 acc = 0ULL;
  u64 rem = 0ULL;
  for (unsigned int i = 0; i < 64; i++) {
    unsigned int shift = 63 - i;
    u64 bit = (b >> shift) & 1ULL;
    u64 add = bit == 1ULL ? r : 0ULL;
    u64 t = rem * 2ULL + add;
    if (acc > cap / 2ULL) {
      if (acc * 2ULL > cap) return cap;
    }
    u64 next = acc * 2ULL + t / c;
    if (next > cap) return cap;
    acc = next;
    rem = t % c;
  }
  u64 result = q * b + acc;
  return result > cap ? cap : result;
}

__device__ static u64 fee_isqrt(u64 n_in) {
  u64 n = n_in;
  u64 res = 0ULL;
  u64 bit = 1ULL << 62;
  while (bit > n) bit >>= 2;
  while (bit != 0ULL) {
    if (n >= res + bit) {
      n -= res + bit;
      res = (res >> 1) + bit;
    } else {
      res >>= 1;
    }
    bit >>= 2;
  }
  return res;
}

__device__ static u64 fee_clamp_u64(u64 v, u64 lo, u64 hi) {
  return min_u64(max_u64(v, lo), hi);
}

__device__ static u64 fee_daily_il_femto(
    u64 ratio_ppt, u64 elapsed_ms, u64 conc_ppb, u64 bin_step, u64 has_drift) {
  u64 r_ppt = has_drift ? fee_clamp_u64(ratio_ppt, PPT / 2ULL, 2ULL * PPT) : PPT + bin_step * PPB;
  u64 r_ppb = (r_ppt + 500ULL) / 1000ULL;
  u64 s = fee_isqrt(r_ppb * PPB);
  u64 one_plus_r = PPB + r_ppb;
  u64 one_plus_s = PPB + s;
  u64 one_plus_s2 = one_plus_s * one_plus_s;
  i64 t_ppt = (i64)r_ppt - (i64)PPT;
  u64 mag = t_ppt < 0 ? (u64)(0 - t_ppt) : (u64)t_ppt;
  u64 il_femto;
  if (mag <= FINE_T_LIMIT) {
    u64 inner = fee_mul_div(mag * mag, PPB, one_plus_r);
    il_femto = fee_mul_div(inner, PPB, one_plus_s2);
  } else {
    u64 t_ppb = (mag + 500ULL) / 1000ULL;
    u64 inner = fee_mul_div(t_ppb * t_ppb, PPB, one_plus_r);
    il_femto = fee_mul_div(inner, FEMTO, one_plus_s2);
  }
  u64 il_conc = fee_mul_div(il_femto, conc_ppb, PPB);
  if (!has_drift) return il_conc;
  if (elapsed_ms == 0ULL) return DAILY_IL_CAP;
  u64 cyc_micro = fee_mul_div(86400000ULL, PPM, elapsed_ms);
  return fee_mul_div_capped(il_conc, cyc_micro, PPM, DAILY_IL_CAP);
}

__device__ static i64 fee_compare_ratio(
    u64 fees_micro_usd, u64 tvl_micro_usd, u64 ratio_ppt, u64 elapsed_ms, u64 conc_ppb, u64 bin_step,
    u64 has_drift, u64 threshold_ppb) {
  if (tvl_micro_usd == 0ULL) return threshold_ppb == 0ULL ? 0 : -1;
  u64 daily = fee_daily_il_femto(ratio_ppt, elapsed_ms, conc_ppb, bin_step, has_drift);
  if (daily == 0ULL) {
    u64 ratio_ppb = fees_micro_usd > 0ULL ? MAX_RATIO_PPB : 0ULL;
    if (ratio_ppb < threshold_ppb) return -1;
    if (ratio_ppb > threshold_ppb) return 1;
    return 0;
  }
  u64 fee_tvl = fee_mul_div(fees_micro_usd, RATIO_SCALE, tvl_micro_usd);
  u64 thr_scaled = fee_mul_div(threshold_ppb, daily, PPT);
  if (threshold_ppb < MAX_RATIO_PPB) {
    if (fee_tvl < thr_scaled) return -1;
    if (fee_tvl > thr_scaled) return 1;
    return 0;
  }
  if (threshold_ppb > MAX_RATIO_PPB) return -1;
  u64 cap_scaled = fee_mul_div(MAX_RATIO_PPB, daily, PPT);
  return fee_tvl >= cap_scaled ? 0 : -1;
}

// Input columns (13): fees_micro_usd, tvl_micro_usd, ratio_ppt, elapsed_ms, conc_ppb,
// has_drift, bin_step, min_fee_il_ppb, candidate_threshold_ppb, fees_measured,
// mature, bin_utilization_known, il_protection_enabled.
// Output columns (3): exitFires, enterBlocked, candidatePasses.
extern "C" __global__ void fee_il_batch(const u64 *in, u64 *out, unsigned int n) {
  unsigned int i = blockIdx.x * blockDim.x + threadIdx.x;
  if (i >= n) return;
  const u64 *r = in + (u64)i * 13;
  u64 fees_micro_usd = r[0];
  u64 tvl_micro_usd = r[1];
  u64 ratio_ppt = r[2];
  u64 elapsed_ms = r[3];
  u64 conc_ppb = r[4];
  u64 has_drift = r[5];
  u64 bin_step = r[6];
  u64 min_fee_il_ppb = r[7];
  u64 candidate_threshold_ppb = r[8];
  u64 fees_measured = r[9];
  u64 mature = r[10];
  u64 bin_known = r[11];
  u64 il_protection_enabled = r[12];

  u64 exit_fires = (fees_measured && mature && bin_known)
      ? (fee_compare_ratio(fees_micro_usd, tvl_micro_usd, ratio_ppt, elapsed_ms, conc_ppb, bin_step,
                           has_drift, EXIT_FLOOR_PPB) < 0)
      : 0;
  u64 enter_blocked = (il_protection_enabled && fees_measured)
      ? (fee_compare_ratio(fees_micro_usd, tvl_micro_usd, ratio_ppt, elapsed_ms, conc_ppb, bin_step,
                           has_drift, min_fee_il_ppb) < 0)
      : 0;
  u64 candidate_passes = !fees_measured
      ? 1
      : (fee_compare_ratio(fees_micro_usd, tvl_micro_usd, ratio_ppt, elapsed_ms, conc_ppb, bin_step,
                           has_drift, candidate_threshold_ppb) > 0);
  out[i * 3] = exit_fires ? 1ULL : 0ULL;
  out[i * 3 + 1] = enter_blocked ? 1ULL : 0ULL;
  out[i * 3 + 2] = candidate_passes ? 1ULL : 0ULL;
}
