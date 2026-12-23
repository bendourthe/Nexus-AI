# drive.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t120/drive.mjs`.

SHA-256 of the 6758 source bytes is `b3059fb60e6681b2c9c8fb13d84ef5dc2ec2e28522731066539e615b0e048f8c`.

````javascript
// T120: exercise each ordinary-use path of the installed app once, over its own IPC
// and its real Chat page, while sockwatch.ps1 records OS sockets. Writes JSON lines.
// Usage: node drive.mjs <port> <inputsDir> <outFile>
import { appendFileSync, readFileSync } from "node:fs";
import path from "node:path";
import { connect, sleep } from "../t118/desktop/cdp.mjs";

const [port, inputs, out] = process.argv.slice(2);
const cdp = await connect(Number(port));
const log = (leg, result) => {
  const row = { at: new Date().toISOString(), leg, ...result };
  appendFileSync(out, JSON.stringify(row) + "\n");
  console.log(JSON.stringify(row).slice(0, 400));
};
// IPC rejections arrive as plain values; surface their text instead of "evaluate failed".
const ipc = async (method, params = {}) => {
  const r = await cdp.evaluate(`window.__TAURI_INTERNALS__.invoke("ipc_call", { method: ${JSON.stringify(method)}, params: ${JSON.stringify(params)} }).then((value) => ({ ok: true, value }), (e) => ({ ok: false, error: String((e && (e.message || JSON.stringify(e))) || e) }))`);
  if (!r.ok) throw new Error(`${method}: ${r.error}`);
  return r.value;
};
const b64 = (file) => readFileSync(path.join(inputs, file)).toString("base64");

async function leg(name, fn) {
  const t0 = Date.now();
  try {
    const result = await fn();
    log(name, { ok: true, ms: Date.now() - t0, ...result });
  } catch (error) {
    log(name, { ok: false, ms: Date.now() - t0, error: String(error).slice(0, 300) });
  }
}

async function drainDiffusion(jobId, limitMs) {
  const t0 = Date.now();
  for (;;) {
    await sleep(2500);
    const { events } = await ipc("diffusion.job.drainEvents", { jobId });
    const end = (events ?? []).find((e) => ["complete", "error", "cancelled"].includes(e.kind));
    if (end) return { kind: end.kind, errorKind: end.errorKind, message: end.message ? String(end.message).slice(0, 200) : undefined, outputPath: end.outputPath, pngBytes: end.png ? Buffer.from(end.png, "base64").length : 0 };
    if (Date.now() - t0 > limitMs) return { kind: "timeout" };
  }
}

await leg("chat", async () => {
  const { sessionId } = await ipc("chat.session.start", { modelId: "gemma-4-12b-it-gguf" });
  const reply = await ipc("chat.session.sendMessage", { sessionId, message: "Say hello in five words." });
  const text = (reply.events ?? []).filter((e) => e.kind === "token").map((e) => e.text).join("");
  return { reply: text.slice(0, 120) };
});

await leg("mermaid", async () => {
  await cdp.evaluate(`(() => { history.pushState({}, "", "/chatbot"); dispatchEvent(new PopStateEvent("popstate")); return true; })()`);
  await sleep(2000);
  try { await cdp.click('[data-testid="folder-tree-new-chat"]'); } catch { /* page may already have a fresh chat */ }
  await sleep(1500);
  await cdp.type('[data-testid="chat-composer-textarea"], textarea', "Reply with only this Mermaid code block and nothing else:\n```mermaid\nflowchart LR\n  A[Local] --> B[Offline]\n```");
  await cdp.evaluate(`(() => { const t = document.querySelector('[data-testid="chat-composer-textarea"]') || document.querySelector('textarea'); t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true })); return true; })()`);
  for (let i = 0; i < 60; i++) {
    await sleep(3000);
    const svg = await cdp.evaluate(`(() => { const s = document.querySelector('[data-testid^="mermaid"] svg, .mermaid svg, svg[id^="mermaid"]'); return s ? { nodes: s.querySelectorAll("g.node").length, text: s.textContent.slice(0, 80) } : null; })()`);
    if (svg) return { rendered: true, ...svg };
  }
  return { rendered: false };
});

await leg("agent", async () => {
  const { sessionId } = await ipc("coding.session.start", { modelId: "gemma-4-12b-it-gguf", workspacePath: path.join(inputs, "workspace").replaceAll("\\", "/") });
  const send = ipc("coding.session.sendMessage", { sessionId, message: "Read README.md and summarize it in one sentence." });
  let approvals = 0;
  let finished = false;
  send.then(() => { finished = true; }, () => { finished = true; });
  while (!finished) {
    await sleep(1500);
    const pending = await ipc("coding.session.approvals", { sessionId }).catch(() => ({ requests: [] }));
    for (const r of pending.requests ?? pending.approvals ?? []) {
      await ipc("coding.session.approve", { sessionId, requestId: r.requestId, runId: r.runId, argumentHash: r.argumentHash, approved: true }).catch(() => undefined);
      approvals += 1;
    }
  }
  const result = await send;
  const events = result.events ?? [];
  return { approvals, tools: events.filter((e) => e.kind === "toolCallComplete").length, reply: events.filter((e) => e.kind === "token").map((e) => e.text).join("").slice(0, 160) };
});

await leg("ocr", async () => {
  const { jobId } = await ipc("ocr.parseDocument", { documentBase64: b64("ocr-sample.png"), engine: "rapidocr" });
  for (let i = 0; i < 120; i++) {
    await sleep(1500);
    const d = await ipc("ocr.job.drainEvents", { jobId });
    const err = (d.events ?? []).find((e) => e.kind === "error");
    if (err) return { error: String(err.message).slice(0, 200) };
    if (d.done) return { text: String(d.result?.text ?? "").replace(/\s+/g, " ").slice(0, 160) };
  }
  return { timeout: true };
});

await leg("stt", async () => {
  const r = await ipc("audio.transcribe", { audioBase64: b64("stt-sample.wav"), mimeType: "audio/wav" });
  return { transcript: String(r.transcript).slice(0, 160) };
});

await leg("tts", async () => {
  const r = await ipc("audio.speak", { text: "Nexus runs on this computer." });
  return { mimeType: r.mimeType, audioBytes: Buffer.from(r.audioBase64 ?? "", "base64").length };
});

await leg("tuning-status", async () => {
  const r = await ipc("tuning.status", {});
  return { supported: r.supported, reason: r.reason, provisionStatus: r.provisionStatus };
});

const condition = "data:image/png;base64," + b64("condition.png");
for (const pre of ["canny", "pose", "depth"]) {
  await leg(`controlnet-${pre}`, async () => {
    const { jobId } = await ipc("diffusion.txt2img", {
      modelId: "juggernaut-xl-v9", prompt: "a puppy on grass, photo", width: 1024, height: 1024, steps: 20, cfgScale: 6,
      sampler: "dpmpp_2m", seed: 3, controlNet: { modelId: "sdxl-controlnet-canny", conditionImage: condition, weight: 0.8, preprocessor: pre },
    });
    return drainDiffusion(jobId, 900_000);
  });
}

await leg("video", async () => {
  const { jobId } = await ipc("diffusion.video.text2video", {
    modelId: "wan2.1-t2v-1.3b", prompt: "waves rolling onto a beach", width: 854, height: 480, durationSeconds: 1, fps: 16, steps: 8, cfgScale: 5, sampler: "flow-dpm-solver", seed: 7,
  });
  return drainDiffusion(jobId, 1_200_000);
});

cdp.close();
````
