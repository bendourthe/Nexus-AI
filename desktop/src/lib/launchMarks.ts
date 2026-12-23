import { invoke } from "@tauri-apps/api/core";

let enabled: Promise<boolean> | undefined;
export function launchEnabled(): Promise<boolean> {
  if (!(window as Window & { __NEXUS_LAUNCH_MARKS__?: boolean }).__NEXUS_LAUNCH_MARKS__) {
    return Promise.resolve(false);
  }
  return enabled ??= Promise.resolve().then(() => invoke<boolean>("launch_marks_enabled")).catch(() => false);
}

const sent = new Set<string>();
export async function markLaunch(name: "webview.first_paint" | "ui.input_ready" | "ui.content_live"): Promise<void> {
  const webMs = performance.now();
  if (!(await launchEnabled()) || sent.has(name)) return;
  sent.add(name);
  try { await invoke("launch_mark", { name, webMs }); } catch { /* Diagnostics must never interrupt Chat. */ }
}
