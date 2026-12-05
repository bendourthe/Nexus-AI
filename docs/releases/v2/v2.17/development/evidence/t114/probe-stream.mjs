// T114 DF-45: a VRAM cap below the model minimum, with and without layer streaming.
import { writeFileSync } from "node:fs";
import { connect, sleep } from "file:///C:/Users/bdour/.codex/worktrees/v216-release-source/Nexus-AI/docs/releases/v2/v2.17/development/evidence/t118/desktop/cdp.mjs";
const [streaming, out] = process.argv.slice(2);
const cdp = await connect(9334);
const t0 = Date.now();
let accepted;
try {
  accepted = await cdp.ipc("diffusion.txt2img", {
    modelId: "juggernaut-xl-v9", prompt: "A red fox sitting in fresh snow at sunrise, photorealistic",
    width: 1024, height: 1024, steps: 20, cfgScale: 5, sampler: "dpmpp_2m", seed: 7, batchSize: 1,
    latentPreview: false, layerStreaming: streaming === "on", loras: [],
    maxCacheRamGB: 24, maxCacheVramGB: 3, workingMemReserveGB: 1,
  });
} catch (e) {
  console.log(JSON.stringify({ streaming, refusedAtSubmit: String(e).slice(0, 300) }));
  process.exit(0);
}
const seen = [];
for (;;) {
  await sleep(3000);
  const { events } = await cdp.ipc("diffusion.job.drainEvents", { jobId: accepted.jobId });
  for (const e of events ?? []) if (e.kind !== "progress") seen.push({ kind: e.kind, stage: e.stage, message: e.message ? String(e.message).slice(0, 200) : undefined, offload: e.offloadStrategy });
  const end = (events ?? []).find((e) => e.kind === "complete" || e.kind === "error" || e.kind === "cancelled");
  if (end) {
    if (end.png) writeFileSync(out, Buffer.from(end.png, "base64"));
    console.log(JSON.stringify({ streaming, jobId: accepted.jobId, offloadStrategy: accepted.offloadStrategy, kind: end.kind, ms: Date.now() - t0, message: end.message ? String(end.message).slice(0, 300) : undefined, bytes: end.png ? Buffer.from(end.png, "base64").length : 0 }));
    break;
  }
  if (Date.now() - t0 > 1_500_000) { console.log(JSON.stringify({ streaming, timeout: true, seen })); break; }
}
cdp.close();
