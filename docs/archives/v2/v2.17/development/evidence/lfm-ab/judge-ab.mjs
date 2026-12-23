// v2.17.0 T099 (DF-128) -- judge the preregistered non-inferiority A/B.
// Reads the per-run metrics and run-ab.log written by run-ab.sh and writes
// v2.17.0-lfm-ab-results.json. The gate is frozen in preregistration.md.
// Usage (repo root): node docs/releases/v2/v2.17/development/evidence/lfm-ab/judge-ab.mjs
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const HERE = "docs/releases/v2/v2.17/development/evidence/lfm-ab";
const OUT = "docs/releases/v2/v2.17/development/v2.17.0-lfm-ab-results.json";
const MIN_RUNS = 5;
const MARGIN = 2.0;
const DIGESTS = {
  "hf.co/LiquidAI/LFM2.5-24B-A2B-GGUF:QAD-Q4_0": "a805c1dd225b",
  "nemotron-3.5-lightning:30b": "e7a64ff15fb1",
};

function percentile(values, p) {
  const xs = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (xs.length === 0) return null;
  return xs[Math.min(Math.max(Math.ceil((p / 100) * xs.length), 1), xs.length) - 1];
}

function arm(name) {
  const runs = [];
  for (let run = 1; existsSync(join(HERE, `metrics-${name}-run${run}.json`)); run++) {
    const m = JSON.parse(readFileSync(join(HERE, `metrics-${name}-run${run}.json`), "utf8"));
    const tasks = Array.isArray(m.tasks) ? m.tasks : [];
    runs.push({
      run,
      model: m.model,
      toolFormat: m.toolFormat,
      total: m.total,
      completed: tasks.filter((t) => t.passed).length,
      complete: Number.isInteger(m.total) && m.total > 0 && tasks.length === m.total,
      turnMs: tasks.flatMap((t) => (t.turns ?? []).map((x) => x.turnMs)),
      firstToolCallMs: tasks.map((t) => t.firstToolCallMs).filter((v) => typeof v === "number"),
      codecParseFailures: tasks.reduce((s, t) => s + (t.codecParseFailures ?? 0), 0),
      offloaded: tasks.some((t) => t.memory?.status === "measured" && t.memory.offloaded),
      peakVramBytes: Math.max(0, ...tasks.map((t) => t.memory?.peakVramBytes ?? 0)),
    });
  }
  const complete = runs.filter((r) => r.complete);
  const completed = complete.map((r) => r.completed);
  const turnMs = complete.flatMap((r) => r.turnMs);
  return {
    runs: runs.map(({ turnMs: _t, firstToolCallMs: _f, ...rest }) => rest),
    completeRuns: complete.length,
    completedPerRun: completed,
    meanCompleted: completed.length ? completed.reduce((a, b) => a + b, 0) / completed.length : null,
    spread: completed.length ? [Math.min(...completed), Math.max(...completed)] : null,
    turnMsP50: percentile(turnMs, 50),
    turnMsP95: percentile(turnMs, 95),
    firstToolCallMsP50: percentile(complete.flatMap((r) => r.firstToolCallMs), 50),
    codecParseFailures: complete.reduce((s, r) => s + r.codecParseFailures, 0),
    offloaded: complete.some((r) => r.offloaded),
  };
}

const log = readFileSync(join(HERE, "run-ab.log"), "utf8");
const candidate = arm("lfm");
const holder = arm("nemotron");
const budgetExhausted = /reason=budget-exhausted/.test(log);
const modelsLine = /^\S+ models (.*)$/m.exec(log)?.[1] ?? "";
const digestsMatch = Object.entries(DIGESTS).every(([name, id]) => modelsLine.includes(`${name}=${id}`));

const reasons = [];
if (candidate.completeRuns < MIN_RUNS) reasons.push(`candidate has ${candidate.completeRuns} complete runs, needs ${MIN_RUNS}`);
if (holder.completeRuns < MIN_RUNS) reasons.push(`holder has ${holder.completeRuns} complete runs, needs ${MIN_RUNS}`);
if (budgetExhausted) reasons.push("budget exhausted");
if (!digestsMatch) reasons.push(`model digests differ from the preregistration: ${modelsLine || "no models line"}`);

let verdict = "HOLD";
let difference = null;
if (reasons.length === 0) {
  difference = candidate.meanCompleted - holder.meanCompleted;
  verdict = difference >= -MARGIN ? "PASS" : "FAIL";
}

const result = {
  schemaVersion: 1,
  preregistration: `${HERE}/preregistration.md`,
  gate: `non-inferiority: candidate mean completion >= holder mean - ${MARGIN}, with >= ${MIN_RUNS} complete runs per arm, budget intact and digests matching`,
  frozen: /^\S+ frozen (.*)$/m.exec(log)?.[1]?.trim() ?? null,
  models: modelsLine.trim(),
  elapsedSeconds: Number(/done elapsed=(\d+)s/.exec(log)?.[1] ?? NaN) || null,
  budgetExhausted,
  arms: { candidate, holder },
  difference,
  verdict,
  holdReasons: reasons,
};
writeFileSync(OUT, `${JSON.stringify(result, null, 2)}\n`);
process.stdout.write(`${verdict} difference=${difference} candidate=${candidate.meanCompleted} holder=${holder.meanCompleted}\n`);
