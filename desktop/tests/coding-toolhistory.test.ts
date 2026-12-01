import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodingSessionManager } from "../sidecar/src/coding/sessionManager";
import { JsonFileSessionStore, type PersistedSession, type SessionStore } from "../sidecar/src/coding/sessionStore";
import { createHeadlessAgentRunner } from "../sidecar/src/coding/headlessAgentRunner";
import { requireModel } from "../sidecar/src/coding/models";
import type { LLMClient, LLMChatRequest } from "../../modules/coding/llm/types";
import { assertNativeToolGroups } from "../../core/chat/nativeToolGroups";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture() {
 const root = mkdtempSync(join(tmpdir(), "nexus-toolhistory-")); roots.push(root);
 const file = join(root,"sessions.json"), workspace = join(root,"workspace"), catalog = join(root,"catalog");
 mkdirSync(workspace); for (const name of ["commands","rules","skills"]) mkdirSync(join(catalog,name),{recursive:true});
 return {root,file,workspace,catalog};
}
function session(id="a"): PersistedSession { return {id,model:requireModel("gemma4:e4b"),title:"Saved",createdAt:"2026-11-06T00:00:00Z",messages:[]}; }

describe("durable coding tool history", () => {
 it("replays real native ids on the next turn and after a file-owner restart", async () => {
  const f=fixture(), requests: LLMChatRequest[]=[]; let count=0;
  writeFileSync(join(f.workspace,"probe.txt"),"durable observation TOKEN=abcdefghijklmnop");
  const llm: LLMClient = { async checkHealth(){return true;}, async listModels(){return [];}, async inspectContextWindow(model){return {model,loadedContextTokens:32768,maximumContextTokens:131072,configuredContextTokens:null};}, async *streamChat(request){
   requests.push(JSON.parse(JSON.stringify(request)) as LLMChatRequest);
   if(count++===0) yield {message:{role:"assistant",content:"",tool_calls:[{id:"native-call-a",function:{name:"read_file",arguments:{path:"probe.txt"}}}]},done:true};
   else yield {message:{role:"assistant",content:"Observed the tool result."},done:true,prompt_eval_count:1000};
  }};
  const runner=createHeadlessAgentRunner({llm,workspace:f.workspace,catalogDir:f.catalog});
  const first=new CodingSessionManager({store:new JsonFileSessionStore(f.file),agentRunner:runner});
  const started=first.start({modelId:"gemma4:e4b",workspacePath:f.workspace});
  await first.sendMessage(started.sessionId,"Read the probe file");
  const saved=first.resume(started.sessionId).turns[0]!;
  expect(saved.toolHistory?.cards[0]?.callId).toBe("native-call-a");
  expect(saved.toolHistory?.cards[0]).toMatchObject({callId:"native-call-a",name:"read_file",status:"complete"});
  expect(saved.toolHistory?.messages.some(m=>m.role==="tool"&&m.tool_call_id==="native-call-a")).toBe(true);
  expect(saved.toolHistory?.cards[0]?.result).toContain("TOKEN=<redacted>");
  expect(readFileSync(f.file,"utf8")).not.toContain("TOKEN=abcdefghijklmnop");
  await first.sendMessage(started.sessionId,"Use the previous result");
  const secondRequest=requests.at(-1)!;
  assertNativeToolGroups(secondRequest.messages);
  expect(secondRequest.messages.some(m=>m.role==="tool"&&m.tool_call_id==="native-call-a")).toBe(true);
  const restarted=new CodingSessionManager({store:new JsonFileSessionStore(f.file),agentRunner:runner});
  expect(restarted.resume(started.sessionId).turns[0]?.toolHistory).toEqual(saved.toolHistory);
  expect(restarted.resume(started.sessionId).turns[0]?.turnId).toBe(saved.turnId);
  expect(restarted.resume(started.sessionId).session.workspaceId).toBe(first.resume(started.sessionId).session.workspaceId);
  await restarted.sendMessage(started.sessionId,"Continue after restart");
  const afterRestart=requests.at(-1)!;
  assertNativeToolGroups(afterRestart.messages);
  expect(afterRestart.messages.filter(m=>m.role==="tool"&&m.tool_call_id==="native-call-a")).toHaveLength(1);
 });
 it("persists an interrupted call without inventing a result or replay group", async () => {
  const f=fixture(), store=new JsonFileSessionStore(f.file);
  const manager=new CodingSessionManager({store,agentRunner:async input=>{
   input.onEvent?.({kind:"toolCallHeader",callId:"pending-a",name:"read_file"});
   input.onEvent?.({kind:"toolCallArgDelta",callId:"pending-a",delta:'{"path":"probe.txt"}'});
   await new Promise<void>(resolve=>input.signal?.addEventListener("abort",()=>resolve(),{once:true})); return [];
  }});
  const {sessionId}=manager.start({modelId:"gemma4:e4b",workspacePath:f.workspace});
  const running=manager.sendMessage(sessionId,"Read");
  await vi.waitFor(()=>expect(store.get(sessionId)?.turns?.[0]?.toolHistory?.cards).toHaveLength(1));
  manager.cancel(sessionId); await running;
  const resumed=new CodingSessionManager({store:new JsonFileSessionStore(f.file)}).resume(sessionId);
  expect(resumed.turns[0]?.toolHistory?.cards[0]).toMatchObject({callId:"pending-a",status:"interrupted",result:null});
  expect(resumed.turns[0]?.toolHistory?.messages).toEqual([]);
 });
 it("refuses dangling native history and keeps the last valid saved card", async () => {
  const f=fixture(), manager=new CodingSessionManager({store:new JsonFileSessionStore(f.file),agentRunner:async input=>{
   input.onEvent?.({kind:"toolCallHeader",callId:"pending-a",name:"read_file"});
   input.onHistory?.([{role:"assistant",content:"",tool_calls:[{id:"pending-a",function:{name:"read_file",arguments:{}}}]}]);
   return [];
  }});
  const {sessionId}=manager.start({modelId:"gemma4:e4b",workspacePath:f.workspace}); await manager.sendMessage(sessionId,"Read");
  const saved=new CodingSessionManager({store:new JsonFileSessionStore(f.file)}).resume(sessionId).turns[0]!;
  expect(saved.status).toBe("error"); expect(saved.toolHistory?.messages).toEqual([]);
  expect(saved.toolHistory?.cards[0]?.result).toBeNull();
 });
 it("reports a final save refusal before any successful terminal frame", async () => {
  const f=fixture(), real=new JsonFileSessionStore(f.file), frames: Array<{kind:string;finishReason?:string}>=[];
  const store: SessionStore={list:()=>real.list(),get:id=>real.get(id),delete:id=>real.delete(id),archive:(id,at)=>real.archive(id,at),restore:id=>real.restore(id),listArchived:()=>real.listArchived(),upsert:row=>{if(row.turns?.at(-1)?.status==="complete")throw new Error("Final write refused");real.upsert(row);}};
  const manager=new CodingSessionManager({store,agentRunner:async()=>[{kind:"token",text:"Observed"},{kind:"done",finishReason:"done"}]});
  const {sessionId}=manager.start({modelId:"gemma4:e4b",workspacePath:f.workspace});
  await expect(manager.sendMessage(sessionId,"Run",{}, {onEvent:frame=>frames.push(frame.event)})).rejects.toThrow(/saved|storage/i);
  expect(frames.filter(frame=>frame.kind==="done")).toEqual([{kind:"done",finishReason:"error"}]);
  expect(new CodingSessionManager({store:new JsonFileSessionStore(f.file)}).resume(sessionId).turns[0]?.status).toBe("interrupted");
 });
 it("rejects a stale session-file owner without overwriting disk or its cache", () => {
  const f=fixture(), first=new JsonFileSessionStore(f.file), stale=new JsonFileSessionStore(f.file);
  first.upsert(session("a")); const before=readFileSync(f.file,"utf8");
  expect(()=>stale.upsert(session("b"))).toThrow(/changed outside this owner/);
  expect(readFileSync(f.file,"utf8")).toBe(before); expect(stale.get("b")).toBeUndefined();
 });
 it("refuses a competing or interrupted write lock without touching saved data", () => {
  const f=fixture(), store=new JsonFileSessionStore(f.file);store.upsert(session());
  const before=readFileSync(f.file,"utf8");writeFileSync(f.file+".write-lock","other owner");
  expect(()=>store.upsert({...session(),title:"Blocked"})).toThrow(/busy or a previous write was interrupted/);
  expect(readFileSync(f.file,"utf8")).toBe(before);expect(store.get("a")?.title).toBe("Saved");
 });
 it("retains the previous file and cache on an actual exclusive-write failure", () => {
  const f=fixture(), store=new JsonFileSessionStore(f.file); store.upsert(session());
  const before=readFileSync(f.file,"utf8"); writeFileSync(f.file+"."+process.pid+".tmp","reserved");
  expect(()=>store.upsert({...session(),title:"Uncommitted"})).toThrow();
  expect(readFileSync(f.file,"utf8")).toBe(before); expect(store.get("a")?.title).toBe("Saved");
 });
 it.each([1,2,3,4,5])("loads legacy text-only schema %s without fabricating calls", version => {
  const f=fixture();writeFileSync(f.file,JSON.stringify({version,sessions:[{...session(),messages:["hello"],turns:[{prompt:"hello",assistantText:"answer"}]}]}));
  const manager=new CodingSessionManager({store:new JsonFileSessionStore(f.file)});
  expect(manager.resume("a").turns[0]?.toolHistory).toBeUndefined();
 });
 it("refuses corrupt or unsupported session files and preserves their bytes", () => {
  const f=fixture();for(const raw of ["{broken",JSON.stringify({version:999,sessions:[]})]) {
   writeFileSync(f.file,raw);expect(()=>new JsonFileSessionStore(f.file)).toThrow(/Existing data was retained/);expect(readFileSync(f.file,"utf8")).toBe(raw);
  }
 });
});
