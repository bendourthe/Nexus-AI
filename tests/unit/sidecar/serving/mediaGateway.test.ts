import { afterEach, describe, expect, it, vi } from "vitest";
import { ServingGateway } from "../../../../desktop/sidecar/src/serving/gateway.js";
import { ServingBindError } from "../../../../desktop/sidecar/src/serving/guard.js";
import {
  TokenBudgetTracker,
  WINDOW_DURATION_MS,
} from "../../../../core/telemetry/TokenBudgetTracker.js";

const TOKEN = "test-media-gateway-token-1234";
let activeGateway: ServingGateway | null = null;

afterEach(async () => {
  if (activeGateway) {
    await activeGateway.stop();
    activeGateway = null;
  }
});

describe("v2.21.11 Phase 3: loopback media gateway routes and local token ceilings", () => {
  it("serves /v1/images/generations, /v1/audio/speech, and /v1/audio/transcriptions on 127.0.0.1 with GPU slot coordination", async () => {
    const releaseSlot = vi.fn();
    const acquireGpuSlot = vi.fn(async () => releaseSlot);

    activeGateway = new ServingGateway({
      listInstalled: async () => [],
      log: () => {},
      mediaPorts: {
        acquireGpuSlot,
        generateImage: async (req) => ({
          created: 1700000000,
          data: [{ b64_json: Buffer.from(`img:${req.prompt}`).toString("base64") }],
        }),
        synthesizeSpeech: async (req) => ({
          audio: Buffer.from(`wav:${req.input}`),
          contentType: "audio/wav",
        }),
        transcribeAudio: async (req) => ({
          text: `transcribed:${req.mimeType}:${req.audioBase64.length}`,
        }),
      },
    });

    await activeGateway.start({
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
    });
    const baseUrl = `http://127.0.0.1:${activeGateway.boundPort}`;
    const headers = {
      authorization: `Bearer ${TOKEN}`,
      "content-type": "application/json",
    };

    const imgRes = await fetch(`${baseUrl}/v1/images/generations`, {
      method: "POST",
      headers,
      body: JSON.stringify({ prompt: "red mug on wooden desk", n: 1 }),
    });
    expect(imgRes.status).toBe(200);
    const imgJson = (await imgRes.json()) as { data: { b64_json: string }[] };
    expect(Buffer.from(imgJson.data[0].b64_json, "base64").toString("utf8")).toBe(
      "img:red mug on wooden desk",
    );

    const ttsRes = await fetch(`${baseUrl}/v1/audio/speech`, {
      method: "POST",
      headers,
      body: JSON.stringify({ input: "hello local world", response_format: "wav" }),
    });
    expect(ttsRes.status).toBe(200);
    expect(ttsRes.headers.get("content-type")).toBe("audio/wav");
    expect(await ttsRes.text()).toBe("wav:hello local world");

    const sttRes = await fetch(`${baseUrl}/v1/audio/transcriptions`, {
      method: "POST",
      headers,
      body: JSON.stringify({ audio_base64: "UklGRg==", mime_type: "audio/wav" }),
    });
    expect(sttRes.status).toBe(200);
    const sttJson = (await sttRes.json()) as { text: string };
    expect(sttJson.text).toBe("transcribed:audio/wav:8");

    expect(acquireGpuSlot).toHaveBeenCalledTimes(3);
    expect(releaseSlot).toHaveBeenCalledTimes(3);
  });

  it("enforces bearer auth (401), body validation (400), unavailable runtime (503), and loopback bind guard", async () => {
    activeGateway = new ServingGateway({
      listInstalled: async () => [],
      log: () => {},
    });

    await expect(
      activeGateway.start({
        enabled: true,
        host: "0.0.0.0",
        port: 0,
        token: TOKEN,
      }),
    ).rejects.toThrow(ServingBindError);

    await activeGateway.start({
      enabled: true,
      host: "127.0.0.1",
      port: 0,
      token: TOKEN,
    });
    const baseUrl = `http://127.0.0.1:${activeGateway.boundPort}`;

    const unauth = await fetch(`${baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "test" }),
    });
    expect(unauth.status).toBe(401);

    const badReq = await fetch(`${baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "" }),
    });
    expect(badReq.status).toBe(400);

    const unavailable = await fetch(`${baseUrl}/v1/images/generations`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify({ prompt: "mountain cabin" }),
    });
    expect(unavailable.status).toBe(503);
  });

  it("enforces opt-in rolling daily/weekly/monthly token ceilings with rollover and rejects non-positive limits", () => {
    expect(() => new TokenBudgetTracker({ daily: 0 })).toThrow(RangeError);
    expect(() => new TokenBudgetTracker({ weekly: -100 })).toThrow(RangeError);

    // Default off allows unlimited usage.
    const defaultOff = new TokenBudgetTracker();
    defaultOff.recordUsage(500_000, 1_000);
    expect(defaultOff.checkBudget(1_000).allowed).toBe(true);

    const t0 = 10_000_000_000;
    const tracker = new TokenBudgetTracker({
      daily: 1_000,
      weekly: 2_500,
      monthly: 5_000,
    });

    tracker.recordUsage(1_000, t0);
    const blockedDaily = tracker.checkBudget(t0 + 1000);
    expect(blockedDaily.allowed).toBe(false);
    expect(blockedDaily.exceededWindow).toBe("daily");

    // After 24h + 1ms, daily rolls over cleanly while weekly still retains the 1,000 tokens.
    const tDay2 = t0 + WINDOW_DURATION_MS.daily + 1;
    expect(tracker.checkBudget(tDay2).allowed).toBe(true);
    tracker.recordUsage(900, tDay2);
    expect(tracker.checkBudget(tDay2 + 10).allowed).toBe(true);

    // Day 3: +800 stays under daily (1,000) but exceeds weekly (1,000 + 900 + 800 = 2,700 >= 2,500).
    const tDay3 = tDay2 + WINDOW_DURATION_MS.daily + 1;
    tracker.recordUsage(800, tDay3);
    const blockedWeekly = tracker.checkBudget(tDay3 + 10);
    expect(blockedWeekly.allowed).toBe(false);
    expect(blockedWeekly.exceededWindow).toBe("weekly");

    // After 7d + 1ms from tDay3, weekly rolls over cleanly while monthly still tracks 2,700.
    const tWeek2 = tDay3 + WINDOW_DURATION_MS.weekly + 1;
    expect(tracker.checkBudget(tWeek2).allowed).toBe(true);
    expect(tracker.snapshot(tWeek2).monthly.used).toBe(2_700);
  });
});
