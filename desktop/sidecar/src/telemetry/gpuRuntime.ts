// v2.2.0 Phase 2 (2.4) -- real GPU telemetry for the desktop status widget.
//
// `core/telemetry/GpuTelemetrySource` and its `nvidia-smi` / `system_profiler`
// parsers have existed since v1.0.0 Phase 8 but were NEVER constructed in
// production: the renderer ran `createMockTelemetryStream`, so the status card
// showed a fabricated "Gemma 4 7B Active / GPU 41%" on machines where nothing
// was loaded and no NVIDIA adapter existed. This module supplies the missing
// query function and exposes one memoized source behind the `gpu.sample` IPC.
//
// Deliberately poll-based: `telemetry.subscribe` is declared but unimplemented
// in the protocol, and adding a push channel would mean a Tauri Channel
// plumbing change. The renderer polls at the same 2 s cadence the mock used.

import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import * as os from "node:os";

import {
  GpuTelemetrySource,
  buildCpuFallbackSample,
  parseAppleSystemProfiler,
  parseNvidiaSmiCsv,
  type ActiveJobProvider,
  type GpuQueryResult,
  type GpuTelemetrySample,
} from "../../../../core/telemetry/GpuTelemetrySource.js";
import { InProcessTelemetryBus, type TelemetryBus } from "../../../../core/telemetry/TelemetryBus.js";

/** Hard cap so a wedged vendor tool cannot stall the sample. */
const QUERY_TIMEOUT_MS = 4000;

const NVIDIA_SMI_ARGS = [
  "--query-gpu=utilization.gpu,memory.total,memory.free,name",
  "--format=csv,noheader,nounits",
] as const;

/** Same fallback the installer uses when nvidia-smi is missing from PATH. */
export const WINDOWS_NVIDIA_SMI = "C:\\Windows\\System32\\nvidia-smi.exe";

function run(command: string, args: readonly string[]): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      command,
      [...args],
      { timeout: QUERY_TIMEOUT_MS, windowsHide: true },
      (err, stdout) => {
        if (err) {
          resolve(null);
          return;
        }
        resolve(stdout);
      },
    );
  });
}

/**
 * Query the host GPU. NVIDIA first (Windows/Linux/eGPU), then Apple Silicon,
 * then a CPU/system-RAM fallback. Returns null only when even the fallback
 * cannot be built, which the caller reports as "unavailable" rather than
 * inventing a plausible-looking sample.
 */
export async function queryHostGpu(
  exec: (cmd: string, args: readonly string[]) => Promise<string | null> = run,
  platform: NodeJS.Platform = process.platform,
  stream: NvidiaSmiStream | null = _stream,
): Promise<GpuQueryResult | null> {
  // v2.17.0 T043 (DF-187): prefer the long-lived stream's latest reading.
  const streamed = stream?.latest();
  if (streamed) return streamed;
  const commands =
    platform === "win32" ? ["nvidia-smi", WINDOWS_NVIDIA_SMI] : ["nvidia-smi"];
  for (const command of commands) {
    const smi = await exec(command, [...NVIDIA_SMI_ARGS]); // nexus: console-window-ok injected runner, not a child process call
    if (smi) {
      const parsed = parseNvidiaSmiCsv(smi);
      if (parsed) return parsed;
    }
  }

  if (platform === "darwin") {
    // v2.17.0 T043 (DF-187): `-json` is required -- the parser reads JSON, so
    // without it every Mac fell back to the CPU sample. Apple GPUs share
    // system memory, so "free" is the system's free memory, not the total.
    const profile = await exec("system_profiler", ["SPDisplaysDataType", "-json"]); // nexus: console-window-ok injected runner, not a child process call
    if (profile) {
      const totalRamGB = os.totalmem() / 2 ** 30;
      const parsed = parseAppleSystemProfiler(profile, totalRamGB);
      if (parsed) return { ...parsed, freeVramGB: Math.round((os.freemem() / 2 ** 30) * 100) / 100 };
    }
  }

  // No discrete GPU telemetry: report the host honestly as a CPU device with
  // real system-RAM numbers, so the widget can say "no GPU detected".
  return buildCpuFallbackSample(
    "CPU (no GPU detected)",
    os.totalmem() / 2 ** 30,
    os.freemem() / 2 ** 30,
  );
}

// ---------------------------------------------------------------------------
// v2.17.0 T043 (DF-187): long-lived nvidia-smi stream
// ---------------------------------------------------------------------------

/** A reading older than this is stale; callers fall back to a one-shot query. */
export const STREAM_STALE_MS = 5_000;
/** Restart backoff: 1 s doubling to 30 s; at most 5 restarts per 5 minutes. */
const RESTART_BASE_MS = 1_000;
const RESTART_MAX_MS = 30_000;
const RESTART_BUDGET = 5;
const RESTART_WINDOW_MS = 5 * 60_000;

type Spawn = (command: string, args: readonly string[]) => ChildProcess;

/**
 * One `nvidia-smi ... -lms <interval>` process that prints a CSV line per
 * interval. The newest parsed line is kept with its time. An unexpected exit
 * restarts it with backoff, bounded to a restart budget; after the budget is
 * spent the stream stays down and callers use one-shot queries. `stop()` ends
 * the process (and its tree on Windows) and prevents restarts.
 */
export class NvidiaSmiStream {
  private _child: ChildProcess | null = null;
  private _latest: { result: GpuQueryResult; at: number } | null = null;
  private _stopped = false;
  private _restarts: number[] = [];
  private _timer: NodeJS.Timeout | null = null;
  private _buffer = "";
  /** Exits observed (for diagnostics and tests). */
  exits = 0;
  /** Set once the restart budget is spent. */
  gaveUp = false;

