import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatExplorerStore } from "../../modules/chat/storage/ChatExplorerStore";
import { ChatPage } from "../src/modules/chat/ChatPage";
import { InMemoryChatExplorerClient } from "../src/modules/chat/chatExplorerClient";
import { createExplorerAdapter, createIpcChatExplorerClient } from "../src/modules/chat/ipcChatExplorerClient";
import { setInvokeOverride, clearInvokeOverride } from "../src/lib/ipc";
import { INSTALLED_CHAT_MODELS } from "./installedChatModels";

const scratch = mkdtempSync(path.join(tmpdir(), "nexus-chat-compact-"));
const stores: ChatExplorerStore[] = [];
let next = 0;
function setup() {
  const file = path.join(scratch, String(next++) + ".sqlite"), store = new ChatExplorerStore(file); stores.push(store);
  const chat = store.createChat({folderId:null,title:"Durable compaction",modelId:"gemma4:e4b"});
  for(let i=0;i<14;i++)store.appendMessage({chatId:chat.id,id:"message-"+i,role:i%2?"assistant":"user",content:"Turn "+i+" "+("ordinary saved content ".repeat(80)),createdAt:i+1});
  const client = Object.assign(new InMemoryChatExplorerClient(), {
    listTree:()=>store.listTree(),getChat:(id:string)=>store.getChat(id),
    listMessages:(id:string,limit?:number)=>store.listMessages(id,limit),
    appendMessage:store.appendMessage.bind(store),readTranscript:vi.fn(store.readTranscript.bind(store)),
    replaceTranscript:vi.fn(store.replaceTranscript.bind(store)),undoTranscript:vi.fn(store.undoTranscript.bind(store)),
  });
  const modelsClient={...INSTALLED_CHAT_MODELS,list:async()=> (await INSTALLED_CHAT_MODELS.list()).map(model=>({...model,contextWindow:2048}))};
  return {file,store,chat,client,modelsClient};
}
async function open(chatId:string) {const user=userEvent.setup();await user.click(await screen.findByTestId("tree-row-chat-"+chatId));await screen.findByText(/^Turn 13 /);return user;}
async function compact(user:ReturnType<typeof userEvent.setup>) {await user.click(await screen.findByRole("button",{name:"Compact thread"}));await user.click(screen.getByRole("button",{name:"Compact thread"}));}
afterEach(()=>{cleanup();clearInvokeOverride();for(const store of stores.splice(0)){try{store.close();}catch{/* Closed for restart. */}}});
afterAll(()=>{if(path.dirname(scratch)!==path.resolve(tmpdir())||!path.basename(scratch).startsWith("nexus-chat-compact-"))throw Error("Unexpected compaction fixture directory");rmSync(scratch,{recursive:true,force:true});});

