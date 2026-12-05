/**
 * v2.17.0 T115 (DF-308): one visibility signal and one frame budget for every
 * decorative animation loop.
 *
 * Measured on a 360 Hz laptop display, the idle shell spent about two CPU
 * cores animating: the loops ran once per display refresh, and minimizing the
 * window did not pause them because WebView2 kept `document.hidden` false.
 *
 * - `isWindowHidden()` is true when the page is hidden OR the native window
 *   is minimized or not visible (asked through the Tauri window API on resize,
 *   focus, blur and visibility changes).
 * - `createFrameLimiter()` lets a loop draw at most `MOTION_FPS` times per
 *   second whatever the display refresh, and reports how many 60 Hz steps
 *   passed so step-based motion keeps its designed speed.
 */

/** Decorative animation never draws faster than this, on any display. */
export const MOTION_FPS = 30;
const FRAME_INTERVAL_MS = 1000 / MOTION_FPS;
const DESIGN_STEP_MS = 1000 / 60;
/** Upper bound on catch-up steps after a long gap, so motion never jumps. */
const MAX_CATCH_UP_STEPS = 4;

export interface FrameLimiter {
  /** 0 when this animation frame should be skipped, else the 60 Hz steps to advance (1..4). */
  next(now: number): number;
}

export function createFrameLimiter(): FrameLimiter {
  let last: number | null = null;
  return {
    next(now: number): number {
      if (last === null) {
        last = now;
        return 1;
      }
      const elapsed = now - last;
      if (elapsed < FRAME_INTERVAL_MS - 0.5) return 0;
      last = now;
      return Math.max(1, Math.min(MAX_CATCH_UP_STEPS, Math.round(elapsed / DESIGN_STEP_MS)));
    },
  };
}

type Listener = (hidden: boolean) => void;
const listeners = new Set<Listener>();
let nativeHidden = false;
let started = false;

function pageHidden(): boolean {
  return typeof document !== "undefined" && document.hidden;
}

export function isWindowHidden(): boolean {
  return pageHidden() || nativeHidden;
}

function emit(): void {
  const hidden = isWindowHidden();
  for (const listener of listeners) listener(hidden);
}

interface NativeWindow {
  isMinimized(): Promise<boolean>;
  isVisible(): Promise<boolean>;
  onResized(handler: () => void): Promise<() => void>;
  onFocusChanged(handler: () => void): Promise<() => void>;
}

async function nativeWindow(): Promise<NativeWindow | null> {
  if (typeof window === "undefined") return null;
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown };
  if (!w.__TAURI_INTERNALS__) return null;
  try {
    const mod = await import("@tauri-apps/api/window");
    return typeof mod.getCurrentWindow === "function" ? (mod.getCurrentWindow() as unknown as NativeWindow) : null;
  } catch {
    return null;
  }
}

function start(): void {
  if (started) return;
  started = true;
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { void refresh(); });
  void nativeWindow().then((win) => {
    if (!win) return;
    const check = (): void => { void refresh(win); };
    void win.onResized(check).catch(() => undefined);
    void win.onFocusChanged(check).catch(() => undefined);
    check();
  });
}

let current: NativeWindow | null = null;
async function refresh(win: NativeWindow | null = current): Promise<void> {
  current = win;
  if (win) {
    try {
      const [minimized, visible] = await Promise.all([win.isMinimized(), win.isVisible()]);
      nativeHidden = minimized || !visible;
    } catch {
      nativeHidden = false;
    }
  }
  emit();
}

/** Calls `listener` with the combined hidden state whenever it may have changed. */
export function subscribeWindowHidden(listener: Listener): () => void {
  start();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
