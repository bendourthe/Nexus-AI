import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { rm } from "node:fs/promises";
import { closeSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { options, parseLine, summary, compare } from "../lib/launch-bench.mjs";
import { generateProfile } from "../lib/launch-bench-fixtures.mjs";

const results = fileURLToPath(new URL("../tests/benchmarks/results/", import.meta.url));
const hidden = { timeout: 15000, stdio: ["ignore", "pipe", "pipe"] };

async function launch(build, profile, webview, chat) {
  const nexus = join(profile, ".nexus");
  const log = join(nexus, "logs", "launch-marks.jsonl");
  rmSync(log, { force: true });
  const env = { ...process.env, HOME: profile, USERPROFILE: profile, NEXUS_HOME: nexus,
    LOCALAPPDATA: join(profile, "Local"), APPDATA: join(profile, "Roaming"),
    WEBVIEW2_USER_DATA_FOLDER: webview, NEXUS_BENCH_CHAT: chat, NEXUS_LAUNCH_MARKS: "1" };
  delete env.NEXUS_NODE_PATH;
  delete env.NEXUS_AI_HOME;
  delete env.WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS;
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  const app = spawn(join(build, "nexus-shell.exe"), [], {
    cwd: build, env, windowsHide: true, stdio: "ignore",
  });
  await once(app, "spawn");
  try {
    const deadline = Date.now() + 75000;
    while (Date.now() < deadline) {
      if (existsSync(log)) {
        const line = readFileSync(log, "utf8");
        if (line.endsWith("\n")) {
          const sample = parseLine(line);
          if (sample.nodeSource !== "runtime-config" && sample.milestones["sidecar.spawned"] !== null) {
            throw new Error("Unexpected Node source: " + sample.nodeSource);
          }
          return sample;
        }
      }
      if (app.exitCode !== null) throw new Error("Desktop exited before recording startup");
      await delay(100);
    }
    return { timeout: true };
  } finally {
    if (app.exitCode === null) {
      try {
        execFileSync("taskkill.exe", ["/PID", String(app.pid), "/T", "/F"], { ...hidden, windowsHide: true });
      } catch (error) {
        // WebView children can exit during enumeration. Verify the parent and profile below.
        await delay(250);
        if (app.exitCode === null && app.signalCode === null) throw error;
      }
    }
    const check = "Get-CimInstance Win32_Process -ErrorAction Stop | Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($env:NEXUS_BENCH_ROOT) } | Select-Object -ExpandProperty ProcessId";
    const until = Date.now() + 5000;
    for (;;) {
      const remaining = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", check],
        { ...hidden, windowsHide: true, encoding: "utf8", env: { ...process.env, NEXUS_BENCH_ROOT: profile } });
      if (!remaining.trim()) break;
      if (Date.now() >= until) throw new Error("Benchmark process still running: " + remaining.trim());
      await delay(250);
    }
  }
}

async function series(config, build, profileName, kind, root) {
  const home = mkdtempSync(join(root, profileName + "-"));
  const chat = generateProfile(build, config.node, home, profileName === "stress");
  const rows = [];
  const warm = join(home, "webview");
  if (kind === "warm") await launch(build, home, warm, chat);
  for (let i = 0; i < config.runs; i++) {
    if (kind === "warm") rows.push(await launch(build, home, warm, chat));
    else {
      const copy = mkdtempSync(join(home, "install-"));
      cpSync(build, copy, { recursive: true });
      rows.push(await launch(copy, home, join(home, "webview-" + i), chat));
      await rm(copy, { recursive: true, force: true, maxRetries: 5 });
    }
  }
  const timeouts = rows.filter(row => row.timeout).length;
  if (timeouts > config.runs * 0.2) process.exitCode = 1;
  return { rows, timeouts, stats: summary(rows) };
}

async function main(config) {
  if (process.platform !== "win32") throw new Error("Requires a Windows desktop build");
  mkdirSync(results, { recursive: true });
  const lock = join(results, "launch-desktop.lock");
  const fd = openSync(lock, "wx");
  let root;
  try {
    root = mkdtempSync(join(tmpdir(), "nexus-launch-"));
    const output = { units: "microseconds", runs: config.runs, series: [] };
    for (const profile of config.profiles) {
      for (const kind of config.cases) {
        const base = config.base && await series(config, config.base, profile, kind, root);
        const head = await series(config, config.head, profile, kind, root);
        const table = compare(head.stats, base?.stats);
        output.series.push({ profile, kind, head, base, table });
        console.log(profile, kind, "microseconds");
        console.table(table);
      }
    }
    const iso = new Date().toISOString().replaceAll(":", "-");
    writeFileSync(join(results, "launch-desktop-" + iso + ".json"), JSON.stringify(output, null, 2) + "\n");
  } catch (error) {
    if (root) console.error("Failed benchmark profile retained at", root);
    root = undefined;
    throw error;
  } finally {
    closeSync(fd);
    rmSync(lock);
    // WebView and Git can leave read-only files on Windows. Async rm retries EPERM.
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
}

try { await main(options(process.argv.slice(2))); }
catch (error) { console.error(error.message); process.exitCode = 2; }
