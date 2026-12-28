#!/usr/bin/env bun
/**
 * Opt-in GPU batch driver for the Blood integer kernels (dev/verification path).
 *
 * Compiles `native/blood/gpu/kernels.cu` to PTX with clang's NVPTX backend
 * (no CUDA toolkit needed) and launches it through the CUDA driver API
 * (`libcuda.so.1`) via Bun FFI. Every code path is fail-open: a missing driver,
 * device, or compiler returns `{ ok: false, reason }` so callers fall back to
 * the Blood CPU binary and then the TypeScript oracle.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const KERNEL_SOURCE = join(ROOT, "native/blood/gpu/kernels.cu");
const PTX_DIR = join(ROOT, "native/blood/.out/gpu");

const BLOCK_SIZE = 256;

const COMPUTE_CAPABILITY_MAJOR = 75;
const COMPUTE_CAPABILITY_MINOR = 76;

export interface GpuStatus {
  readonly ok: boolean;
  readonly reason?: string;
  readonly device?: string;
  readonly computeCapability?: string;
}

export interface GpuRunResult {
  readonly ok: boolean;
  readonly output?: BigUint64Array;
  readonly kernelMs?: number;
  readonly totalMs?: number;
  readonly reason?: string;
}

function openDriverHandle() {
  return dlopen("libcuda.so.1", {
    cuInit: { args: [FFIType.u32], returns: FFIType.i32 },
    cuDeviceGet: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    cuDeviceGetName: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    cuDeviceGetAttribute: { args: [FFIType.ptr, FFIType.i32, FFIType.i32], returns: FFIType.i32 },
    cuDevicePrimaryCtxRetain: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    cuCtxSetCurrent: { args: [FFIType.ptr], returns: FFIType.i32 },
    cuModuleLoadData: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    cuModuleGetFunction: {
      args: [FFIType.ptr, FFIType.ptr, FFIType.cstring],
      returns: FFIType.i32,
    },
    cuMemAlloc_v2: { args: [FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    cuMemFree_v2: { args: [FFIType.u64], returns: FFIType.i32 },
    cuMemcpyHtoD_v2: { args: [FFIType.u64, FFIType.ptr, FFIType.u64], returns: FFIType.i32 },
    cuMemcpyDtoH_v2: { args: [FFIType.ptr, FFIType.u64, FFIType.u64], returns: FFIType.i32 },
    cuLaunchKernel: {
      args: [
        FFIType.ptr,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u32,
        FFIType.u64,
        FFIType.ptr,
        FFIType.ptr,
      ],
      returns: FFIType.i32,
    },
    cuCtxSynchronize: { args: [], returns: FFIType.i32 },
  });
}

type DriverSymbols = ReturnType<typeof openDriverHandle>["symbols"];

function cudaError(code: number): string {
  return `cuda error ${code}`;
}

function openDriver(): { ok: true; symbols: DriverSymbols } | { ok: false; reason: string } {
  try {
    return { ok: true, symbols: openDriverHandle().symbols };
  } catch (error) {
    return { ok: false, reason: `libcuda unavailable: ${String(error)}` };
  }
}

interface DeviceInfo {
  readonly device: number;
  readonly deviceName: string;
  readonly capability: string;
}

function readDeviceInfo(
  symbols: DriverSymbols,
): { ok: true; info: DeviceInfo } | { ok: false; reason: string } {
  const device = new Int32Array(1);
  const rcDevice = symbols.cuDeviceGet(ptr(device), 0);
  if (rcDevice !== 0) return { ok: false, reason: `cuDeviceGet: ${cudaError(rcDevice)}` };
  const deviceId = device[0] ?? 0;
  const nameBuffer = new Uint8Array(128);
  symbols.cuDeviceGetName(ptr(nameBuffer), 128, deviceId);
  const deviceName = new TextDecoder().decode(nameBuffer).replace(/\0.*$/s, "");
  const major = new Int32Array(1);
  const minor = new Int32Array(1);
  symbols.cuDeviceGetAttribute(ptr(major), COMPUTE_CAPABILITY_MAJOR, deviceId);
  symbols.cuDeviceGetAttribute(ptr(minor), COMPUTE_CAPABILITY_MINOR, deviceId);
  return {
    ok: true,
    info: { device: deviceId, deviceName, capability: `${major[0] ?? 0}${minor[0] ?? 0}` },
  };
}

function compilePtx(
  computeCapability: string,
): { ok: true; ptx: string } | { ok: false; reason: string } {
  if (!existsSync(KERNEL_SOURCE))
    return { ok: false, reason: `kernel source missing: ${KERNEL_SOURCE}` };
  const ptxPath = join(PTX_DIR, `kernels-sm${computeCapability}.ptx`);
  const fresh = existsSync(ptxPath) && statSync(ptxPath).mtimeMs >= statSync(KERNEL_SOURCE).mtimeMs;
  if (!fresh) {
    try {
      mkdirSync(PTX_DIR, { recursive: true });
      execFileSync(
        "clang",
        [
          "-x",
          "cuda",
          "--cuda-device-only",
          `--cuda-gpu-arch=sm_${computeCapability}`,
          "-nocudalib",
          "-nocudainc",
          "-include",
          "__clang_cuda_builtin_vars.h",
          "-O3",
          "-S",
          KERNEL_SOURCE,
          "-o",
          ptxPath,
        ],
        { encoding: "utf8", timeout: 120_000, stdio: "pipe" },
      );
    } catch (error) {
      return { ok: false, reason: `clang PTX build failed: ${String(error).slice(0, 300)}` };
    }
  }
  const ptx = readFileSync(ptxPath, "utf8");
  if (ptx.length === 0) return { ok: false, reason: "empty PTX output" };
  return { ok: true, ptx };
}

interface DeviceBuffers {
  input: bigint;
  output: bigint;
  inputBytes: number;
  outputBytes: number;
}

interface Session {
  readonly symbols: DriverSymbols;
  readonly module: bigint;
  readonly functions: Map<string, bigint>;
  buffers: DeviceBuffers | null;
}

let cachedStatus: GpuStatus | null = null;
let session: Session | null = null;

function loadModule(
  symbols: DriverSymbols,
  ptx: string,
): { ok: true; module: bigint } | { ok: false; reason: string } {
  const ptxBytes = new TextEncoder().encode(`${ptx}\0`);
  const module = new BigUint64Array(1);
  const rc = symbols.cuModuleLoadData(ptr(module), ptr(ptxBytes));
  if (rc !== 0) return { ok: false, reason: `cuModuleLoadData: ${cudaError(rc)}` };
  return { ok: true, module: module[0] ?? 0n };
}

function retainContext(
  symbols: DriverSymbols,
  device: number,
): { ok: true } | { ok: false; reason: string } {
  const ctx = new BigUint64Array(1);
  const rcCtx = symbols.cuDevicePrimaryCtxRetain(ptr(ctx), device);
  if (rcCtx !== 0) return { ok: false, reason: `cuDevicePrimaryCtxRetain: ${cudaError(rcCtx)}` };
  const rcSet = symbols.cuCtxSetCurrent(ctx[0] ?? 0n);
  if (rcSet !== 0) return { ok: false, reason: `cuCtxSetCurrent: ${cudaError(rcSet)}` };
  return { ok: true };
}

function initSession(): { ok: true; session: Session } | { ok: false; reason: string } {
  if (session !== null) return { ok: true, session };
  const opened = openDriver();
  if (!opened.ok) return opened;
  const symbols = opened.symbols;
  const rc = symbols.cuInit(0);
  if (rc !== 0) return { ok: false, reason: `cuInit: ${cudaError(rc)}` };
  const info = readDeviceInfo(symbols);
  if (!info.ok) return info;
  const built = compilePtx(info.info.capability);
  if (!built.ok) return built;
  const context = retainContext(symbols, info.info.device);
  if (!context.ok) return context;
  const loaded = loadModule(symbols, built.ptx);
  if (!loaded.ok) return loaded;
  session = {
    symbols,
    module: loaded.module,
    functions: new Map(),
    buffers: null,
  };
  cachedStatus = {
    ok: true,
    device: info.info.deviceName,
    computeCapability: info.info.capability,
  };
  return { ok: true, session };
}

/** Probes the GPU + PTX build without throwing; callers fall back on `ok: false`. */
export function gpuStatus(): GpuStatus {
  if (cachedStatus !== null) return cachedStatus;
  const ready = initSession();
  const status: GpuStatus = ready.ok
    ? (cachedStatus ?? { ok: true })
    : { ok: false, reason: ready.reason };
  cachedStatus = status;
  return status;
}

