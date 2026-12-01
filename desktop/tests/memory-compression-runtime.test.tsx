import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemorySubsystem } from "../../modules/coding/storage/MemorySubsystem";
import type { Embedder } from "../../core/memory/LocalEmbedder";
import { MEMORY_COMPRESSION_KEY } from "../../core/memory/maintenance";
import { createMemoryCompressionRuntime } from "../sidecar/src/runtime/memoryCompression";
import { createSettingsRuntime } from "../sidecar/src/runtime/settingsRuntime";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { createHandlerContext, dispatch } from "../sidecar/src/handlers";
import { createStudioRuntime, closeStudioRuntime } from "../sidecar/src/generations/studioRuntime";
import type { CodingSessionSendMessageResponseT } from "../sidecar/src/protocol";
import { MemoryCompressionPanel } from "../src/modules/coding/panels/MemoryCompressionPanel";
import { clearInvokeOverride, setInvokeOverride } from "../src/lib/ipc";
const close:Array<()=>void|Promise<void>>=[];
afterEach(async()=>{cleanup();clearInvokeOverride();while(close.length)await close.pop()!();});
function fixture(){
 const root=mkdtempSync(join(tmpdir(),"nexus-compress-runtime-")),workspace=join(root,"workspace");mkdirSync(workspace);writeFileSync(join(workspace,"doc.txt"),"Ordinary scoped file contents for the command.");
 const counts={memory:0,modelFactory:0,model:0,embedding:0};let modelHook:(()=>Promise<void>)|undefined;
 const embedder:Embedder={dim:2,backend:"configured",embed:async()=>{counts.embedding++;return Float32Array.from([1,0]);},embedBatch:async texts=>Promise.all(texts.map(()=>embedder.embed("control")))};
 const memory=new MemorySubsystem({dbPath:join(root,"memory.db"),embeddingModel:null,localEmbedder:embedder,hybridMinCorpus:0}),settings=createSettingsRuntime({home:join(root,"settings")});
 const compressor=createMemoryCompressionRuntime({memory:()=>{counts.memory++;return memory;},settings:()=>settings.port,model:async()=>{counts.modelFactory++;return {model:"gemma4:e4b",chat:async()=>{counts.model++;await modelHook?.();return '{"summary":"Scoped file overview","key_facts":["Local data"],"code_patterns":[]}';}};}});
 const sessions=new CodingSessionManager({agentRunner:createHeadlessAgentRunner({memoryCompress:compressor,workspace})});
 const session=sessions.start({modelId:"gemma4:e4b",workspacePath:workspace}),scopeId=sessions.memoryContext(session.sessionId).scopeId;
 const ctx=createHandlerContext({pid:process.pid,platform:process.platform},sessions),studio=createStudioRuntime({dbPath:":memory:",vramGB:24});ctx.studio=studio;ctx.settingsPort=settings.port;
 close.push(()=>rmSync(root,{recursive:true,force:true}));close.push(()=>memory.close());close.push(()=>closeStudioRuntime(studio));
 const send=async(message:string)=>await dispatch("coding.session.sendMessage",{sessionId:session.sessionId,message},ctx) as CodingSessionSendMessageResponseT;
 return {root,workspace,counts,memory,settings,sessions,session,scopeId,ctx,studio,send,modelHook:(hook:()=>Promise<void>)=>{modelHook=hook;}};
}
function text(reply:CodingSessionSendMessageResponseT):string{return reply.events.flatMap(event=>event.kind==="token"?[event.text]:[]).join("");}
describe("real compression command dispatch",()=>{
 it("returns disabled before memory, file, model, embedder or GPU scheduling work",async()=>{
  const f=fixture(),queue=vi.spyOn(f.studio.scheduler,"enqueue");const result=await f.send("/memory-compress missing.txt");
  expect(text(result)).toContain("compression is off");expect(f.counts).toEqual({memory:0,modelFactory:0,model:0,embedding:0});expect(queue).not.toHaveBeenCalled();
 });
 it("rejects a malformed compression toggle without changing persisted settings",async()=>{
  const f=fixture(),before=f.settings.port.readVersioned(MEMORY_COMPRESSION_KEY);
  await expect(dispatch("settings.set",{key:MEMORY_COMPRESSION_KEY,value:"yes",expectedRevision:before.revision},f.ctx)).rejects.toThrow(/boolean/);
  expect(f.settings.port.readVersioned(MEMORY_COMPRESSION_KEY)).toEqual(before);
 });
 it("rereads the persistent toggle on each actual command and writes one audited aggregate",async()=>{
  const f=fixture();f.settings.port.set(MEMORY_COMPRESSION_KEY,true);expect(text(await f.send("/memory-compress doc.txt"))).toContain("Compressed");
  const rows=f.memory.memoryStore!.listAll(10,{scopeId:f.scopeId});expect(rows).toHaveLength(1);expect(rows[0]?.lifecycleProvenance).toMatchObject({sessionId:f.session.sessionId,hookKind:"slash.memory.compress",toolName:"memory.compress"});expect(f.memory.memoryStore!.queryAudit({scopeId:f.scopeId,op:"write"})).toHaveLength(1);
  const before={...f.counts};f.settings.port.set(MEMORY_COMPRESSION_KEY,false);expect(text(await f.send("/memory-compress doc.txt"))).toContain("compression is off");expect(f.counts).toEqual(before);
 });
 it("reports missing path and missing file without starting the model",async()=>{
  const f=fixture();f.settings.port.set(MEMORY_COMPRESSION_KEY,true);expect(text(await f.send("/memory-compress"))).toContain("missing path");expect(f.counts.memory).toBe(0);
  expect(text(await f.send("/memory-compress missing.txt"))).toContain("read-failed");expect(f.counts.modelFactory).toBe(0);expect(f.memory.memoryStore!.listAll(10,{scopeId:f.scopeId})).toEqual([]);
 });
 it.each(["../outside.txt",".env","blocked.txt"])("refuses the protected source %s before memory/model work",async path=>{
  const f=fixture();f.settings.port.set(MEMORY_COMPRESSION_KEY,true);writeFileSync(join(f.root,"outside.txt"),"outside");writeFileSync(join(f.workspace,".env"),"SECRET=abcdefghijklmnop");writeFileSync(join(f.workspace,"blocked.txt"),"denied");mkdirSync(join(f.workspace,".nexus"));writeFileSync(join(f.workspace,".nexus","permissions.deny"),"read_file: blocked.txt");
  expect(text(await f.send("/memory-compress "+path))).toContain("unavailable");expect(f.counts.memory).toBe(0);expect(f.counts.modelFactory).toBe(0);
 });
 it("does not commit after the setting is disabled during local inference",async()=>{
  const f=fixture();f.settings.port.set(MEMORY_COMPRESSION_KEY,true);f.modelHook(async()=>{f.settings.port.set(MEMORY_COMPRESSION_KEY,false);});
  expect(text(await f.send("/memory-compress doc.txt"))).toContain("disabled");expect(f.counts.embedding).toBe(0);expect(f.memory.memoryStore!.listAll(10,{scopeId:f.scopeId})).toEqual([]);
 });
 it("honors scheduler cancellation before a late local response can write",async()=>{
  const f=fixture();f.settings.port.set(MEMORY_COMPRESSION_KEY,true);let entered=false,release!:()=>void;const pending=new Promise<void>(resolve=>{release=resolve;});f.modelHook(async()=>{entered=true;await pending;});
  const queued=vi.spyOn(f.studio.scheduler,"enqueue"),result=f.send("/memory-compress doc.txt").catch(error=>error);
  await vi.waitFor(()=>expect(entered).toBe(true));const handle=await queued.mock.results[0]!.value;handle.cancel();await result;release();await new Promise(resolve=>setTimeout(resolve,20));
  expect(f.memory.memoryStore!.listAll(10,{scopeId:f.scopeId})).toEqual([]);expect(f.counts.embedding).toBe(0);
 });
});
describe("file-memory panel through actual settings dispatch",()=>{
 it("persists opt-in and dispatches the same real workspace command",async()=>{
  const f=fixture();setInvokeOverride(async(_command,args)=>{const input=args as {method:string;params:unknown};return dispatch(input.method,input.params,f.ctx);});
  let result:CodingSessionSendMessageResponseT|undefined;
  render(<MemoryCompressionPanel onCompress={async path=>{result=await f.send("/memory-compress "+path);}}/>);
  const toggle=screen.getByRole("checkbox",{name:"Compress files into memory"});await waitFor(()=>expect(toggle).not.toBeDisabled());expect(toggle).not.toBeChecked();
  await userEvent.type(screen.getByRole("textbox",{name:"File path in this workspace"}),"doc.txt");expect(screen.getByRole("button",{name:"Compress file"})).toBeDisabled();
  await userEvent.click(toggle);await waitFor(()=>expect(toggle).toBeChecked());expect(f.settings.port.get(MEMORY_COMPRESSION_KEY)).toBe(true);
  await userEvent.click(screen.getByRole("button",{name:"Compress file"}));await waitFor(()=>expect(result).toBeDefined());expect(text(result!)).toContain("Compressed");expect(f.memory.memoryStore!.listAll(10,{scopeId:f.scopeId})).toHaveLength(1);
 });
 it("preserves a concurrent setting value and displays its CAS conflict",async()=>{
  const f=fixture();let conflict=false;setInvokeOverride(async(_command,args)=>{const input=args as {method:string;params:unknown};const reply=await dispatch(input.method,input.params,f.ctx);if(conflict&&input.method==="settings.get"){conflict=false;f.settings.port.set(MEMORY_COMPRESSION_KEY,false);}return reply;});
  render(<MemoryCompressionPanel onCompress={async()=>{throw new Error("must not run");}}/>);const toggle=screen.getByRole("checkbox",{name:"Compress files into memory"});await waitFor(()=>expect(toggle).not.toBeDisabled());conflict=true;await userEvent.click(toggle);
  expect(await screen.findByRole("alert")).toHaveTextContent("Settings changed");expect(toggle).not.toBeChecked();expect(f.settings.port.get(MEMORY_COMPRESSION_KEY)).toBe(false);
 });
});
