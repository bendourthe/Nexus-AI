import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { TelemetryBus, TelemetryEvent } from "../../../../core/telemetry/TelemetryBus.js";
import { redactSecrets } from "./panelData.js";
import { TraceStore } from "../../../../modules/coding/observability/TraceStore.js";
import { Tracer } from "../../../../modules/coding/observability/Tracer.js";
import type { TraceEventT } from "../protocol.js";

export interface PanelTraceReader { read(sessionId?: string): readonly TraceEventT[] }

// Persist metadata, never prompt text, tool arguments, transcripts or results.
const FIELDS = ["kind", "sessionId", "toolName", "name", "skillId", "namespace", "modelId", "notificationKind", "severity", "ok", "durationMs", "role", "turn", "action", "reason", "previousModelId", "modelInstalled"] as const;
export function createPanelTraceRuntime(options: {
  path: string; telemetry: TelemetryBus; ownsSession: (sessionId: string) => boolean;
}): PanelTraceReader & { dispose(): void } {
  mkdirSync(dirname(options.path), { recursive: true });
  const store = new TraceStore(options.path), tracer = new Tracer();
  tracer.init(store);
  let failure: Error | undefined;
  const subscription = options.telemetry.subscribe({}, (event: TelemetryEvent) => {
    if (failure) return;
    const raw = event.payload;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
    const input = raw as Record<string, unknown>;
    const sessionId = typeof input.sessionId === "string" ? input.sessionId : undefined;
    if (sessionId ? !options.ownsSession(sessionId) : event.source !== "lifecycle") return;
    const payload: Record<string, string | number | boolean> = {};
    for (const key of FIELDS) {
      const value = input[key];
      if (typeof value === "string") payload[key] = redactSecrets(value).slice(0, 512);
      else if (typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) payload[key] = value;
    }
    const hookKind = typeof input.kind === "string" && input.kind.startsWith("lifecycle.") ? input.kind : undefined;
    const kind: TraceEventT["kind"] = hookKind?.includes(".tool.") || event.kind === "tool.call" ? "tool"
      : hookKind?.includes(".skill.") ? "skill" : event.kind.startsWith("model.") ? "model" : "scheduler";
    const summary = redactSecrets([event.kind, payload.toolName ?? payload.name ?? payload.skillId ?? ""].filter(Boolean).join(" ")).slice(0, 1024);
    try {
      const traceId = tracer.startTrace(sessionId);
      const spanId = tracer.startSpan(traceId, summary, "custom", undefined, {
        "panel.kind": kind, "panel.payload": JSON.stringify(payload), "panel.timestamp": event.ts,
        ...(hookKind ? { "panel.hookKind": redactSecrets(hookKind).slice(0, 512) } : {}),
      });
      tracer.endSpan(spanId, "ok");
      store.flush();
    } catch (error) { failure = error instanceof Error ? error : new Error(String(error)); }
  });
  return {
    read(sessionId) {
      if (failure) throw new Error("Activity persistence failed: " + redactSecrets(failure.message));
      return store.listRecentSpans(sessionId ?? null).filter(span => typeof span.attributes["panel.kind"] === "string").map(span => ({
        id: span.spanId, timestamp: String(span.attributes["panel.timestamp"]),
        kind: span.attributes["panel.kind"] as TraceEventT["kind"], summary: redactSecrets(span.name),
        payload: JSON.parse(String(span.attributes["panel.payload"])) as Record<string, unknown>,
        ...(typeof span.attributes["panel.hookKind"] === "string" ? { hookKind: span.attributes["panel.hookKind"] } : {}),
      })).reverse();
    },
    dispose() { subscription.dispose(); tracer.init(null); store.close(); },
  };
}
