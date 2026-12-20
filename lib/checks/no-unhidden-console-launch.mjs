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
function callText(lines, index, offset) {
  let depth = 0;
  const text = lines.slice(index, index + 24).join("\n").slice(offset);
  for (let i = 0; i < text.length; i++) {
    if (text[i] === "(") depth++;
    if (text[i] === ")" && --depth === 0) return text.slice(0, i + 1);
  }
  return text;
}

function missingWindowFlag(patterns, lines, index) {
  return patterns.some(pattern => {
    if (!pattern.test(lines[index])) return false;
    for (const match of lines[index].matchAll(new RegExp(pattern.source, "g"))) {
      const offset = match.index + match[0].length - Number(match[0].endsWith("("));
      if (!/\bwindowsHide\s*:\s*true\b/.test(callText(lines, index, offset))) return true;
    }
    return false;
  });
}

function unprotectedStartInfo(lines) {
  const pending = new Map();
  const missing = new Set();
  lines.forEach((source, i) => {
    for (const part of source.split("#", 1)[0].toLowerCase().split(";")) {
      if (/processstartinfo/.test(part)) {
        const variable = part.match(/\$(\w+)\s*=/)?.[1];
        const launch = { line: i };
        missing.add(launch);
        if (variable) pending.set(variable, launch);
      }
      const flag = part.match(/\$(\w+)\.createnowindow\s*=\s*\$true\b/);
      if (flag) missing.delete(pending.get(flag[1]));
    }
  });
  return new Set(Array.from(missing, launch => launch.line));
}

export function scan(filePath, contents) {
  if (!appliesTo(filePath)) return [];
  const powershell = /\.ps(?:1|m1)$/i.test(filePath);
  if (!powershell && !/nexus: console-window-ok|child_process|\bexeca\b|cross-spawn/.test(contents)) return [];
  const lines = contents.split(/\r?\n/);
  const patterns = powershell ? [] : launches(contents);
  const result = [];
  const psi = powershell ? unprotectedStartInfo(lines) : null;
  lines.forEach((line, i) => {
    if (/nexus: console-window-ok\s+\S/.test(line)) return;
    const report = message => result.push(finding({
      ruleId: id, severity, filePath, line: i + 1, column: line.search(/\S/) + 1, message,
    }));
    if (/nexus: console-window-ok\s*$/.test(line)) {
      report("Console window exception requires a reason");
    } else if (powershell) {
      if (psi.has(i)) report("ProcessStartInfo requires CreateNoWindow");
      if (!/^\s*#/.test(line) && /\bStart-Process\b/i.test(line) && !/-WindowStyle\s+Hidden|-NoNewWindow/i.test(line))
        report("Start-Process requires -WindowStyle Hidden or -NoNewWindow");
    } else if (!/^\s*(?:\/\/|\*|\/\*)/.test(line) && missingWindowFlag(patterns, lines, i)) {
      report("Child process requires windowsHide: true");
    }
  });
  return result;
}
