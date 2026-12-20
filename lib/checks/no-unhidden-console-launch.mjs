import { finding } from "./helpers.mjs";

export const id = "no-unhidden-console-launch";
export const severity = "error";
export const scannedExtensions = [".ps1", ".psm1", ".mts", ".cts"];

export function appliesTo(filePath) {
  return /\.(?:[mc]?[jt]s|ps1|psm1)$/i.test(filePath) &&
    !filePath.split(/[\\/]/).some(part =>
      /^(?:docs|guides|\.venv.*|venv|node_modules|site-packages|__pycache__|build|target|\.tmp)$/i.test(part));
}

const names = "(?:spawn|spawnSync|exec|execSync|execFile|execFileSync|fork)";
const direct = new RegExp("(?<![\\w.$])" + names + "\\s*\\(|require\\([\"'](?:node:)?child_process[\"']\\)\\." +
  names + "\\b|\\b(?:child_process(?:_\\d+)?|childProcess|cp)\\." + names + "\\b");
function launches(source) {
  const patterns = [direct];
  for (const [, alias] of source.matchAll(/(?:import\s+(?:\*\s+as\s+)?|(?:const|let|var)\s+)(\w+)(?:\s+from\s+|\s*=\s*require\()["'](?:node:)?child_process["']/g)) {
    patterns.push(new RegExp("\\b" + alias + "\\." + names + "\\s*\\("));
  }
  for (const [, group] of source.matchAll(/(?:import|const|let|var)\s*\{([^}]+)\}\s*(?:from\s*|=\s*require\()\s*["'](?:node:)?child_process["']/g)) {
    for (const item of group.split(",")) {
      const match = new RegExp("^\\s*" + names + "(?:\\s+as\\s+|\\s*:\\s*)(\\w+)\\s*$").exec(item);
      if (match) patterns.push(new RegExp("(?<![\\w.$])" + match[1] + "\\s*\\("));
    }
  }
  return patterns;
}

// Bound the lookahead just like the Windows guard, including nested arguments.
function callText(lines, index) {
  let depth = 0;
  let started = false;
  const call = [];
  for (const line of lines.slice(index, index + 24)) {
    call.push(line);
    for (const ch of line) {
      if (ch === "(") { depth++; started = true; }
      if (ch === ")") depth--;
    }
    if (started && depth <= 0) break;
  }
  return call.join("\n");
}

export function scan(filePath, contents) {
  if (!appliesTo(filePath)) return [];
  const powershell = /\.ps(?:1|m1)$/i.test(filePath);
  if (!powershell && !/nexus: console-window-ok|child_process|\bexeca\b|cross-spawn/.test(contents)) return [];
  const lines = contents.split(/\r?\n/);
  const patterns = powershell ? [] : launches(contents);
  const result = [];
  const psCode = powershell ? lines.map(line => /^\s*#/.test(line) ? "" : line) : [];
  const psi = psCode.some(line => /CreateNoWindow\s*=\s*\$true/i.test(line))
    ? -1 : psCode.findIndex(line => /ProcessStartInfo/i.test(line));
  lines.forEach((line, i) => {
    if (/nexus: console-window-ok\s+\S/.test(line)) return;
    const report = message => result.push(finding({
      ruleId: id, severity, filePath, line: i + 1, column: line.search(/\S/) + 1, message,
    }));
    if (/nexus: console-window-ok\s*$/.test(line)) {
      report("Console window exception requires a reason");
    } else if (powershell) {
      if (i === psi) report("ProcessStartInfo requires CreateNoWindow");
      if (!/^\s*#/.test(line) && /\bStart-Process\b/i.test(line) && !/-WindowStyle\s+Hidden|-NoNewWindow/i.test(line))
        report("Start-Process requires -WindowStyle Hidden or -NoNewWindow");
    } else if (!/^\s*(?:\/\/|\*|\/\*)/.test(line) && patterns.some(pattern => pattern.test(line)) &&
      !/\bwindowsHide\s*:\s*true\b/.test(callText(lines, i))) {
      report("Child process requires windowsHide: true");
    }
  });
  return result;
}
