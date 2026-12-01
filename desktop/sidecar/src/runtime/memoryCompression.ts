import { FileCompressor, readCompressionFile } from "../../../../core/memory/FileCompressor.js";
import { handleMemoryCompress, type SlashCommandRender } from "../../../../core/memory/MemorySlashCommands.js";
import { MEMORY_COMPRESSION_KEY } from "../../../../core/memory/maintenance.js";
import type { VersionedSettingsStorePort } from "../../../../core/coding/SettingsBridge.js";
import type { MemorySubsystem } from "../../../../modules/coding/storage/MemorySubsystem.js";
import { resolveInsideWorkspaceRoots } from "../../../../modules/coding/runtime/headlessTools.js";
import { screenHeadlessCall } from "../../../../modules/coding/runtime/headlessGuards.js";
import { permissionsDenyRefusal } from "../../../../modules/coding/guardrails/permissionsDenyGate.js";
import { scan as scanForInjection } from "../../../../modules/coding/guardrails/PromptInjectionScanner.js";
import { redactSecrets } from "../../../../core/observability/redactSecrets.js";
import type { AgentRunnerInput } from "../coding/headlessAgentRunner.js";
import { createOwnedMemoryAdjudicator } from "./memoryAdjudicator.js";
import type { OllamaChatLike } from "../../../../core/memory/ContradictionResolver.js";

export function createMemoryCompressionRuntime(options: {
 memory:()=>MemorySubsystem;settings:()=>VersionedSettingsStorePort;
 model?:(input:AgentRunnerInput,enabled:()=>boolean)=>Promise<OllamaChatLike>;
}):(input:AgentRunnerInput)=>Promise<SlashCommandRender> {
 return async input=>{
  const enabled=():boolean=>{
   const value=options.settings().get(MEMORY_COMPRESSION_KEY);
   if(value!==undefined&&typeof value!=="boolean")throw new Error("Stored compression setting is invalid; choose a boolean value in Settings");
   return value===true;
  };
  try {
   if(!/^\/memory-compress(?:\s+\S)/.test(input.message)||!enabled())return handleMemoryCompress(input.message,{sessionId:input.sessionId,compressor:null,enabled:enabled(),signal:input.signal});
   const primary=input.workspaceScope?.primaryRoot??input.workspacePath;
   if(!primary)throw new Error("Compression requires a verified session workspace");
   const roots=input.workspaceScope?.workspaceRoots??[primary];
   const source=input.message.replace(/^\/memory-compress\s*/,"").trim();
   const selected=(source.startsWith('"')&&source.endsWith('"'))||(source.startsWith("'")&&source.endsWith("'"))?source.slice(1,-1):source;
   const sourcePath=resolveInsideWorkspaceRoots(primary,roots,selected);
   const args={path:sourcePath};
   const denied=await permissionsDenyRefusal("read_file",args,roots);
   if(denied)throw new Error(denied);
   const guard=await screenHeadlessCall("read_file",args,{signal:input.signal,confirm:input.confirm});
   if(!guard.allowed)throw new Error(guard.reason??"Compression read was refused");
   const memory=options.memory();
   if(!memory.memoryStore||!memory.semanticSearch)throw new Error(memory.failureReason??"The persistent compressor is unavailable");
   const scopeId=input.workspaceScope?.workspaceId??null;
   const writer=memory.memoryStore.compression.writer(scopeId,{signal:input.signal,enabled});
   let model:Promise<OllamaChatLike>|undefined;
   const compressor=new FileCompressor({embedder:memory.semanticSearch.maintenanceEmbedder,writer,
    ollama:{model:input.model.id,async chat(prompt){
     model??=options.model?options.model(input,enabled):createOwnedMemoryAdjudicator({modelId:input.model.id,purpose:"compression",signal:input.signal,enabled});
     return (await model).chat(prompt);
    }},options:{enabled:true,isEnabled:enabled,scopeId,readFile:async(path,signal)=>{
     const canonical=resolveInsideWorkspaceRoots(primary,roots,path);
     if(canonical!==sourcePath)throw new Error("Compression source identity changed");
     const freshDeny=await permissionsDenyRefusal("read_file",{path:canonical},roots);
     if(freshDeny)throw new Error(freshDeny);
     const freshGuard=await screenHeadlessCall("read_file",{path:canonical},{signal,confirm:input.confirm});
     if(!freshGuard.allowed)throw new Error(freshGuard.reason??"Compression read was refused");
     const text=await readCompressionFile(canonical,undefined,signal);
     if(!scanForInjection(text).ok)throw new Error("Compression source was refused by the canonical memory injection screen");
     return text;
    }}});
   return handleMemoryCompress("/memory-compress "+sourcePath,{sessionId:input.sessionId,compressor,enabled:enabled(),signal:input.signal});
  }catch(error){return {ok:false,status:"/memory-compress: unavailable: "+redactSecrets(error instanceof Error?error.message:String(error)),payload:{kind:input.signal?.aborted?"cancelled":"unavailable"}};}
 };
}
