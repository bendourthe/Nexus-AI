import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { MemorySubsystem } from "../../../modules/coding/storage/MemorySubsystem";
import { FileCompressor, compressionEntryId } from "../../../core/memory/FileCompressor";
import type { Embedder } from "../../../core/memory/LocalEmbedder";

const cleanup:Array<()=>void>=[];afterEach(()=>{while(cleanup.length)cleanup.pop()!();});
function fixture(){
 const root=mkdtempSync(join(tmpdir(),"nexus-compress-storage-")),path=join(root,"source.txt"),dbPath=join(root,"memory.db");
 writeFileSync(path,"violet "+("ordinary text ".repeat(600)).slice(0,7993)+"amber "+("example prose ".repeat(600)).slice(0,7900));
 const inputs:string[]=[];let hook:(()=>void)|undefined;
 // Controlled semantic directions prove storage/index wiring, not model quality.
 const embedder:Embedder={dim:2,backend:"configured",embed:async text=>{inputs.push(text);hook?.();return Float32Array.from(text.includes("violet")||text==="indigo-query"?[1,0]:text.includes("amber")||text==="copper-query"?[0,1]:[0.7,0.7]);},embedBatch:async texts=>Promise.all(texts.map(text=>embedder.embed(text)))};
 const memory=new MemorySubsystem({dbPath,embeddingModel:null,localEmbedder:embedder,hybridMinCorpus:0});
 if(!memory.memoryStore||!memory.semanticSearch)throw new Error(memory.failureReason??"missing memory");
 const store=memory.memoryStore,db=(store as unknown as {_db:Database.Database})._db;let closed=false;
 cleanup.push(()=>{rmSync(root,{recursive:true,force:true});});cleanup.push(()=>{if(!closed)memory.close();});
 const make=(options:{signal?:AbortSignal;chat?:(prompt:string)=>Promise<string>}={})=>new FileCompressor({embedder,writer:store.compression.writer("project-a",{signal:options.signal,enabled:()=>true}),ollama:{model:"gemma4:e4b",chat:options.chat??(async()=>'{"summary":"A generic document overview.","key_facts":["Metadata"],"code_patterns":[]}')},options:{enabled:true,scopeId:"project-a"}});
 const compress=(options:Parameters<typeof make>[0]={})=>make(options).compressFile(path,{sessionId:"session-a",hookKind:"slash.memory.compress"},{signal:options.signal});
 return {root,path,dbPath,memory,store,db,embedder,inputs,compress,hook:(callback:()=>void)=>{hook=callback;},close:()=>{if(!closed){memory.close();closed=true;}}};
}
describe("canonical compression storage",()=>{
 it("uses each stored source vector for dense retrieval under one visible aggregate",async()=>{
  const f=fixture(),result=await f.compress();expect(result.kind,result.message).toBe("compressed");expect(result.observation?.chunkCount).toBe(2);
  const id=compressionEntryId(f.path,"project-a"),rows=f.store.listAll(10,{scopeId:"project-a"});expect(rows).toHaveLength(1);expect(rows[0]?.id).toBe(id);
  expect(rows[0]?.provenance).toMatchObject({source:"llm_extracted",confidence:0.3});expect(f.store.compression.list({scopeId:"other"})).toEqual([]);
  const before=f.inputs.filter(text=>text.includes("violet")||text.includes("amber")).length;
  const a=await f.memory.semanticSearch!.search("indigo-query",10,{scopeId:"project-a"}),b=await f.memory.semanticSearch!.search("copper-query",10,{scopeId:"project-a"});
  expect(a).toHaveLength(1);expect(a[0]?.entry.id).toBe(id);expect(a[0]?.entry.content).toContain("violet");expect(b[0]?.entry.content).toContain("amber");
  expect(f.inputs.filter(text=>text.includes("violet")||text.includes("amber"))).toHaveLength(before);
  expect(f.store.queryAudit({scopeId:"project-a",op:"write"})).toHaveLength(1);
 });
 it("preserves aggregate, vectors, revision and audit after an actual SQLite audit refusal",async()=>{
  const f=fixture();expect((await f.compress()).kind).toBe("compressed");
  const rows=f.db.prepare("SELECT * FROM memories ORDER BY id").all(),shards=f.db.prepare("SELECT * FROM memory_compress_shards ORDER BY shard_index").all();
  const revision=f.store.readSearchRevision({scopeId:"project-a"}),audit=f.db.prepare("SELECT * FROM memory_audit_log ORDER BY sequence").all();
  f.db.exec("CREATE TRIGGER reject_compression_audit BEFORE INSERT ON memory_audit_log BEGIN SELECT RAISE(ABORT,'compression audit refusal'); END");
  expect((await f.compress({chat:async()=>'{"summary":"A replacement overview.","key_facts":[],"code_patterns":[]}'})).kind).toBe("storage-failed");
  expect(f.db.prepare("SELECT * FROM memories ORDER BY id").all()).toEqual(rows);expect(f.db.prepare("SELECT * FROM memory_compress_shards ORDER BY shard_index").all()).toEqual(shards);
  expect(f.store.readSearchRevision({scopeId:"project-a"})).toBe(revision);expect(f.db.prepare("SELECT * FROM memory_audit_log ORDER BY sequence").all()).toEqual(audit);
 });
 it("retains source vectors over restart and removes them atomically with confirmed Forget",async()=>{
  const f=fixture();expect((await f.compress()).kind).toBe("compressed");const first=f.store.compression.list({scopeId:"project-a"});f.close();
  const memory=new MemorySubsystem({dbPath:f.dbPath,embeddingModel:null,localEmbedder:f.embedder,hybridMinCorpus:0});
  try{
   expect(memory.memoryStore!.compression.list({scopeId:"project-a"})).toEqual(first);
   const ref=memory.snapshotRecords("project-a").records.find(row=>row.ref.layer==="semantic")!.ref;
   expect(memory.forgetRecord(ref,true)).toBe(true);expect(memory.memoryStore!.compression.list({scopeId:"project-a"})).toEqual([]);
   expect(await memory.semanticSearch!.search("indigo-query",10,{scopeId:"project-a"})).toEqual([]);
   const db=(memory.memoryStore as unknown as {_db:Database.Database})._db;expect(db.prepare("SELECT COUNT(*) AS count FROM memory_compress_shards").get()).toEqual({count:0});expect(db.prepare("SELECT COUNT(*) AS count FROM memory_compressions").get()).toEqual({count:0});
  }finally{memory.close();}
 });
 it("refuses a stale compression after a concurrent canonical memory mutation",async()=>{
  const f=fixture();let release!:()=>void,entered=false;const wait=new Promise<void>(resolve=>{release=resolve;});
  const pending=f.compress({chat:async()=>{entered=true;await wait;return '{"summary":"overview","key_facts":[],"code_patterns":[]}';}});
  await vi.waitFor(()=>expect(entered).toBe(true));await f.store.save("Concurrent note","fact","other-session",{scopeId:"project-a"});release();
  expect((await pending).kind).toBe("storage-failed");expect(f.store.listAll(10,{scopeId:"project-a"}).map(row=>row.content)).toEqual(["Concurrent note"]);expect(f.store.compression.list({scopeId:"project-a"})).toEqual([]);
 });
 it("cancels during embedding without replacing committed compression state",async()=>{
  const f=fixture();expect((await f.compress()).kind).toBe("compressed");const before=f.db.prepare("SELECT * FROM memory_compress_shards ORDER BY shard_index").all(),controller=new AbortController();f.hook(()=>controller.abort());
  expect((await f.compress({signal:controller.signal})).kind).toBe("cancelled");expect(f.db.prepare("SELECT * FROM memory_compress_shards ORDER BY shard_index").all()).toEqual(before);
 });
 it("does not inherit corroboration from a previous summary",async()=>{
  const f=fixture();expect((await f.compress()).kind).toBe("compressed");f.db.prepare("UPDATE memories SET corroboration_count=9 WHERE id=?").run(compressionEntryId(f.path,"project-a"));
  expect((await f.compress()).kind).toBe("compressed");const row=f.store.listAll(10,{scopeId:"project-a"})[0]!;expect(row.corroborationCount).toBe(1);expect(row.provenance).toMatchObject({source:"llm_extracted",confidence:0.3});
 });
 it("refuses incomplete stored shard groups instead of silently using the aggregate alone",async()=>{
  const f=fixture();expect((await f.compress()).kind).toBe("compressed");f.db.exec("DELETE FROM memory_compress_shards WHERE shard_index=1");
  await expect(f.memory.semanticSearch!.search("indigo-query",10,{scopeId:"project-a"})).rejects.toThrow(/shards are incomplete/);
 });
 it("exposes corrupt stored vectors instead of substituting a successful fallback",async()=>{
  const f=fixture();expect((await f.compress()).kind).toBe("compressed");f.db.exec("UPDATE memory_compress_shards SET embedding=x''");
  await expect(f.memory.semanticSearch!.search("indigo-query",10,{scopeId:"project-a"})).rejects.toThrow(/embedding is invalid/);
 });
});
