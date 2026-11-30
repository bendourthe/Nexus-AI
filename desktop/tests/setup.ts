import { afterEach, expect, vi } from "vitest";
import * as matchers from "@testing-library/jest-dom/matchers";
import "@testing-library/jest-dom/vitest";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
expect.extend(matchers as any);

// v2.17.0 T108 (WN-3): jsdom implements neither canvas contexts nor media
// playback; it prints a "Not implemented" notice and returns null (getContext)
// or nothing (play, pause). These stubs return exactly the same values without
// the notice, so behavior is unchanged and real warnings stay visible. A test
// that needs a context still spies on the prototype and restores it.
if (typeof HTMLCanvasElement !== "undefined") {
  Object.defineProperty(HTMLCanvasElement.prototype, "getContext", {
    configurable: true,
    writable: true,
    value: () => null,
  });
}
if (typeof HTMLMediaElement !== "undefined") {
  for (const method of ["play", "pause"] as const) {
    Object.defineProperty(HTMLMediaElement.prototype, method, {
      configurable: true,
      writable: true,
      value: () => undefined,
    });
  }
}

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.clear();
    }
  } catch {
    // no-op when storage is unavailable
  }
});
