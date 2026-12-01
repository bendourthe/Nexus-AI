import type Database from "better-sqlite3";
import { z } from "zod";
import { createHash } from "node:crypto";
import { scan as scanForInjection } from "../guardrails/PromptInjectionScanner.js";
import { compressionEntryId, type SemanticWriter } from "../../../core/memory/FileCompressor.js";
import { redactSecrets } from "../../../core/observability/redactSecrets.js";
import { memoryScopePredicate, normalizeMemoryScopeId, type MemoryScopeQuery } from "../../../core/memory/scope.js";
import { serializeProvenance } from "../../../core/memory/types.js";
import { MemoryScopeState } from "./MemoryScopeState.js";
import { serializeEmbedding, deserializeEmbedding } from "../../../core/storage/embeddingUtils.js";
import { normalizeMemoryProvenance } from "./MemoryShared.types.js";

const Id = z.string().min(1).max(2048).refine(value=>!value.includes("\0"));
const Provenance = z.object({sessionId:Id,hookKind:Id,toolName:Id.optional(),parentSpanId:Id.optional()}).strict();
const Request = z.object({id:Id,content:z.string().min(1).max(262144),provenance:Provenance,
 metadata:z.object({sourcePath:Id,chunkCount:z.number().int().min(1).max(32),model:Id}).strict(),
 embedding:z.null().optional(),
 shards:z.array(z.object({index:z.number().int().min(0).max(31),summary:z.string().max(4096),keyFacts:z.array(z.string().max(1024)).max(8),codePatterns:z.array(z.string().max(1024)).max(8),content:z.string().min(1).max(32768),embedding:z.instanceof(Float32Array)}).strict()).min(1).max(32),
}).strict();
export interface CompressionSearchShard { readonly id:string; readonly observationId:string; readonly content:string; readonly embedding:Float32Array; readonly scopeId:string|null }

