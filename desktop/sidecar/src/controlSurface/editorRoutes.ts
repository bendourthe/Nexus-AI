// v2.17.0 T066 (DF-224, DF-162) -- the VS Code extension's link to the desktop
// sidecar.
//
// The extension in proxy mode calls the same sidecar handlers the desktop
// window uses, so a proxied session runs on the same engine, stores, approval
// and cancel contracts; there is no second graph. It rides the existing local
// control surface (loopback only, the same `nexus.serving.token` bearer check
// before any route runs), as the control-surface contract requires: no second
// server and no second credential.
//
// Only an explicit allowlist of methods is reachable here. Streamed frames a
// handler emits while it runs are collected and returned with the result, and
// a client that disconnects aborts the call.

import { CONTROL_SURFACE_JSON_CLI_PREFIX } from "./contract.js";
import { parseJsonBody, readLimitedBody, type ControlSurfaceRoute } from "./loopbackServer.js";

export const EDITOR_HELLO_PATH = `${CONTROL_SURFACE_JSON_CLI_PREFIX}/editor/hello`;
export const EDITOR_CALL_PATH = `${CONTROL_SURFACE_JSON_CLI_PREFIX}/editor/call`;

/** The sidecar methods the extension may call. Anything else is refused. */
export const EDITOR_BRIDGE_METHODS: readonly string[] = Object.freeze([
  "ping",
  "gpu.sample",
  "models.list",
  "coding.session.list",
  "coding.session.start",
  "coding.session.sendMessage",
  "coding.session.cancel",
  "coding.session.resume",
  "coding.session.approvals",
  "coding.session.approve",
  "coding.memory.snapshot",
  "coding.memory.forget.prepare",
  "coding.memory.forget.decide",
  "coding.trace.subscribe",
  "memory.code.ingest",
]);

export interface EditorBridgeFrame {
  readonly method: string;
  readonly params: unknown;
}

export interface EditorRouteDeps {
  readonly pid: number;
  /** The sidecar's own dispatch (handlers.ts), called with the caller's abort signal. */
  readonly dispatch: (
    method: string,
    params: unknown,
    extra: { signal: AbortSignal; notify: (method: string, params: unknown) => void },
  ) => Promise<unknown>;
}

export function createEditorRoute(deps: EditorRouteDeps): ControlSurfaceRoute {
  const allowed = new Set(EDITOR_BRIDGE_METHODS);
  return async (ctx) => {
    const path = ctx.path.split("?")[0] ?? ctx.path;
    if (path === EDITOR_HELLO_PATH && ctx.method === "GET") {
      ctx.writer.json(200, { pid: deps.pid, methods: EDITOR_BRIDGE_METHODS });
      return true;
    }
    if (path !== EDITOR_CALL_PATH) return false;
    if (ctx.method !== "POST") {
      ctx.writer.json(405, { error: { code: "method", message: "Use POST." } });
      return true;
    }
    let body: Record<string, unknown>;
    try {
      body = parseJsonBody(await readLimitedBody(ctx.req, ctx.maxBodyBytes)) as Record<string, unknown>;
    } catch (err) {
      ctx.writer.json(400, { error: { code: "schema", message: err instanceof Error ? err.message : String(err) } });
      return true;
    }
    const method = typeof body?.method === "string" ? body.method : "";
    if (!allowed.has(method)) {
      ctx.writer.json(403, { error: { code: "forbidden", message: `Method not available to the editor: ${method || "(none)"}` } });
      return true;
    }
    const events: EditorBridgeFrame[] = [];
    try {
      const result = await deps.dispatch(method, body.params ?? {}, {
        signal: ctx.signal,
        notify: (eventMethod, params) => {
          if (!ctx.signal.aborted) events.push({ method: eventMethod, params });
        },
      });
      if (ctx.signal.aborted) return true;
      ctx.writer.json(200, { result, events });
    } catch (err) {
      if (ctx.signal.aborted) return true;
      ctx.writer.json(500, { error: { code: "call", message: err instanceof Error ? err.message : String(err) }, events });
    }
    return true;
  };
}
