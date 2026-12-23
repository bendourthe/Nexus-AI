// T103 (DF-211, DF-243, MT-52) real-embedder 100k Standard-versus-Pruned qualification.
//
// Fixed before the run (do not edit after a recorded run; a change needs a new run):
//   corpus   node_modules/typescript (typescript@5.9.3, pinned by package-lock integrity),
//            every *.js and *.ts file in sorted relative-path order, each file split into
//            non-blank lines, consecutive 4-line windows, chunks shorter than 20 characters
//            skipped, text capped at 512 characters, the first 100000 chunks kept.
//   queries  100: for k = 0..99 take chunk floor((k + 0.5) * N / 100) and use its first line
//            of at least 12 characters other than line 1 (falling back to line 1), trimmed.
//   embedder LocalEmbedder({ localOnly: true }) over Xenova/all-MiniLM-L6-v2 revision
//            751bff37182d3f1213fa05d7196b954e230abad9 (q8 ONNX); file hashes asserted below;
//            backend must report "transformers" (no hash fallback is possible in localOnly).
//   indexes  Standard = DenseIndex; Pruned = PrunedDenseIndex({ outDegree: 32 }), the same
//            options as tests/integration/memory-tier/storage-benchmark.test.ts.
//   gates    stored Pruned bytes <= 20% of Standard bytes; mean recall@10 of Pruned against
//            exact Standard top-10 >= 80%; compact must take the native HNSW path.
// Usage: node run-memory-bench.mjs <repo-root> <weights-dir> <results-json>
import { createHash } from "node:crypto";
import { promises as fs, readFileSync, readdirSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const [root, weights, resultsPath] = process.argv.slice(2);
if (!root || !weights || !resultsPath) throw new Error("usage: run-memory-bench.mjs <repo-root> <weights-dir> <results-json>");
const mod = (rel) => import(pathToFileURL(path.join(root, rel)).href);
const { LocalEmbedder } = await mod("out/core/memory/LocalEmbedder.js");
const { DenseIndex } = await mod("out/core/memory/DenseIndex.js");
const { PrunedDenseIndex, ALLPAIRS_MAX_NODES } = await mod("out/core/memory/PrunedDenseIndex.js");

const N = 100_000;
const QUERIES = 100;
const K = 10;
const GATES = { storageRatioMax: 0.2, recallMin: 0.8, buildMethod: "hnsw" };
const WEIGHTS = {
  revision: "751bff37182d3f1213fa05d7196b954e230abad9",
  "config.json": "7135149f7cffa1a573466c6e4d8423ed73b62fd2332c575bf738a0d033f70df7",
  "tokenizer.json": "da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0",
  "tokenizer_config.json": "9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3",
  "special_tokens_map.json": "b6d346be366a7d1d48332dbc9fdf3bf8960b5d879522b7799ddba59e76237ee3",
  "onnx/model_quantized.onnx": "afdb6f1a0e45b715d0bb9b11772f032c399babd23bfc31fed1c170afc848bdb1",
};
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const log = (msg) => console.log(`${new Date().toISOString()} ${msg}`);

for (const [file, want] of Object.entries(WEIGHTS)) {
  if (file === "revision") continue;
  const got = sha(readFileSync(path.join(weights, file)));
  if (got !== want) throw new Error(`weights hash mismatch for ${file}: ${got}`);
}

const pkgDir = path.join(root, "node_modules", "typescript");
const pkg = JSON.parse(readFileSync(path.join(pkgDir, "package.json"), "utf8"));
if (pkg.version !== "5.9.3") throw new Error(`corpus package version ${pkg.version}, expected 5.9.3`);
const lock = JSON.parse(readFileSync(path.join(root, "package-lock.json"), "utf8")).packages["node_modules/typescript"];

function listFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) out.push(...listFiles(full));
    else if (/\.(js|ts)$/.test(name)) out.push(full);
  }
  return out;
}
const files = listFiles(pkgDir).map((f) => path.relative(pkgDir, f).split(path.sep).join("/")).sort();
const items = [];
for (const rel of files) {
  const lines = readFileSync(path.join(pkgDir, rel), "utf8").split(/\r?\n/).filter((l) => /\S/.test(l));
  for (let i = 0; i + 4 <= lines.length && items.length < N; i += 4) {
    const text = lines.slice(i, i + 4).join("\n").slice(0, 512);
    if (text.trim().length < 20) continue;
    items.push({ entryId: `ts${items.length}`, text, lines: lines.slice(i, i + 4) });
  }
  if (items.length >= N) break;
}
if (items.length !== N) throw new Error(`corpus produced ${items.length} chunks, expected ${N}`);
const corpusSha = sha(items.map((it) => it.text).join("\u0000"));
const queries = Array.from({ length: QUERIES }, (_, k) => {
  const item = items[Math.floor(((k + 0.5) * N) / QUERIES)];
  const line = item.lines.slice(1).find((l) => l.trim().length >= 12) ?? item.lines[0];
  return line.trim();
});
log(`corpus ${N} chunks sha256 ${corpusSha}; ${QUERIES} queries`);

