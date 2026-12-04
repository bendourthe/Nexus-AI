import { useEffect, useRef, useState } from "react";
import { Button, TextField } from "../../../components/ui";
import { ipc } from "../../../lib/ipc";
import { SettingsGetResponse, SettingsSetResponse } from "../../../../sidecar/src/protocol";
import { MEMORY_COMPRESSION_KEY } from "../../../../../core/memory/maintenance";

export function MemoryCompressionPanel({onCompress}:{onCompress:(path:string)=>Promise<void>}):JSX.Element {
 const [enabled,setEnabled]=useState(false),[ready,setReady]=useState(false),[path,setPath]=useState(""),[busy,setBusy]=useState(false),[error,setError]=useState<string|null>(null);
 const alive=useRef(true),writing=useRef(false);
 useEffect(()=>{
  alive.current=true;let retired=false;
  void ipc.call("settings.get",{key:MEMORY_COMPRESSION_KEY}).then(reply=>{
   if(retired||!alive.current)return;
   if(!reply.ok){setError("File compression settings are unavailable: "+reply.message);return;}
   try{const read=SettingsGetResponse.parse(reply.value);if(read.exists&&typeof read.value!=="boolean")throw new Error("Stored compression setting is invalid");setEnabled(read.value===true);setReady(true);}
   catch(cause){setError(cause instanceof Error?cause.message:"Invalid compression setting");}
  });
  return ()=>{retired=true;alive.current=false;};
 },[]);
 const toggle=async(value:boolean)=>{
  if(writing.current)return;writing.current=true;setBusy(true);setError(null);
  try{
   const reply=await ipc.call("settings.get",{key:MEMORY_COMPRESSION_KEY});if(!reply.ok)throw new Error(reply.message);
   const prior=SettingsGetResponse.parse(reply.value);
   const saved=await ipc.call("settings.set",{key:MEMORY_COMPRESSION_KEY,value,expectedRevision:prior.revision});if(!saved.ok)throw new Error(saved.message);
   const parsed=SettingsSetResponse.parse(saved.value);if(parsed.state==="conflict")throw new Error(parsed.message);
   if(parsed.value!==value)throw new Error("Compression setting was not saved");
   if(alive.current)setEnabled(value);
  }catch(cause){if(alive.current)setError(cause instanceof Error?cause.message:"Compression setting did not change");}
  finally{writing.current=false;if(alive.current)setBusy(false);}
 };
 const submit=async()=>{if(busy||!enabled||!path.trim())return;setBusy(true);setError(null);try{await onCompress(path.trim());}catch(cause){if(alive.current)setError(cause instanceof Error?cause.message:"File compression failed");}finally{if(alive.current)setBusy(false);}};
 return <section aria-label="File memory" data-testid="memory-compression" style={{marginBottom:"var(--space-3)"}}>
  <h3>File memory</h3>
  <label><input type="checkbox" checked={enabled} disabled={!ready||busy} onChange={event=>void toggle(event.target.checked)}/> Compress files into memory</label>
  <p style={{color:"var(--fg-muted)"}}>Off by default. Uses the selected owned local model to summarize a workspace file and store searchable source chunks.</p>
  <label>File path in this workspace<TextField label="File path in this workspace" value={path} disabled={busy} onChange={setPath}/></label>
  <Button type="button" disabled={!ready||!enabled||busy||!path.trim()} onClick={()=>void submit()}>Compress file</Button>
  {error?<p role="alert">{error}</p>:null}
 </section>;
}