function getFunction(
  current: Session,
  name: string,
): { ok: true; handle: bigint } | { ok: false; reason: string } {
  const cached = current.functions.get(name);
  if (cached !== undefined) return { ok: true, handle: cached };
  const fn = new BigUint64Array(1);
  const rc = current.symbols.cuModuleGetFunction(ptr(fn), current.module, name);
  if (rc !== 0) return { ok: false, reason: `cuModuleGetFunction(${name}): ${cudaError(rc)}` };
  const handle = fn[0] ?? 0n;
  current.functions.set(name, handle);
  return { ok: true, handle };
}

function ensureBuffers(
  current: Session,
  inputBytes: number,
  outputBytes: number,
): { ok: true; buffers: DeviceBuffers } | { ok: false; reason: string } {
  const existing = current.buffers;
  if (
    existing !== null &&
    existing.inputBytes >= inputBytes &&
    existing.outputBytes >= outputBytes
  ) {
    return { ok: true, buffers: existing };
  }
  if (existing !== null) {
    current.symbols.cuMemFree_v2(existing.input);
    current.symbols.cuMemFree_v2(existing.output);
    current.buffers = null;
  }
  const input = new BigUint64Array(1);
  const output = new BigUint64Array(1);
  const rcIn = current.symbols.cuMemAlloc_v2(ptr(input), BigInt(inputBytes));
  if (rcIn !== 0) return { ok: false, reason: `cuMemAlloc(input): ${cudaError(rcIn)}` };
  const rcOut = current.symbols.cuMemAlloc_v2(ptr(output), BigInt(outputBytes));
  if (rcOut !== 0) return { ok: false, reason: `cuMemAlloc(output): ${cudaError(rcOut)}` };
  const buffers: DeviceBuffers = {
    input: input[0] ?? 0n,
    output: output[0] ?? 0n,
    inputBytes,
    outputBytes,
  };
  current.buffers = buffers;
  return { ok: true, buffers };
}