describe("production Chat compaction with canonical SQLite",()=>{
 it("commits visible rows and a snapshot, remounts with undo, and restores exact original rows after database reopen",async()=>{
  const {file,store,chat,client,modelsClient}=setup(),before=store.readTranscript(chat.id);
  const first=render(<ChatPage client={client} modelsClient={modelsClient}/>),user=await open(chat.id);
  await compact(user);await screen.findByText("Compacted 4 earlier turns.");
  const committed=store.readTranscript(chat.id);expect(committed.messages).toHaveLength(11);expect(committed.messages.slice(1)).toEqual(before.messages.slice(4));expect(committed.undoSnapshotId).toBeTruthy();
  first.unmount();store.close();
  const reopened=new ChatExplorerStore(file);stores.push(reopened);
  const resumed=Object.assign(client,{listTree:()=>reopened.listTree(),getChat:(id:string)=>reopened.getChat(id),readTranscript:vi.fn(reopened.readTranscript.bind(reopened)),replaceTranscript:vi.fn(reopened.replaceTranscript.bind(reopened)),undoTranscript:vi.fn(reopened.undoTranscript.bind(reopened))});
  render(<ChatPage client={resumed} modelsClient={modelsClient}/>);await user.click(await screen.findByTestId("tree-row-chat-"+chat.id));await screen.findByText("Compacted 4 earlier turns.");
  await user.click(await screen.findByRole("button",{name:"Undo compaction"}));await screen.findByText(/^Turn 0 /);
  const undone=reopened.readTranscript(chat.id);expect(undone.messages).toEqual(before.messages);expect(undone.owner.continuationId).toBe(before.owner.continuationId);expect(undone.undoSnapshotId).toBeUndefined();
 });
 it("leaves visible and durable rows unchanged when SQLite refuses replacement",async()=>{
  const {file,store,chat,client,modelsClient}=setup(),before=store.readTranscript(chat.id),db=new Database(file);
  db.exec("CREATE TRIGGER refuse_compact BEFORE INSERT ON chat_chat_messages BEGIN SELECT RAISE(ABORT,'forced compaction refusal'); END");
  try{render(<ChatPage client={client} modelsClient={modelsClient}/>);const user=await open(chat.id);await compact(user);expect(await screen.findByTestId("chat-transcript-error")).toHaveTextContent("not applied");expect(store.readTranscript(chat.id)).toEqual(before);expect(screen.queryByText("Compacted 4 earlier turns.")).toBeNull();expect(db.prepare("SELECT COUNT(*) AS n FROM chat_transcript_snapshots").get()).toEqual({n:0});}finally{db.close();}
 });
 it("refuses a second-writer revision and never replaces newer saved rows",async()=>{
  const {store,chat,client,modelsClient}=setup();
  client.replaceTranscript.mockImplementation((owner,messages)=>{store.appendMessage({chatId:chat.id,id:"newer",role:"user",content:"Concurrent newer row",createdAt:99});return store.replaceTranscript(owner,messages);});
  render(<ChatPage client={client} modelsClient={modelsClient}/>);const user=await open(chat.id);await compact(user);expect(await screen.findByTestId("chat-transcript-error")).toHaveTextContent("changed during compaction");expect(store.readTranscript(chat.id).messages.at(-1)?.id).toBe("newer");expect(store.readTranscript(chat.id).messages).toHaveLength(15);expect(screen.queryByText("Compacted 4 earlier turns.")).toBeNull();
 });
 it("rejects stale undo after a newer append without erasing it",async()=>{
  const {store,chat,client,modelsClient}=setup();render(<ChatPage client={client} modelsClient={modelsClient}/>);const user=await open(chat.id);await compact(user);await screen.findByText("Compacted 4 earlier turns.");
  store.appendMessage({chatId:chat.id,id:"newer",role:"user",content:"Newer protected content",createdAt:99});
  await user.click(screen.getByRole("button",{name:"Undo compaction"}));expect(await screen.findByTestId("chat-transcript-error")).toHaveTextContent("differs from saved history");expect(store.readTranscript(chat.id).messages.at(-1)?.id).toBe("newer");expect(client.undoTranscript).not.toHaveBeenCalled();
 });
 it("blocks sends and repeated compact while replacement is pending",async()=>{
  const {store,chat,client,modelsClient}=setup();let release!:()=>void;const barrier=new Promise<void>(resolve=>{release=resolve;});
  const replace=async(owner:Parameters<ChatExplorerStore["replaceTranscript"]>[0],messages:Parameters<ChatExplorerStore["replaceTranscript"]>[1])=>{await barrier;return store.replaceTranscript(owner,messages);};
  const delayed=Object.assign(client,{replaceTranscript:vi.fn(replace)}),send=vi.fn(async(input:{sessionId:string})=>({sessionId:input.sessionId,events:[] }));
  render(<ChatPage client={delayed} modelsClient={modelsClient} chatSession={{start:async()=>({sessionId:"session",modelId:"gemma4:e4b",createdAt:"now"}),sendMessage:send}}/>);const user=await open(chat.id);await compact(user);await waitFor(()=>expect(delayed.replaceTranscript).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("button",{name:/Compact thread, unavailable/})).toBeDisabled();
  fireEvent.change(screen.getByTestId("media-composer-textarea"),{target:{value:"Must wait"}});fireEvent.keyDown(screen.getByTestId("media-composer-textarea"),{key:"Enter",code:"Enter"});
  expect(await screen.findByTestId("chat-transcript-error")).toHaveTextContent("Wait for the transcript");expect(send).not.toHaveBeenCalled();release();await screen.findByText("Compacted 4 earlier turns.");expect(delayed.replaceTranscript).toHaveBeenCalledTimes(1);
 });
 it("refuses dropping an existing branch anchor without altering either continuation",async()=>{
  const {store,chat,client,modelsClient}=setup();const child=store.forkFromMessage(chat.id,"message-0"),before=store.readTranscript(chat.id),childBefore=store.readTranscript(child.id);
  render(<ChatPage client={client} modelsClient={modelsClient}/>);const user=await open(chat.id);await compact(user);expect(await screen.findByTestId("chat-transcript-error")).toHaveTextContent("branch-point");expect(store.readTranscript(chat.id)).toEqual(before);expect(store.readTranscript(child.id)).toEqual(childBefore);
 });
 it("passes revision-owned read, replacement and undo through the production IPC adapter",async()=>{
  const {store,chat}=setup(),calls:string[]=[];
  setInvokeOverride(async(_command,args)=>{calls.push(String(args?.method));const params=args?.params as Record<string,unknown>;switch(args?.method){case "chat.transcript.read":return store.readTranscript(String(params.chatId));case "chat.transcript.replace":return store.replaceTranscript(params.owner as Parameters<ChatExplorerStore["replaceTranscript"]>[0],params.messages as Parameters<ChatExplorerStore["replaceTranscript"]>[1]);case "chat.transcript.undo":return store.undoTranscript(params.owner as Parameters<ChatExplorerStore["undoTranscript"]>[0],String(params.snapshotId));default:throw Error("Unexpected method");}});
  const client=createExplorerAdapter(createIpcChatExplorerClient()),before=await client.readTranscript!(chat.id);const result=await client.replaceTranscript!(before.owner,[]);expect(result.state).toBe("committed");if(result.state!=="committed"||!result.snapshotId)throw Error("Expected snapshot");const undo=await client.undoTranscript!(result.transcript.owner,result.snapshotId);expect(undo.transcript.messages).toEqual(before.messages);expect(calls).toEqual(["chat.transcript.read","chat.transcript.replace","chat.transcript.undo"]);
 });
});
