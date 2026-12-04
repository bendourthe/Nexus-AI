import { useEffect } from "react";
import { ipc } from "./ipc";

/** App-owned input subscription; polling and synthetic events do not reset idle. */
export function useMemoryMaintenanceActivity(): void {
  useEffect(() => {
    let lastSent = Number.NEGATIVE_INFINITY;
    const activity = (event: Event) => {
      if (!event.isTrusted) return;
      const now = performance.now();
      if (now - lastSent < 1000) return;
      lastSent = now;
      void ipc.call("memory.maintenance.activity", {});
    };
    const kinds = ["keydown", "pointerdown", "pointermove", "wheel"] as const;
    for (const kind of kinds) window.addEventListener(kind, activity, { passive: true });
    return () => { for (const kind of kinds) window.removeEventListener(kind, activity); };
  }, []);
}
