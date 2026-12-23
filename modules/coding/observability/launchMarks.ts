import { performance } from "node:perf_hooks";
import { extensionLaunchNames } from "../../../core/telemetry/launchNames.js";

export function createLaunchMarks(
  enabled: boolean, build: string, write: (line: string) => void,
): { record(name: string): void; flush(reason?: string): void } {
  const marks = new Map<string, number>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let flushed = false;
  let warned = false;

  function flush(reason = "panel not opened"): void {
    if (!enabled || flushed) return;
    flushed = true;
    clearTimeout(timer);
    const line = JSON.stringify({
      channel: "extension", build, wallClockStart: Math.floor(performance.timeOrigin),
      milestones: Object.fromEntries(extensionLaunchNames.map(name => [name, marks.get(name) ?? null])),
      reasons: Object.fromEntries(extensionLaunchNames.filter(name => !marks.has(name)).map(name => [name, reason])),
    });
    process.stderr.write("[nexus-launch] " + line + "\n");
    try { write(line); } catch { process.stderr.write("[nexus-launch] log unavailable\n"); }
  }

  function record(name: string): void {
    if (!enabled || flushed || marks.has(name)) return;
    if (!extensionLaunchNames.includes(name)) {
      if (!warned) process.stderr.write("[nexus-launch] unknown milestone\n");
      warned = true;
      return;
    }
    marks.set(name, Math.round(performance.now() * 1000));
    if (marks.size === extensionLaunchNames.length) flush();
    else if (name === "ext.activate_end") {
      timer = setTimeout(() => flush(), 60_000);
      timer.unref?.();
    }
  }
  return { record, flush };
}

let active: ReturnType<typeof createLaunchMarks> | undefined;

export async function measureActivation<T>(build: string, write: (line: string) => void, activate: () => Promise<T>): Promise<T> {
  // This is a process diagnostic switch, independent of VS Code settings.
  if (process.env.NEXUS_LAUNCH_MARKS !== "1") return activate();
  const run = createLaunchMarks(true, build, write);
  active = run;
  run.record("ext.activate_start");
  let completed = false;
  try {
    const result = await activate();
    completed = true;
    return result;
  } finally {
    if (completed) run.record("ext.activate_end");
    else run.flush("activation failed");
  }
}

export function markPanelReady(): void { active?.record("ext.panel_ready"); }
export function flushLaunchMarks(): void { active?.flush(); }