/** Child records share the existing memory connection, transaction and audit owner. */
export class MemoryCompressionStore {
 constructor(private readonly db:Database.Database,private readonly state:MemoryScopeState) {
  const metadata=db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory_compression_schema'").get();
  if(metadata) {
   if(!z.object({version:z.literal(1)}).safeParse(db.prepare("SELECT version FROM memory_compression_schema WHERE id=1").get()).success)throw new Error("Memory compression schema is unsupported; existing data was preserved");
   db.prepare("SELECT observation_id,source_path,model,chunk_count,source_sha256 FROM memory_compressions LIMIT 0").all();
   db.prepare("SELECT observation_id,shard_index,summary,content,embedding FROM memory_compress_shards LIMIT 0").all();
  } else {
   if(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('memory_compressions','memory_compress_shards')").get())throw new Error("Unversioned compression data requires an explicit migration; existing data was preserved");
   db.exec("CREATE TABLE memory_compression_schema(id INTEGER PRIMARY KEY CHECK(id=1),version INTEGER NOT NULL); INSERT INTO memory_compression_schema VALUES(1,1); CREATE TABLE memory_compressions(observation_id TEXT PRIMARY KEY,source_path TEXT NOT NULL,model TEXT NOT NULL,chunk_count INTEGER NOT NULL,source_sha256 TEXT NOT NULL); CREATE TABLE memory_compress_shards(observation_id TEXT NOT NULL,shard_index INTEGER NOT NULL,summary TEXT NOT NULL,content TEXT NOT NULL,embedding BLOB NOT NULL,PRIMARY KEY(observation_id,shard_index));");
  }
  db.exec("CREATE TRIGGER IF NOT EXISTS memory_compression_delete AFTER DELETE ON memories BEGIN DELETE FROM memory_compress_shards WHERE observation_id=old.id; DELETE FROM memory_compressions WHERE observation_id=old.id; END;");
 }
 writer(scopeId:string|null,options:{signal?:AbortSignal;enabled:()=>boolean}):SemanticWriter {
  scopeId=normalizeMemoryScopeId(scopeId);
  const version=this.state.capture(scopeId,"semantic");
  return {upsert:async value=>{
   if(options.signal?.aborted||!options.enabled())throw new Error("Compression was cancelled or disabled before commit");
   const input=Request.parse(value);
   if(input.id!==compressionEntryId(input.metadata.sourcePath,scopeId)||input.shards.length!==input.metadata.chunkCount)throw new Error("Compression identity or shard count does not match its owner");
   if ([input.content,...input.shards.map(shard=>shard.content)].some(text=>!scanForInjection(text).ok)) throw new Error("Compression content was refused by the canonical memory injection screen; no memory was written");
   let dimension=0;
   for(let i=0;i<input.shards.length;i++) {
    const shard=input.shards[i]!,vector=shard.embedding;
    if(shard.index!==i||vector.length<1||vector.length>4096||!vector.every(Number.isFinite)||!vector.some(number=>number!==0)||(dimension&&dimension!==vector.length))throw new Error("Compression shard identity or vector is invalid");
    dimension=vector.length;
   }
   const now=Date.now(),content=redactSecrets(input.content),provenance=serializeProvenance(input.provenance);
   const source=normalizeMemoryProvenance({source:"llm_extracted",sourceSessionId:input.provenance.sessionId,sourceMessageId:null,timestamp:now,confidence:0.3});
   this.state.commit(version,()=>{
    if(options.signal?.aborted||!options.enabled())throw new Error("Compression was cancelled or disabled before commit");
    const existing=this.db.prepare("SELECT scope_id FROM memories WHERE id=?").get(input.id) as {scope_id:string|null}|undefined;
    if(existing&&(existing.scope_id!==scopeId||!this.db.prepare("SELECT observation_id FROM memory_compressions WHERE observation_id=?").get(input.id)))throw new Error("Compression cannot overwrite a different memory owner");
    this.db.prepare("INSERT INTO memories(id,session_id,content,type,embedding,created_at,accessed_at,access_count,relevance_decay,corroboration_count,provenance,scope_id,source_provenance,superseded_by,memory_resolution_log) VALUES(?,?,?,'fact',NULL,?,?,0,1,1,?,?,?,NULL,'[]') ON CONFLICT(id) DO UPDATE SET content=excluded.content,session_id=excluded.session_id,embedding=NULL,created_at=excluded.created_at,accessed_at=excluded.accessed_at,corroboration_count=1,relevance_decay=1,provenance=excluded.provenance,source_provenance=excluded.source_provenance,superseded_by=NULL,memory_resolution_log='[]'").run(input.id,input.provenance.sessionId,content,now,now,provenance,scopeId,JSON.stringify(source));
    this.db.prepare("INSERT INTO memory_compressions(observation_id,source_path,model,chunk_count,source_sha256) VALUES(?,?,?,?,?) ON CONFLICT(observation_id) DO UPDATE SET source_path=excluded.source_path,model=excluded.model,chunk_count=excluded.chunk_count,source_sha256=excluded.source_sha256").run(input.id,redactSecrets(input.metadata.sourcePath),input.metadata.model,input.shards.length,createHash("sha256").update(input.shards.map(shard=>redactSecrets(shard.content)).join("")).digest("hex"));
    this.db.prepare("DELETE FROM memory_compress_shards WHERE observation_id=?").run(input.id);
    const insert=this.db.prepare("INSERT INTO memory_compress_shards(observation_id,shard_index,summary,content,embedding) VALUES(?,?,?,?,?)");
    for(const shard of input.shards)insert.run(input.id,shard.index,redactSecrets(shard.summary),redactSecrets(shard.content),serializeEmbedding(Array.from(shard.embedding)));
   },{compareRevision:true,audit:[{op:"write",entryId:input.id,text:content,sessionId:input.provenance.sessionId,provenance:input.provenance}]});
  }};
 }
 list(scope:MemoryScopeQuery):readonly CompressionSearchShard[] {
  const filter=memoryScopePredicate("m.scope_id",scope);
  const groups=this.db.prepare("SELECT c.observation_id,c.chunk_count,COUNT(s.shard_index) AS found,MIN(s.shard_index) AS first,MAX(s.shard_index) AS last FROM memory_compressions c JOIN memories m ON m.id=c.observation_id LEFT JOIN memory_compress_shards s ON s.observation_id=c.observation_id WHERE m.superseded_by IS NULL AND ("+filter.sql+") GROUP BY c.observation_id").all(...filter.params);
  for(const value of groups){const group=z.object({observation_id:Id,chunk_count:z.number().int().min(1).max(32),found:z.number().int().nonnegative(),first:z.number().int().nullable(),last:z.number().int().nullable()}).parse(value);if(group.found!==group.chunk_count||group.first!==0||group.last!==group.chunk_count-1)throw new Error("Stored compression shards are incomplete; repair the memory database before retrieval");}
  const invalid=this.db.prepare("SELECT s.observation_id FROM memory_compress_shards s JOIN memories m ON m.id=s.observation_id WHERE m.superseded_by IS NULL AND ("+filter.sql+") AND (length(s.embedding)=0 OR length(s.embedding)>16384 OR length(s.embedding)%4<>0) LIMIT 1").get(...filter.params);
  if(invalid)throw new Error("Stored compression embedding is invalid; repair the memory database before retrieval");
  const rows=this.db.prepare("SELECT s.observation_id,s.shard_index,s.content,s.embedding,m.scope_id FROM memory_compress_shards s JOIN memories m ON m.id=s.observation_id WHERE m.superseded_by IS NULL AND ("+filter.sql+") ORDER BY s.observation_id,s.shard_index").all(...filter.params);
  return rows.map(value=>{
   const row=z.object({observation_id:Id,shard_index:z.number().int().min(0).max(31),content:z.string().min(1).max(32768),embedding:z.instanceof(Buffer),scope_id:z.string().nullable()}).parse(value);
   const raw=deserializeEmbedding(row.embedding),vector=Float32Array.from(raw);
   if(vector.length<1||!vector.every(Number.isFinite)||!vector.some(number=>number!==0))throw new Error("Stored compression embedding is invalid; repair the memory database before retrieval");
   return {id:row.observation_id+"::shard:"+row.shard_index,observationId:row.observation_id,content:row.content,embedding:vector,scopeId:normalizeMemoryScopeId(row.scope_id)};
  });
 }
}