  constructor(
    private readonly _command: string,
    private readonly _intervalMs = 1_000,
    private readonly _spawn: Spawn = (command, args) =>
      spawn(command, [...args], { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] }),
    private readonly _now: () => number = Date.now,
  ) {}

  start(): void {
    if (this._child || this._stopped) return;
    let child: ChildProcess;
    try {
      child = this._spawn(this._command, [...NVIDIA_SMI_ARGS, `-lms`, String(this._intervalMs)]);
    } catch {
      this._scheduleRestart();
      return;
    }
    this._child = child;
    child.stdout?.on("data", (chunk: Buffer) => {
      this._buffer += chunk.toString("utf8");
      const lines = this._buffer.split(/\r?\n/);
      this._buffer = lines.pop() ?? "";
      for (const line of lines) {
        const parsed = line.trim() ? parseNvidiaSmiCsv(line) : null;
        if (parsed) this._latest = { result: parsed, at: this._now() };
      }
    });
    child.on("error", () => undefined);
    child.on("exit", () => {
      this.exits += 1;
      if (this._child === child) this._child = null;
      this._buffer = "";
      if (!this._stopped) this._scheduleRestart();
    });
  }

  private _scheduleRestart(): void {
    const now = this._now();
    this._restarts = this._restarts.filter((t) => now - t < RESTART_WINDOW_MS);
    if (this._restarts.length >= RESTART_BUDGET) {
      this.gaveUp = true;
      return;
    }
    const delay = Math.min(RESTART_MAX_MS, RESTART_BASE_MS * 2 ** this._restarts.length);
    this._restarts.push(now);
    this._timer = setTimeout(() => {
      this._timer = null;
      this.start();
    }, delay);
    this._timer.unref?.();
  }

  /** Newest reading when it is fresh, else null. */
  latest(): GpuQueryResult | null {
    if (!this._latest || this._now() - this._latest.at > STREAM_STALE_MS) return null;
    return this._latest.result;
  }

  get pid(): number | undefined {
    return this._child?.pid;
  }

  stop(): void {
    this._stopped = true;
    if (this._timer) clearTimeout(this._timer);
    this._timer = null;
    const child = this._child;
    this._child = null;
    if (!child?.pid) return;
    if (process.platform === "win32") {
      spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 5_000 });
    } else {
      child.kill("SIGKILL");
    }
  }
}

let _stream: NvidiaSmiStream | null = null;

/**
 * Start the long-lived stream when an NVIDIA GPU answers a one-shot query.
 * Returns the stream, or null on hosts without nvidia-smi (Apple, CPU).
 */
export async function startGpuTelemetryStream(
  exec: (cmd: string, args: readonly string[]) => Promise<string | null> = run,
  platform: NodeJS.Platform = process.platform,
): Promise<NvidiaSmiStream | null> {
  if (_stream) return _stream;
  const commands = platform === "win32" ? ["nvidia-smi", WINDOWS_NVIDIA_SMI] : ["nvidia-smi"];
  for (const command of commands) {
    const once = await exec(command, [...NVIDIA_SMI_ARGS]); // nexus: console-window-ok injected runner; the default execFile runner sets windowsHide
    if (once && parseNvidiaSmiCsv(once)) {
      _stream = new NvidiaSmiStream(command);
      _stream.start();
      return _stream;
    }
  }
  return null;
}

/** Stop the stream (sidecar shutdown). */
export function stopGpuTelemetry(): void {
  _stream?.stop();
  _stream = null;
}

/**
 * Device capacity in GB from the newest reading (stream, else the last
 * sample), for the scheduler's VRAM ceiling. Null before any reading.
 */
export function latestGpuCapacityGB(): number | null {
  const streamed = _stream?.latest();
  if (streamed) return streamed.totalVramGB;
  return _lastSample?.totalVramGB ?? null;
}

let _source: GpuTelemetrySource | null = null;
let _lastSample: GpuTelemetrySample | null = null;
let _activeJob: ActiveJobProvider | null = null;
let _telemetry: TelemetryBus | null = null;

/**
 * v2.17.0 T043 (DF-78): feed the sample with the scheduler's active model and
 * queue depth, and publish `gpu.sample` on the sidecar's shared bus. Call
 * before the first sample.
 */
export function configureGpuTelemetry(opts: { activeJob: ActiveJobProvider; telemetry?: TelemetryBus }): void {
  _activeJob = opts.activeJob;
  _telemetry = opts.telemetry ?? null;
  _source?.stop();
  _source = null;
}

/** The process-wide telemetry source, built on first use. */
export function gpuTelemetrySource(): GpuTelemetrySource {
  if (!_source) {
    _source = new GpuTelemetrySource({
      telemetry: _telemetry ?? new InProcessTelemetryBus(),
      query: () => queryHostGpu(),
      ...(_activeJob ? { activeJobProvider: _activeJob } : {}),
    });
  }
  return _source;
}

/** Test seam: drop the memoized source. */
export function resetGpuTelemetrySource(): void {
  _source?.stop();
  _source = null;
  _activeJob = null;
  _telemetry = null;
  _lastSample = null;
}

export interface GpuSampleReply {
  /** Null when no sample could be taken at all (widget shows "unavailable"). */
  sample: GpuTelemetrySample | null;
}

/** Backs the `gpu.sample` IPC method. */
export async function sampleGpu(): Promise<GpuSampleReply> {
  try {
    const sample = await gpuTelemetrySource().sampleNow();
    if (sample) _lastSample = sample;
    return { sample };
  } catch {
    return { sample: null };
  }
}
