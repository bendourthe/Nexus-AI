import { afterEach, describe, expect, it } from "vitest";

import { LoopbackHttpServer } from "../sidecar/src/controlSurface/loopbackServer";
import { createJsonCliRoute, WindowCaptureError } from "../sidecar/src/controlSurface/jsonCliRoutes";
import { assertLoopbackCaptureUrl } from "../sidecar/src/controlSurface/windowCaptureClient";
import { CAPTURE_GRANT_TTL_MS, createCaptureAccess } from "../sidecar/src/controlSurface/captureAccess";
import type { ParkAskInput } from "../../modules/coding/autonomy/types";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { createStudioRuntime } from "../sidecar/src/generations/studioRuntime";

describe("JSON CLI loopback routes", () => {
  const started: LoopbackHttpServer[] = [];

  afterEach(async () => {
    while (started.length > 0) {
      await started.pop()?.stop();
    }
  });

  it("drives a scripted coding session with bearer auth", async () => {
    const sessions = new CodingSessionManager({
      now: () => new Date("2026-08-20T12:00:00Z"),
      idFactory: () => "sess-cli",
    });
    const studio = createStudioRuntime({ dbPath: ":memory:" });
    const server = new LoopbackHttpServer({ log: () => {} });
    server.mount(createJsonCliRoute({ sessions, studio }));
    started.push(server);
    await server.start({ host: "127.0.0.1", port: 0, token: "secret", listen: true });
    const base = `http://127.0.0.1:${server.boundPort}`;
    const headers = {
      authorization: "Bearer secret",
      "content-type": "application/json",
    };

    const created = await fetch(`${base}/nexus/session/new`, {
      method: "POST",
      headers,
      body: JSON.stringify({ modelId: "gemma4:e4b" }),
    });
    expect(created.status).toBe(200);
    const startedBody = (await created.json()) as { sessionId: string };
    expect(startedBody.sessionId).toBe("sess-cli");

    const sent = await fetch(`${base}/nexus/session/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ sessionId: "sess-cli", text: "hello" }),
    });
    expect(sent.status).toBe(200);
    const sentBody = (await sent.json()) as { events: { kind: string }[] };
    expect(sentBody.events.some((e) => e.kind === "done")).toBe(true);

    const listed = await fetch(`${base}/nexus/session/list`, { headers });
    expect(listed.status).toBe(200);
    const listBody = (await listed.json()) as { sessions: { sessionId: string }[] };
    expect(listBody.sessions).toHaveLength(1);

    const models = await fetch(`${base}/nexus/models`, { headers });
    expect(models.status).toBe(200);
    const modelBody = (await models.json()) as { models: { id: string }[] };
    expect(modelBody.models.some((m) => m.id === "gemma4:e4b")).toBe(true);

    const queued = await fetch(`${base}/nexus/generate/queue`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        pillar: "image",
        jobType: "txt2img",
        parameters: { prompt: "fox" },
      }),
    });
    expect(queued.status).toBe(200);
  });

  it("rejects a wrong token before the JSON CLI handler runs", async () => {
    const server = new LoopbackHttpServer({ log: () => {} });
    server.mount(createJsonCliRoute({ sessions: new CodingSessionManager() }));
    started.push(server);
    await server.start({ host: "127.0.0.1", port: 0, token: "secret", listen: true });
    const res = await fetch(`http://127.0.0.1:${server.boundPort}/nexus/session/list`, {
      headers: { authorization: "Bearer wrong" },
    });
    expect(res.status).toBe(401);
  });

  it("returns a Nexus-window PNG only with an approved capture grant, and refuses any other route", async () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const seen: { kind: string; route: string | null }[] = [];
    // v2.17.0 T078: a stand-in Ask inbox; each ask waits for the test's decision.
    const asks: { input: ParkAskInput; decide: (d: "approved" | "denied" | "expired") => void }[] = [];
    let clock = 1_000_000;
    const captureAccess = createCaptureAccess({
      askInbox: { parkAndWait: (input) => new Promise((resolve) => asks.push({ input, decide: resolve })) },
      now: () => clock,
    });
    const server = new LoopbackHttpServer({ log: () => {} });
    server.mount(
      createJsonCliRoute({
        sessions: new CodingSessionManager(),
        captureAccess,
        captureWindow: async (request) => {
          seen.push(request);
          return {
            scope: "nexus-window",
            route: request.route,
            width: 1,
            height: 1,
            mediaType: "image/png",
            pngBase64: png,
          };
        },
      }),
    );
    started.push(server);
    await server.start({ host: "127.0.0.1", port: 0, token: "secret", listen: true });
    const base = `http://127.0.0.1:${server.boundPort}`;
    const headers = { authorization: "Bearer secret", "content-type": "application/json" };

    const post = (route: string, body: unknown) =>
      fetch(`${base}/nexus/${route}`, { method: "POST", headers, body: JSON.stringify(body) });
    const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

    // The app token alone captures nothing.
    const bare = await fetch(`${base}/nexus/screenshot`, { headers });
    expect(bare.status).toBe(403);
    expect(await bare.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect((await post("screenshot", {})).status).toBe(403);
    expect((await post("capture", { route: "/coding" })).status).toBe(403);

    // Ask, then a human approves in the Ask inbox.
    const requested = await post("capture/access", { callerId: "agent-a", runId: "run-1" });
    expect(requested.status).toBe(202);
    const { requestId } = (await requested.json()) as { requestId: string };
    expect(asks).toHaveLength(1);
    expect(asks[0]!.input.toolName).toBe("window_capture_access");
    expect(asks[0]!.input.summary).toContain(requestId.slice(0, 8));
    expect(asks[0]!.input.detail).toMatch(/including chats, code and images/);
    const status = (await (await post("capture/access/status", { requestId, callerId: "agent-a", runId: "run-1" })).json()) as { state: string };
    expect(status.state).toBe("pending");
    expect((await post("capture/access/status", { requestId, callerId: "agent-b", runId: "run-1" })).status).toBe(403);
    asks[0]!.decide("approved");
    await flush();
    const approved = (await (await post("capture/access/status", { requestId, callerId: "agent-a", runId: "run-1" })).json()) as {
      state: string; grantId: string;
    };
    expect(approved.state).toBe("approved");
    const grant = { callerId: "agent-a", runId: "run-1", grantId: approved.grantId };

    const shot = await post("screenshot", grant);
    expect(shot.status).toBe(200);
    const shotBody = (await shot.json()) as { scope: string; route: string | null; pngBase64: string };
    expect(shotBody.scope).toBe("nexus-window");
    expect(shotBody.route).toBeNull();
    expect(shotBody.pngBase64).toBe(png);

    const captured = await post("capture", { route: "/coding", ...grant });
    expect(captured.status).toBe(200);
    expect(seen.map((item) => item.route)).toEqual([null, "/coding"]);

    // The grant is bound to its caller and run.
    expect((await post("screenshot", { ...grant, callerId: "agent-b" })).status).toBe(403);
    expect((await post("screenshot", { ...grant, runId: "run-2" })).status).toBe(403);

    const refused = await post("capture", { route: "C:/Windows/win.ini", ...grant });
    expect(refused.status).toBe(400);
    const refusedBody = (await refused.json()) as { error: { code: string } };
    expect(refusedBody.error.code).toBe("schema");

    // It ends on release, and on expiry.
    expect((await post("capture/release", grant)).status).toBe(200);
    expect((await post("screenshot", grant)).status).toBe(403);
    const again = (await (await post("capture/access", { callerId: "agent-a", runId: "run-2" })).json()) as { requestId: string };
    asks[1]!.decide("approved");
    await flush();
    const second = (await (await post("capture/access/status", { requestId: again.requestId, callerId: "agent-a", runId: "run-2" })).json()) as {
      grantId: string;
    };
    clock += CAPTURE_GRANT_TTL_MS;
    const expired = await post("screenshot", { callerId: "agent-a", runId: "run-2", grantId: second.grantId });
    expect(expired.status).toBe(403);
    expect(await expired.json()).toMatchObject({ error: { message: "The capture grant expired. Request capture access again." } });
    // A denied ask issues nothing.
    const third = (await (await post("capture/access", { callerId: "agent-a", runId: "run-3" })).json()) as { requestId: string };
    asks[2]!.decide("denied");
    await flush();
    expect(await (await post("capture/access/status", { requestId: third.requestId, callerId: "agent-a", runId: "run-3" })).json())
      .toEqual({ state: "denied" });
    expect(seen).toHaveLength(2);
  });

  it("refuses every capture when no capture approval is wired", async () => {
    const server = new LoopbackHttpServer({ log: () => {} });
    server.mount(createJsonCliRoute({
      sessions: new CodingSessionManager(),
      captureWindow: async () => {
        throw new Error("must not capture");
      },
    }));
    started.push(server);
    await server.start({ host: "127.0.0.1", port: 0, token: "secret", listen: true });
    for (const route of ["screenshot", "capture", "capture/access"]) {
      const res = await fetch(`http://127.0.0.1:${server.boundPort}/nexus/${route}`, {
        method: "POST",
        headers: { authorization: "Bearer secret", "content-type": "application/json" },
        body: JSON.stringify({ callerId: "a", runId: "r", grantId: "g" }),
      });
      expect(res.status).toBe(503);
      expect(await res.json()).toMatchObject({ error: { code: "APPROVAL_UNAVAILABLE" } });
    }
  });

  it("reports window capture unavailable when the shell is not attached", async () => {
    const captureAccess = createCaptureAccess({ askInbox: { parkAndWait: async () => "approved" } });
    const server = new LoopbackHttpServer({ log: () => {} });
    server.mount(createJsonCliRoute({ sessions: new CodingSessionManager(), captureAccess }));
    started.push(server);
    await server.start({ host: "127.0.0.1", port: 0, token: "secret", listen: true });
    const { requestId } = captureAccess.request({ callerId: "a", runId: "r" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    const { grantId } = captureAccess.status({ requestId, callerId: "a", runId: "r" });
    const res = await fetch(`http://127.0.0.1:${server.boundPort}/nexus/screenshot`, {
      method: "POST",
      headers: { authorization: "Bearer secret", "content-type": "application/json" },
      body: JSON.stringify({ callerId: "a", runId: "r", grantId }),
    });
    expect(res.status).toBe(503);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("unavailable");
  });

  it("refuses a capture URL that is not loopback", () => {
    expect(() => assertLoopbackCaptureUrl("http://example.com/capture")).toThrow(WindowCaptureError);
    expect(assertLoopbackCaptureUrl("http://127.0.0.1:9/capture").hostname).toBe("127.0.0.1");
  });
});