function launchKernel(
  current: Session,
  handle: bigint,
  buffers: DeviceBuffers,
  rows: number,
): { ok: true; kernelMs: number } | { ok: false; reason: string } {
  const params = new BigUint64Array(3);
  const pIn = new BigUint64Array(1);
  const pOut = new BigUint64Array(1);
  const pN = new Uint32Array(1);
  pIn[0] = buffers.input;
  pOut[0] = buffers.output;
  pN[0] = rows;
  params[0] = BigInt(ptr(pIn));
  params[1] = BigInt(ptr(pOut));
  params[2] = BigInt(ptr(pN));
  const grid = Math.ceil(rows / BLOCK_SIZE);
  const started = performance.now();
  const rcLaunch = current.symbols.cuLaunchKernel(
    handle,
    grid,
    1,
    1,
    BLOCK_SIZE,
    1,
    1,
    0,
    0n,
    ptr(params),
    0,
  );
  if (rcLaunch !== 0) return { ok: false, reason: `cuLaunchKernel: ${cudaError(rcLaunch)}` };
  const rcSync = current.symbols.cuCtxSynchronize();
  if (rcSync !== 0) return { ok: false, reason: `cuCtxSynchronize: ${cudaError(rcSync)}` };
  return { ok: true, kernelMs: performance.now() - started };
}

/**
 * Runs one packed batch (`rows` rows × `inColumns` u64) through a PTX entry.
 * Returns the flat `rows * outColumns` u64 output, or `{ ok: false }` on any
 * driver error so the caller fails open to CPU.
 */
export function runGpuBatch(
  kernel: string,
  input: BigUint64Array,
  rows: number,
  inColumns: number,
  outColumns: number,
): GpuRunResult {
  if (rows <= 0) return { ok: false, reason: "empty batch" };
  if (input.length !== rows * inColumns) {
    return { ok: false, reason: `input length ${input.length} != ${rows}x${inColumns}` };
  }
  const ready = initSession();
  if (!ready.ok) return { ok: false, reason: ready.reason };
  const current = ready.session;
  const fn = getFunction(current, kernel);
  if (!fn.ok) return { ok: false, reason: fn.reason };
  const inputBytes = rows * inColumns * 8;
  const outputBytes = rows * outColumns * 8;
  const buffers = ensureBuffers(current, inputBytes, outputBytes);
  if (!buffers.ok) return { ok: false, reason: buffers.reason };
  const started = performance.now();
  const rcHost = current.symbols.cuMemcpyHtoD_v2(
    buffers.buffers.input,
    ptr(input),
    BigInt(inputBytes),
  );
  if (rcHost !== 0) return { ok: false, reason: `cuMemcpyHtoD: ${cudaError(rcHost)}` };
  const launched = launchKernel(current, fn.handle, buffers.buffers, rows);
  if (!launched.ok) return { ok: false, reason: launched.reason };
  const output = new BigUint64Array(rows * outColumns);
  const rcBack = current.symbols.cuMemcpyDtoH_v2(
    ptr(output),
    buffers.buffers.output,
    BigInt(outputBytes),
  );
  if (rcBack !== 0) return { ok: false, reason: `cuMemcpyDtoH: ${cudaError(rcBack)}` };
  return { ok: true, output, kernelMs: launched.kernelMs, totalMs: performance.now() - started };
}
