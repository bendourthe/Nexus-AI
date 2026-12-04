/**
 * v2.17.0 T066 (DF-224, DF-162) -- the extension's client for the Nexus
 * desktop sidecar.
 *
 * The desktop sidecar serves an allowlisted editor bridge on its existing
 * local control surface (loopback only, bearer token). This module finds that
 * surface and implements {@link IpcClient} over it, so the proxy branch talks
 * to the same engine, stores and approvals as the desktop window.
 *
 * Credential handling: the token is the sidecar's own `nexus.serving.token`,
 * read locally (environment override, then the sidecar's settings database
 * opened read-only, then the legacy settings file). It is never logged and
 * never leaves the loopback request header. No new credential is created.
 */

import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import type { IpcClient, IpcEventListener, IpcMethod, IpcSubscription } from "./ipcClient.js";

export const EDITOR_HELLO = "/nexus/editor/hello";
export const EDITOR_CALL = "/nexus/editor/call";
const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 11500;

export interface ControlSurfaceEndpoint {
  readonly baseUrl: string;
  readonly token: string;
  readonly pid: number;
  readonly methods: readonly string[];
}

export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>;

export interface ControlSurfaceDiscoveryOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly home?: string;
  readonly fetchImpl?: FetchLike;
  readonly timeoutMs?: number;
  /** Test seam for the settings database read. */
  readonly readSetting?: (key: string) => unknown;
}

/** Read one setting from the sidecar's settings database without writing to it. */
function readSqliteSetting(dbPath: string, key: string): unknown {
  try {
    const db = new Database(dbPath, { readonly: true, fileMustExist: true });
    try {
      const row = db.prepare("SELECT value FROM app_settings WHERE key = ?").get(key) as { value?: string } | undefined;
      return row?.value !== undefined ? (JSON.parse(row.value) as unknown) : undefined;
    } finally {
      db.close();
    }
  } catch {
    return undefined;
  }
}

