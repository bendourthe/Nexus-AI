# soak.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t114/soak.mjs`.

SHA-256 of the 1831 source bytes is `af17ca13a9a7aad831bc978cf0dbd633d24aafffbbcddb2e003601c44500f533`.

````javascript
// T114 (DF-42): 20-job seed sweep through the installed sidecar's durable queue.
// Usage: node soak.mjs <port> enqueue <outFile>   -> enqueues the batch, prints the job ids
//        node soak.mjs <port> status <idsFile>    -> prints state counts for those ids
import { readFileSync, writeFileSync } from "node:fs";
import { connect } from "../t118/desktop/cdp.mjs";

const [port, mode, file] = process.argv.slice(2);
const cdp = await connect(Number(port));
if (mode === "enqueue") {
  const reply = await cdp.ipc("generation.queue.enqueue", {
    pillar: "image",
    jobType: "txt2img",
    priority: "batch",
    parameters: {
      modelId: "sana-1.6b-2k", prompt: "A red fox sitting in fresh snow at sunrise, photorealistic",
      width: 1024, height: 1024, steps: 4, cfgScale: 4.5, sampler: "flow-dpm-solver", batchSize: 1,
      latentPreview: false, layerStreaming: false, loras: [], maxCacheRamGB: 24, maxCacheVramGB: 10, workingMemReserveGB: 2,
    },
    batchSpec: { kind: "seed-range", start: 1, end: 20 },
  });
  const jobs = reply.jobs ?? [];
  writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), ids: jobs.map((j) => j.id), seeds: jobs.map((j) => j.parameters?.seed) }, null, 1));
  console.log(JSON.stringify({ enqueued: jobs.length, firstState: jobs[0]?.state, seeds: jobs.map((j) => j.parameters?.seed) }));
} else {
  const { ids } = JSON.parse(readFileSync(file, "utf8"));
  const all = (await cdp.ipc("generation.queue.list", {})).jobs ?? [];
  const mine = all.filter((j) => ids.includes(j.id));
  const counts = {};
  for (const j of mine) counts[j.state] = (counts[j.state] ?? 0) + 1;
  console.log(JSON.stringify({ at: new Date().toISOString(), found: mine.length, counts, errors: mine.filter((j) => j.error).map((j) => `${j.id}: ${String(j.error).slice(0, 120)}`) }));
}
cdp.close();
````
