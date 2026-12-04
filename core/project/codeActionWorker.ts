// The worker bootstrap is fixed code. Untrusted source is workerData passed to
// QuickJS, never interpolated into Node code. An inline bootstrap keeps the
// same worker available in compiled extensions and bundled desktop sidecars.
export const CODE_ACTION_WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require('node:worker_threads');
const { createRequire } = require('node:module');
const parentRequire = createRequire(workerData.moduleRoot);
const MAX_OUTPUT_BYTES = 65536;
const fail = (deny, message) => ({ ok: false, deny, output: String(message).slice(0, 2048) });

function query(source, data) {
  const q = JSON.parse(source);
  if (!q || typeof q !== 'object' || Array.isArray(q) ||
      Object.keys(q).some(k => !['from', 'where', 'select', 'limit'].includes(k)) ||
      typeof q.from !== 'string' || !Object.hasOwn(data, q.from) || !Array.isArray(data[q.from])) {
    throw new Error('Query requires from naming an array in the supplied snapshot.');
  }
  const key = k => typeof k === 'string' && /^[a-zA-Z_][\w.-]{0,63}$/.test(k) && !['__proto__', 'constructor', 'prototype'].includes(k);
  const where = q.where === undefined ? {} : q.where;
  if (!where || typeof where !== 'object' || Array.isArray(where) ||
      Object.entries(where).some(([k, v]) => !key(k) || (v !== null && !['string', 'number', 'boolean'].includes(typeof v)))) {
    throw new Error('Query where must contain literal field/value equality filters.');
  }
  if (q.select !== undefined && (!Array.isArray(q.select) || q.select.length > 32 || q.select.some(k => !key(k)))) {
    throw new Error('Query select must contain at most 32 field names.');
  }
  const limit = q.limit === undefined ? 100 : q.limit;
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1000) throw new Error('Query limit must be 1..1000.');
  const result = [];
  for (const row of data[q.from]) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('Query rows must be objects.');
    if (!Object.entries(where).every(([k, v]) => Object.hasOwn(row, k) && row[k] === v)) continue;
    result.push(q.select === undefined ? row : Object.fromEntries(q.select.filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]])));
    if (result.length === limit) break;
  }
  return JSON.stringify(result);
}

(async () => {
  let runtime, context;
  try {
    let output;
    if (workerData.language === 'query') {
      output = query(workerData.source, JSON.parse(workerData.data));
    } else {
      const { newQuickJSWASMModuleFromVariant } = parentRequire('quickjs-emscripten-core');
      const variant = parentRequire('@jitl/quickjs-wasmfile-release-sync');
      const module = await newQuickJSWASMModuleFromVariant(variant.default || variant);
      runtime = module.newRuntime();
      runtime.setMemoryLimit(8 * 1024 * 1024);
      runtime.setMaxStackSize(256 * 1024);
      const deadline = Date.now() + workerData.timeoutMs;
      runtime.setInterruptHandler(() => Date.now() >= deadline);
      context = runtime.newContext();
      // No host functions or module loader are installed in this context.
      const value = context.evalCode('const input = ' + workerData.data + ';\n' + workerData.source, 'code-action.js');
      if (value.error) {
        const error = context.dump(value.error);
        value.error.dispose();
        const message = error && error.message || 'Guest execution failed.';
        parentPort.postMessage(fail(/out of memory|stack overflow/i.test(message) ? 'resource' : /interrupted/i.test(message) ? 'timeout' : 'execution', message));
        return;
      }
      context.setProp(context.global, '__nexusResult', value.value);
      value.value.dispose();
      const serialized = context.evalCode("if (__nexusResult && typeof __nexusResult.then === 'function') throw new Error('Only synchronous JSON results are supported.'); JSON.stringify(__nexusResult) ?? 'null'");
      if (serialized.error) {
        const error = context.dump(serialized.error);
        serialized.error.dispose();
        parentPort.postMessage(fail('execution', error && error.message || 'Result is not serializable.'));
        return;
      }
      output = context.getString(serialized.value);
      serialized.value.dispose();
    }
    parentPort.postMessage(Buffer.byteLength(output, 'utf8') > MAX_OUTPUT_BYTES
      ? fail('resource', 'Result exceeds the 64 KiB output limit.') : { ok: true, output });
  } catch (error) {
    parentPort.postMessage(fail('execution', error && error.message || 'The isolate could not run.'));
  } finally {
    if (context) context.dispose();
    if (runtime) runtime.dispose();
  }
})().catch(error => { parentPort.postMessage(fail('execution', error.message)); });
`;
