// Exercise the real sidecar entry before its first runtime constructor.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const tempRoot = realpathSync(tmpdir());
const scratch = mkdtempSync(join(tempRoot, 'nexus-runtime-entry-'));
const artifact = join(scratch, 'main.cjs');
const digest = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const bounded = (promise, label, ms = 15000) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(label)), ms); })]).finally(() => clearTimeout(timer));
};

async function probe(kind) {
  const home = join(scratch, kind);
  const models = join(home, 'owned-models');
  mkdirSync(join(home, '.nexus'), { recursive: true });
  mkdirSync(join(home, '.nexus-ai', 'catalog', 'skills'), { recursive: true });
  if (kind !== 'missing') writeFileSync(join(home, '.nexus', 'runtime.json'), kind === 'malformed' ? '{broken' : JSON.stringify({ schemaVersion: 1, modelsRoot: models }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: join(home, 'AppData', 'Roaming'), LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), NODE_PATH: join(root, 'node_modules') };
  for (const key of Object.keys(env)) if (key.startsWith('NEXUS_')) delete env[key];
  const child = spawn(process.execPath, ['--inspect-brk=127.0.0.1:0', artifact], { cwd: root, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  let stdout = '';
  const closed = new Promise((resolveClose, reject) => { child.once('close', (code, signal) => resolveClose({ code, signal })); child.once('error', reject); });
  let socket;
  try {
    const endpoint = await bounded(new Promise((resolveEndpoint, reject) => {
      child.stderr.on('data', (chunk) => { stderr += String(chunk); const match = stderr.match(/ws:\/\/127\.0\.0\.1:\d+\/[^\s]+/); if (match) resolveEndpoint(match[0]); });
      child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      child.once('error', reject);
      child.once('exit', () => reject(new Error('sidecar exited before inspector connection')));
    }), 'inspector-start-timeout');
    socket = new WebSocket(endpoint);
    const requests = new Map();
    const pauses = [];
    const listeners = [];
    let nextId = 0;
    socket.addEventListener('message', ({ data }) => {
      const message = JSON.parse(String(data));
      if (message.id) {
        const pending = requests.get(message.id);
        if (!pending) return;
        requests.delete(message.id);
        if (message.error) pending.reject(new Error(message.error.message)); else pending.resolve(message.result);
      } else if (message.method === 'Debugger.paused') {
        const listener = listeners.shift();
        if (listener) listener(message.params); else pauses.push(message.params);
      }
    });
    await bounded(new Promise((resolveOpen, reject) => { socket.addEventListener('open', resolveOpen, { once: true }); socket.addEventListener('error', reject, { once: true }); }), 'inspector-connect-timeout');
    const send = (method, params = {}) => bounded(new Promise((resolveRequest, reject) => { const id = ++nextId; requests.set(id, { resolve: resolveRequest, reject }); socket.send(JSON.stringify({ id, method, params })); }), method);
    const pause = () => pauses.length ? Promise.resolve(pauses.shift()) : bounded(new Promise((resolvePause) => listeners.push(resolvePause)), 'breakpoint-timeout');
    await send('Debugger.enable');
    await send('Debugger.setBreakpointByUrl', { urlRegex: 'main\.cjs$', lineNumber: constructorLine });
    await send('Runtime.runIfWaitingForDebugger');
    await pause();
    await send('Debugger.resume');
    const stopped = await pause();
    assert.equal(stopped.callFrames[0].location.lineNumber, constructorLine, 'must pause before the first runtime constructor');
    const observation = await send('Debugger.evaluateOnCallFrame', { callFrameId: stopped.callFrames[0].callFrameId, expression: '({ modelsRoot: process.env.NEXUS_MODELS_ROOT ?? null, appliedKeys: appliedRuntimeEnv })', returnByValue: true });
    assert.equal(observation.exceptionDetails, undefined);
    const actual = observation.result.value;
    assert.deepEqual(actual, { modelsRoot: kind === 'valid' ? models : null, appliedKeys: kind === 'valid' ? ['NEXUS_MODELS_ROOT'] : [] });
    assert.equal(stderr.includes('[nexus-sidecar] runtime.json applied: NEXUS_MODELS_ROOT'), kind === 'valid');
    assert.equal(stdout, '');
    return { kind, expectedModelsRoot: kind === 'valid' ? models : null, observed: actual, bootLogObserved: kind === 'valid', pausedBeforeConstructorLine: constructorLine + 1, boundary: 'actual bundled main process; debugger read before its first runtime constructor; no complete startup, inference or tool effects claimed' };
  } finally {
    socket?.close();
    child.kill();
    await bounded(closed, 'owned-sidecar-stop-timeout', 5000);
  }
}

let constructorLine;
try {
  await build({ entryPoints: [join(root, 'desktop/sidecar/src/main.ts')], bundle: true, platform: 'node', target: 'node20', format: 'cjs', outfile: artifact, external: ['tree-sitter-wasms', 'better-sqlite3', 'bindings'], alias: { vscode: join(root, 'desktop/sidecar/src/shims/vscode.ts') }, banner: { js: "const import_meta_url = require('url').pathToFileURL(__filename).href;" }, define: { 'import.meta.url': 'import_meta_url' }, logLevel: 'silent' });
  copyFileSync(join(root, 'core/registry/catalog.json'), join(scratch, 'catalog.json'));
  copyFileSync(join(root, 'core/tuning/unsloth-pins.json'), join(scratch, 'unsloth-pins.json'));
  const source = readFileSync(artifact, 'utf8');
  const marker = 'var telemetry = new InProcessTelemetryBus();';
  const offset = source.indexOf(marker);
  assert.ok(offset > 0 && source.lastIndexOf(marker) === offset, 'first runtime construction must be identified uniquely');
  constructorLine = source.slice(0, offset).split('\n').length - 1;
  const observations = [];
  for (const kind of ['valid', 'missing', 'malformed']) observations.push(await probe(kind));
  console.log(JSON.stringify({ status: 'pass', sourceSha256: digest(join(root, 'desktop/sidecar/src/main.ts')), bundleSha256: digest(artifact), node: process.version, observations, limitation: 'Startup config boundary only; runtime construction, model quality, GPU and complete application startup are not qualified.' }, null, 2));
} catch (error) {
  console.error(JSON.stringify({ status: 'fail', message: error instanceof Error ? error.message : String(error) }));
  process.exitCode = 1;
} finally {
  assert.equal(dirname(resolve(scratch)), tempRoot);
  assert.ok(basename(scratch).startsWith('nexus-runtime-entry-') && lstatSync(scratch).isDirectory() && !lstatSync(scratch).isSymbolicLink());
  rmSync(scratch, { recursive: true, force: true });
}
