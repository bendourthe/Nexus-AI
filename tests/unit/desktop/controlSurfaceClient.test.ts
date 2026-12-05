/**
 * v2.17.0 T066 -- the extension's client for the desktop editor bridge.
 * The live cross-process run is recorded in the T066 evidence; these cases
 * pin the decisions the client makes.
 */
import { describe, expect, it, vi } from "vitest";

import {
  ControlSurfaceIpcClient,
  discoverControlSurface,
  resolveControlSurfaceSettings,
  type FetchLike,
} from "../../../src/desktop/controlSurfaceClient.js";

const settings = (values: Record<string, unknown>) => (key: string) => values[key];
const reply = (status: number, body: unknown) => ({ ok: status < 300, status, json: async () => body });

describe("control surface discovery", () => {
  it("prefers environment overrides, then the sidecar settings, then defaults", () => {
    expect(resolveControlSurfaceSettings({ env: {}, readSetting: settings({}) })).toEqual({ host: "127.0.0.1", port: 11500, token: "" });
    expect(resolveControlSurfaceSettings({ env: {}, readSetting: settings({ "nexus.serving.token": "t", "nexus.serving.port": 12000 }) }))
      .toEqual({ host: "127.0.0.1", port: 12000, token: "t" });
    expect(resolveControlSurfaceSettings({ env: { NEXUS_SERVING_TOKEN: "e", NEXUS_SERVING_PORT: "13000" }, readSetting: settings({ "nexus.serving.token": "t" }) }))
      .toEqual({ host: "127.0.0.1", port: 13000, token: "e" });
  });

  it("finds a bridge only with a token, a loopback host and an accepting sidecar", async () => {
    const ok: FetchLike = async () => reply(200, { pid: 42, methods: ["ping"] });
    expect((await discoverControlSurface({ env: {}, readSetting: settings({}), fetchImpl: ok })).reason).toMatch(/no local control-surface token/);
    expect((await discoverControlSurface({ env: {}, readSetting: settings({ "nexus.serving.token": "t", "nexus.serving.host": "10.0.0.5" }), fetchImpl: ok })).reason).toMatch(/not loopback/);
    expect((await discoverControlSurface({ env: {}, readSetting: settings({ "nexus.serving.token": "t" }), fetchImpl: async () => reply(401, {}) })).reason).toMatch(/rejected/);
    expect((await discoverControlSurface({ env: {}, readSetting: settings({ "nexus.serving.token": "t" }), fetchImpl: async () => { throw new Error("ECONNREFUSED"); } })).reason).toMatch(/nothing is listening/);
    const found = await discoverControlSurface({ env: {}, readSetting: settings({ "nexus.serving.token": "t" }), fetchImpl: ok });
    expect(found.endpoint).toMatchObject({ baseUrl: "http://127.0.0.1:11500", pid: 42, methods: ["ping"] });
  });
});

describe("ControlSurfaceIpcClient", () => {
  const endpoint = { baseUrl: "http://127.0.0.1:11500", token: "secret-token", pid: 1, methods: [] };

  it("posts the call with the bearer, returns the result and delivers streamed frames", async () => {
    const fetchImpl = vi.fn<FetchLike>(async () =>
      reply(200, { result: { sessionId: "s1" }, events: [{ method: "coding.session.event", params: { kind: "token", text: "hi" } }] }),
    );
    const client = new ControlSurfaceIpcClient(endpoint, fetchImpl);
    const frames: unknown[] = [];
    client.subscribe("coding.session.event", (frame) => frames.push(frame));
    await expect(client.call("coding.session.sendMessage", { sessionId: "s1", message: "x" })).resolves.toEqual({ sessionId: "s1" });
    expect(frames).toEqual([{ kind: "token", text: "hi" }]);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:11500/nexus/editor/call");
    expect(init.headers.authorization).toBe("Bearer secret-token");
    expect(JSON.parse(init.body!)).toEqual({ method: "coding.session.sendMessage", params: { sessionId: "s1", message: "x" } });
  });

  it("surfaces a refused method and an unreachable app without leaking the token", async () => {
    const refused = new ControlSurfaceIpcClient(endpoint, async () => reply(403, { error: { message: "Method not available to the editor: settings.set" } }));
    await expect(refused.call("settings.set")).rejects.toThrow("Method not available to the editor: settings.set");
    const down = new ControlSurfaceIpcClient(endpoint, async () => { throw new Error("ECONNREFUSED"); });
    const error = await down.call("ping").catch((e: Error) => e);
    expect((error as Error).message).toMatch(/not reachable/);
    expect((error as Error).message).not.toContain("secret-token");
  });

  it("refuses calls after close", async () => {
    const client = new ControlSurfaceIpcClient(endpoint, async () => reply(200, { result: 1 }));
    client.close();
    await expect(client.call("ping")).rejects.toThrow(/closed/);
  });
});
