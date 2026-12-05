import { afterAll, afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";import { tmpdir } from "node:os";import path from "node:path";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { ChatSessionManager } from "../sidecar/src/chat/sessionManager";
import { TranscriptConflictError } from "../../core/chat/transcript";
const scratch=mkdtempSync(path.join(tmpdir(),"nexus-compact-run-"));const stores:ChatExplorerStore[]=[];let next=0;
function setup(){const file=path.join(scratch,String(next++)+".sqlite"),store=new ChatExplorerStore(file);stores.push(store);const chat=store.createChat({folderId:null,title:"Compaction runtime",modelId:"gemma4:e4b"});store.appendMessage({chatId:chat.id,id:"original",role:"user",content:"Exact original question",createdAt:1});return {store,chat,file};}
afterEach(()=>{for(const store of stores.splice(0))try{store.close();}catch{/* Restart fixture. */}});afterAll(()=>{if(path.dirname(scratch)!==path.resolve(tmpdir())||!path.basename(scratch).startsWith("nexus-compact-run-"))throw Error("Unexpected fixture path");rmSync(scratch,{recursive:true,force:true});});
describe("committed compaction and the next provider request",()=>{
 it.each([true,false])("rebuilds durable history after replacement and undo with userMessageId=%s",async owned=>{
  const {store,chat}=setup(),before=store.readTranscript(chat.id),seen:string[][]=[];
  const manager=new ChatSessionManager({transcripts:store,runner:async input=>{seen.push(input.messages.map(message=>message.content));return [{kind:"token",text:"Observed reply"},{kind:"done",finishReason:"stop"}];}});
  const session=manager.start({chatId:chat.id,modelId:"gemma4:e4b",history:[{role:"user",content:"Stale client history"}]});
  const compacted=store.replaceTranscript(before.owner,[{chatId:chat.id,id:"summary",role:"assistant",content:"Committed compact summary",createdAt:1}]);
  if(compacted.state!=="committed"||!compacted.snapshotId)throw Error("Expected snapshot");manager.acceptTranscript(compacted.transcript);
  // A probe request need not persist a user row to prove the live durable read.
  await manager.sendMessage(session.sessionId,"Immediate next request");expect(seen[0]).toEqual([expect.any(String),"Committed compact summary","Immediate next request"]);
  const undone=store.undoTranscript(compacted.transcript.owner,compacted.snapshotId);expect(undone.state).toBe("committed");manager.acceptTranscript(undone.transcript);
  if(owned)store.appendMessage({chatId:chat.id,id:"next",role:"user",content:"After durable undo",createdAt:2});
  await manager.sendMessage(session.sessionId,"After durable undo",undefined,undefined,owned?{userMessageId:"next"}:{});
  expect(seen[1]).toEqual([expect.any(String),"Exact original question","After durable undo"]);expect(seen.flat()).not.toContain("Stale client history");
 });
 it("retires a streaming run on committed replacement and refuses its late save",async()=>{
  const {store,chat}=setup();let entered!:()=>void,release!:()=>void;const ready=new Promise<void>(resolve=>{entered=resolve;}),barrier=new Promise<void>(resolve=>{release=resolve;});
  const manager=new ChatSessionManager({transcripts:store,runner:async input=>{entered();await barrier;input.onEvent?.({kind:"token",text:"Late reply"});return [{kind:"done",finishReason:"stop"}];}});
  const session=manager.start({chatId:chat.id,modelId:"gemma4:e4b"}),old=store.readTranscript(chat.id).owner;
  const running=manager.sendMessage(session.sessionId,"Exact original question",undefined,undefined,{userMessageId:"original"});await ready;
  const changed=store.replaceTranscript(old,[{chatId:chat.id,id:"summary",role:"assistant",content:"Protected committed replacement"}]);if(changed.state!=="committed")throw Error("Expected commit");manager.acceptTranscript(changed.transcript);
  const events=await running;expect(events.at(-1)).toMatchObject({kind:"done",finishReason:expect.stringMatching(/transcript changed/)});release();await new Promise(resolve=>setTimeout(resolve,0));expect(events.filter(event=>event.kind==="token")).toEqual([]);
  expect(()=>store.appendMessage({chatId:chat.id,id:"late",role:"assistant",content:"Late reply",expectedOwner:old})).toThrow(TranscriptConflictError);expect(store.readTranscript(chat.id)).toEqual(changed.transcript);expect(manager.peekTranscriptOwner(session.sessionId)).toEqual(changed.transcript.owner);
 });
 it("uses the exact restarted committed transcript instead of supplied session history",async()=>{
  const {store,chat,file}=setup(),compacted=store.replaceTranscript(store.readTranscript(chat.id).owner,[{chatId:chat.id,id:"summary",role:"assistant",content:"Restarted committed transcript",createdAt:1}]);store.close();const reopened=new ChatExplorerStore(file);stores.push(reopened);let seen:string[]=[];
  const manager=new ChatSessionManager({transcripts:reopened,runner:async input=>{seen=input.messages.map(message=>message.content);return [{kind:"done",finishReason:"stop"}];}}),session=manager.start({chatId:chat.id,modelId:"gemma4:e4b",history:[{role:"user",content:"Stale pre-restart history"}]});
  await manager.sendMessage(session.sessionId,"After restart");expect(seen).toEqual([expect.any(String),"Restarted committed transcript","After restart"]);expect(reopened.readTranscript(chat.id)).toEqual(compacted.transcript);
 });
});
