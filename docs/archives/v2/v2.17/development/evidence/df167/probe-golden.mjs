// Scratch probe: run one golden task live exactly as `nexus golden run` wires it,
// printing every tool call and tool result so tool errors are visible.
// Usage (repo root): node <this> <model> <toolFormat> <samplerJson> <taskId>
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const [model, toolFormat, samplerPath, taskId] = process.argv.slice(2);
const root = process.cwd();
const load = (...p) => import(pathToFileURL(resolve(root, "out", ...p)).href);
const [runnerMod, loaderMod, driverMod, llmMod] = await Promise.all([
  load("modules", "coding", "evaluation", "GoldenTaskRunner.js"),
  load("modules", "coding", "evaluation", "goldenTaskLoader.js"),
  load("modules", "coding", "runtime", "HeadlessAgentDriver.js"),
  load("modules", "coding", "llm", "headlessOllamaClient.js"),
]);
const spec = loaderMod.loadAllGoldenTasks(resolve(root, "tests", "golden", "tasks")).find((t) => t.id === taskId);
const clip = (s, n = 400) => String(s).replace(/\s+/g, " ").slice(0, n);
const driver = new driverMod.HeadlessAgentDriver({
  llm: llmMod.createHeadlessOllamaClient(),
  model,
  llmOptions: JSON.parse(readFileSync(samplerPath, "utf8")),
  toolFormat,
  // Same scoped approver `nexus golden run --mode live` uses (bin/nexus.mjs).
  workspaceApproval: { terminal: true },
  onEvent: (e) => {
    if (e.kind === "token") process.env.PROBE_TEXT = (process.env.PROBE_TEXT ?? "") + e.text;
    if (e.kind === "toolCall" || e.kind === "done") {
      if (process.env.PROBE_TEXT) console.log(`TEXT ${clip(process.env.PROBE_TEXT, 600)}`);
      process.env.PROBE_TEXT = "";
    }
    if (e.kind === "toolCall") console.log(`CALL ${e.name} ${clip(JSON.stringify(e.args), 300)}`);
    if (e.kind === "toolResult") console.log(`RESULT ${e.name} success=${e.success} ${clip(e.output)}`);
    if (e.kind === "toolParseFailure") console.log(`PARSEFAIL ${e.count}`);
    if (e.kind === "done") console.log(`DONE ${e.finishReason}`);
  },
});
const result = await runnerMod.runGoldenTask(spec, {
  mode: "live",
  snapshotRoot: resolve(root, "tests", "golden", "snapshots"),
  initGit: false,
  driver,
});
console.log(`PASSED=${result.passed} ${clip(JSON.stringify(result.failures), 600)}`);