let peakRss = 0;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 250);
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "nexus-t103-"));
const result = { schemaVersion: 1, task: "T103" };
try {
  let embedCalls = 0;
  const real = new LocalEmbedder({ localOnly: true, weightsPath: weights });
  const embedder = {
    get dim() { return real.dim; },
    get backend() { return real.backend; },
    embed: (t) => { embedCalls += 1; return real.embed(t); },
    embedBatch: (ts) => { embedCalls += ts.length; return real.embedBatch(ts); },
  };

  // Standard tier: embed every chunk, store full vectors.
  const tS = Date.now();
  const dense = new DenseIndex();
  for (let s = 0; s < N; s += 2000) {
    const batch = items.slice(s, s + 2000);
    const vecs = await embedder.embedBatch(batch.map((it) => it.text));
    if (s === 0 && real.backend !== "transformers") throw new Error(`embedder backend ${real.backend}`);
    batch.forEach((it, i) => dense.add(it.entryId, vecs[i]));
    if (s % 20000 === 0) log(`standard embedded ${s + batch.length}`);
  }
  const densePath = path.join(tmp, "dense.bin");
  await dense.save(densePath);
  const standardMs = Date.now() - tS;
  const standardBytes = (await fs.stat(densePath)).size;
  log(`standard ${standardMs} ms ${standardBytes} bytes`);

  // Absent native module: the guard must refuse before any embedding.
  const guardCallsBefore = embedCalls;
  const guarded = new PrunedDenseIndex(embedder, { outDegree: 32, loadHnsw: () => null });
  guarded.addChunks(items);
  const tG = Date.now();
  let guardError = null;
  try { await guarded.compact(); } catch (error) { guardError = String(error.message ?? error); }
  const guard = {
    refused: guardError !== null,
    ms: Date.now() - tG,
    embedCallsDuringRefusal: embedCalls - guardCallsBefore,
    lastBuildMethod: guarded.lastBuildMethod,
    allPairsLimit: ALLPAIRS_MAX_NODES,
    error: guardError,
  };
  log(`guard ${JSON.stringify(guard)}`);

  // Pruned tier: topology only, embeddings recomputed on demand.
  const pruned = new PrunedDenseIndex(embedder, { outDegree: 32 });
  pruned.addChunks(items);
  const tC = Date.now();
  await pruned.compact();
  const compactMs = Date.now() - tC;
  const prunedPath = path.join(tmp, "pruned.bin");
  await pruned.save(prunedPath);
  const prunedBytes = (await fs.stat(prunedPath)).size;
  log(`pruned compact ${compactMs} ms build ${pruned.lastBuildMethod} ${prunedBytes} bytes`);

  const qv = await embedder.embedBatch(queries);
  const tQ = Date.now();
  const recalls = [];
  const before = [];
  for (let q = 0; q < QUERIES; q += 1) {
    const exact = dense.search(qv[q], K).map((h) => h.entryId);
    const got = (await pruned.search(qv[q], K)).map((h) => h.entryId);
    before.push(got);
    const set = new Set(exact);
    recalls.push(got.filter((id) => set.has(id)).length / Math.max(1, exact.length));
    if ((q + 1) % 10 === 0) log(`queried ${q + 1}`);
  }
  const queryMs = Date.now() - tQ;
  const recall = recalls.reduce((a, b) => a + b, 0) / recalls.length;
  const warmStats = pruned.cacheStats();
  log(`recall@10 ${recall.toFixed(4)} queries ${queryMs} ms cache ${JSON.stringify(warmStats)}`);

  // Save/load round trip: a freshly loaded index starts with an empty cache, recomputes
  // embeddings on demand and must return the same top-10 for every query.
  const loaded = await PrunedDenseIndex.load(prunedPath, embedder);
  const coldStats = loaded.cacheStats();
  const loadCalls0 = embedCalls;
  let sameTopK = 0;
  const tR = Date.now();
  for (let q = 0; q < QUERIES; q += 1) {
    const got = (await loaded.search(qv[q], K)).map((h) => h.entryId);
    if (JSON.stringify(got) === JSON.stringify(before[q])) sameTopK += 1;
    if ((q + 1) % 10 === 0) log(`reloaded queried ${q + 1}`);
  }
  const reloadQueryMs = Date.now() - tR;
  const afterLoadStats = loaded.cacheStats();
  const denseLoaded = await DenseIndex.load(densePath);
  let denseSame = 0;
  for (let q = 0; q < QUERIES; q += 1) {
    const a = dense.search(qv[q], K).map((h) => h.entryId).join(",");
    const b = denseLoaded.search(qv[q], K).map((h) => h.entryId).join(",");
    if (a === b) denseSame += 1;
  }

  const storageRatio = prunedBytes / standardBytes;
  Object.assign(result, {
    ranAt: new Date().toISOString(),
    host: { os: `${os.type()} ${os.release()}`, cpu: os.cpus()[0]?.model, cores: os.cpus().length, totalMemBytes: os.totalmem(), node: process.version },
    embedder: { class: "LocalEmbedder", localOnly: true, backend: real.backend, model: "Xenova/all-MiniLM-L6-v2", dtype: "q8", dim: real.dim, weights: WEIGHTS, runtime: `@huggingface/transformers ${JSON.parse(readFileSync(path.join(root, "node_modules/@huggingface/transformers/package.json"), "utf8")).version}` },
    nativeHnsw: `hnswlib-node ${JSON.parse(readFileSync(path.join(root, "node_modules/hnswlib-node/package.json"), "utf8")).version}`,
    corpus: { package: `typescript@${pkg.version}`, resolved: lock.resolved, integrity: lock.integrity, files: files.length, chunks: N, sha256: corpusSha, rule: "4 non-blank lines per chunk, >= 20 chars, <= 512 chars, sorted paths" },
    queries: { count: QUERIES, sha256: sha(queries.join("\u0000")), sample: queries.slice(0, 3) },
    standard: { buildMs: standardMs, storedBytes: standardBytes },
    pruned: { compactMs, buildMethod: pruned.lastBuildMethod, storedBytes: prunedBytes, queryMs, meanQueryMs: Math.round(queryMs / QUERIES), meanReloadedQueryMs: Math.round(reloadQueryMs / QUERIES), warmCache: warmStats },
    storageRatio: Number(storageRatio.toFixed(4)),
    recallAt10: Number(recall.toFixed(4)),
    recallMinPerQuery: Math.min(...recalls),
    roundTrip: { prunedSameTop10: `${sameTopK}/${QUERIES}`, coldCacheAfterLoad: coldStats, cacheAfterLoadQueries: afterLoadStats, embedsAfterLoad: embedCalls - loadCalls0, denseSameTop10: `${denseSame}/${QUERIES}` },
    guard,
    peakRssBytes: peakRss,
    tempOutput: "os.tmpdir()/nexus-t103-* removed after the run",
    gates: GATES,
  });
  const pass = storageRatio <= GATES.storageRatioMax && recall >= GATES.recallMin && pruned.lastBuildMethod === GATES.buildMethod && guard.refused && guard.embedCallsDuringRefusal === 0 && sameTopK === QUERIES && denseSame === QUERIES && real.backend === "transformers";
  result.verdict = pass ? "PASS" : "FAIL";
} finally {
  clearInterval(sampler);
  await fs.rm(tmp, { recursive: true, force: true });
}
await fs.writeFile(resultsPath, `${JSON.stringify(result, null, 2)}\n`, { flag: "wx" });
log(`verdict ${result.verdict} -> ${resultsPath}`);