function readLegacySetting(jsonPath: string, key: string): unknown {
  try {
    return (JSON.parse(readFileSync(jsonPath, "utf8")) as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

/** Host, port and token the same way the sidecar resolves them. */
export function resolveControlSurfaceSettings(opts: ControlSurfaceDiscoveryOptions = {}): {
  host: string;
  port: number;
  token: string;
} {
  const env = opts.env ?? process.env;
  const home = opts.home ?? path.join(os.homedir(), ".nexus");
  const read =
    opts.readSetting ??
    ((key: string) => readSqliteSetting(path.join(home, "settings.sqlite"), key) ?? readLegacySetting(path.join(home, "settings.json"), key));
  const token = env.NEXUS_SERVING_TOKEN || (typeof read("nexus.serving.token") === "string" ? (read("nexus.serving.token") as string) : "");
  const hostSetting = read("nexus.serving.host");
  const portSetting = read("nexus.serving.port");
  const host = env.NEXUS_SERVING_HOST || (typeof hostSetting === "string" && hostSetting ? hostSetting : DEFAULT_HOST);
  const port = Number(env.NEXUS_SERVING_PORT || (typeof portSetting === "number" ? portSetting : DEFAULT_PORT));
  return { host, port, token };
}

async function withTimeout<T>(ms: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Find a running sidecar that serves the editor bridge. Returns null with a
 * reason when there is none (no token, nothing listening, wrong token, or an
 * older sidecar without the bridge).
 */
export async function discoverControlSurface(
  opts: ControlSurfaceDiscoveryOptions = {},
): Promise<{ endpoint: ControlSurfaceEndpoint | null; reason: string }> {
  const { host, port, token } = resolveControlSurfaceSettings(opts);
  const baseUrl = `http://${host}:${port}`;
  if (!token) return { endpoint: null, reason: "no local control-surface token found" };
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1") {
    return { endpoint: null, reason: `control surface host ${host} is not loopback` };
  }
  const fetchImpl = opts.fetchImpl ?? (globalThis.fetch as unknown as FetchLike);
  const timeoutMs = opts.timeoutMs ?? 800;
  try {
    const reply = await withTimeout(timeoutMs, (signal) =>
      fetchImpl(`${baseUrl}${EDITOR_HELLO}`, { method: "GET", headers: { authorization: `Bearer ${token}` }, signal }),
    );
    if (reply.status === 401 || reply.status === 403) return { endpoint: null, reason: "the local token was rejected" };
    if (!reply.ok) return { endpoint: null, reason: `the sidecar has no editor bridge (status ${reply.status})` };
    const body = (await reply.json()) as { pid?: unknown; methods?: unknown };
    return {
      endpoint: {
        baseUrl,
        token,
        pid: typeof body.pid === "number" ? body.pid : -1,
        methods: Array.isArray(body.methods) ? body.methods.filter((m): m is string => typeof m === "string") : [],
      },
      reason: `Nexus desktop sidecar (pid ${typeof body.pid === "number" ? body.pid : "unknown"}) is serving the editor bridge.`,
    };
  } catch {
    return { endpoint: null, reason: `nothing is listening at ${baseUrl}` };
  }
}

/** Long agent turns are allowed to run; unary calls are not. */
const LONG_METHODS = new Set(["coding.session.sendMessage", "coding.session.start", "coding.memory.forget.decide"]);

/**
 * {@link IpcClient} over the editor bridge. Frames a call streams while it runs
 * are delivered to `subscribe` listeners when the call returns; `close`
 * aborts every call in flight.
 */
export class ControlSurfaceIpcClient implements IpcClient {
  private readonly _listeners = new Map<string, Set<IpcEventListener>>();
  private readonly _inFlight = new Set<AbortController>();
  private _closed = false;

  constructor(
    private readonly _endpoint: ControlSurfaceEndpoint,
    private readonly _fetch: FetchLike = globalThis.fetch as unknown as FetchLike,
    private readonly _timeouts = { unaryMs: 30_000, longMs: 30 * 60_000 },
  ) {}

  async call<R = unknown>(method: IpcMethod, params?: unknown): Promise<R> {
    if (this._closed) throw new Error("The Nexus desktop connection is closed.");
    const controller = new AbortController();
    this._inFlight.add(controller);
    const timer = setTimeout(() => controller.abort(), LONG_METHODS.has(method) ? this._timeouts.longMs : this._timeouts.unaryMs);
    try {
      let reply: Awaited<ReturnType<FetchLike>>;
      try {
        reply = await this._fetch(`${this._endpoint.baseUrl}${EDITOR_CALL}`, {
          method: "POST",
          headers: { authorization: `Bearer ${this._endpoint.token}`, "content-type": "application/json" },
          body: JSON.stringify({ method, params: params ?? {} }),
          signal: controller.signal,
        });
      } catch (err) {
        if (controller.signal.aborted) throw new Error(`${method} was cancelled or timed out.`);
        throw new Error(
          `The Nexus desktop app is not reachable at ${this._endpoint.baseUrl}. Start it, or enable nexus.coding.extensionOnly to run the engine in the editor. (${err instanceof Error ? err.message : String(err)})`,
        );
      }
      const body = (await reply.json().catch(() => ({}))) as {
        result?: unknown;
        events?: Array<{ method: string; params: unknown }>;
        error?: { message?: string };
      };
      for (const frame of body.events ?? []) this._emit(frame.method, frame.params);
      if (!reply.ok) throw new Error(body.error?.message ?? `${method} failed with status ${reply.status}.`);
      return body.result as R;
    } finally {
      clearTimeout(timer);
      this._inFlight.delete(controller);
    }
  }

  subscribe<E = unknown>(method: IpcMethod, listener: IpcEventListener<E>): IpcSubscription {
    let set = this._listeners.get(method);
    if (!set) {
      set = new Set();
      this._listeners.set(method, set);
    }
    set.add(listener as IpcEventListener);
    return { dispose: () => set?.delete(listener as IpcEventListener) };
  }

  close(): void {
    this._closed = true;
    for (const controller of this._inFlight) controller.abort();
    this._inFlight.clear();
    this._listeners.clear();
  }

  private _emit(method: string, params: unknown): void {
    for (const listener of this._listeners.get(method) ?? []) {
      try {
        listener(params);
      } catch {
        // A listener error must not break the call that delivered the frame.
      }
    }
  }
}
