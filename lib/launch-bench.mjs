import { readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { desktop } = JSON.parse(readFileSync(new URL("../core/telemetry/launchMilestones.json", import.meta.url), "utf8"));

export function parseLine(line) {
  const row = JSON.parse(line);
  if (row.channel !== "desktop" || typeof row.build !== "string" || !Number.isFinite(row.wallClockStart)
      || !row.milestones || !row.reasons || Object.keys(row.milestones).length !== desktop.length) {
    throw new Error("Invalid desktop launch record");
  }
  for (const name of desktop) {
    const value = row.milestones[name];
    if (value === null ? !(typeof row.reasons[name] === "string" && row.reasons[name].trim())
      : (!Number.isSafeInteger(value) || value < 0)) throw new Error("Invalid milestone: " + name);
  }
  return row;
}

export function summary(rows) {
  return Object.fromEntries(desktop.map(name => {
    const times = rows.map(row => row.milestones?.[name]).filter(Number.isFinite).sort((a, b) => a - b);
    const n = times.length;
    const median = n ? (times[Math.floor((n - 1) / 2)] + times[Math.floor(n / 2)]) / 2 : null;
    return [name, { n, median, p90: n ? times[Math.ceil(n * 0.9) - 1] : null }];
  }));
}

export function compare(head, base) {
  const diff = (a, b) => a === null || b == null ? null : a - b;
  return Object.fromEntries(desktop.map(name => [name, {
    ...head[name], medianDelta: diff(head[name].median, base?.[name].median),
    p90Delta: diff(head[name].p90, base?.[name].p90),
  }]));
}

export function options(args, env = process.env) {
  const { values } = parseArgs({ args, options: Object.fromEntries(
    ["head", "base", "profiles", "cases", "runs", "node"].map(k => [k, { type: "string" }])) });
  const runs = Number(values.runs ?? 10);
  if (!Number.isInteger(runs) || runs < 1 || runs > 100) throw new Error("Expected --runs 1..100");
  function subset(key, allowed) {
    const chosen = values[key]?.split(",") ?? allowed;
    if (chosen.some(x => !allowed.includes(x))) throw new Error("Invalid --" + key);
    return [...new Set(chosen)];
  }
  function file(path, dir = false) {
    const stat = statSync(path, { throwIfNoEntry: false });
    if (!(dir ? stat?.isDirectory() : stat?.isFile())) throw new Error("Missing " + path);
    return resolve(path);
  }
  function build(path) {
    file(join(path, "nexus-shell.exe"));
    file(join(path, "sidecar", "dist"), true);
    return resolve(path);
  }
  if (!values.head) throw new Error("Expected --head");
  const head = build(values.head);
  const base = values.base === undefined ? undefined : build(values.base);
  const node = file(values.node ?? join(env.LOCALAPPDATA ?? "", "Nexus", "runtime", "node", "node.exe"));
  return { head, base, node, runs, profiles: subset("profiles", ["small", "stress"]),
    cases: subset("cases", ["warm", "new-install-path"]) };
}
