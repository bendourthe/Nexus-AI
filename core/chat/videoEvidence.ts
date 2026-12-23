/**
 * Sample still frames from a chat video attachment via ffmpeg.
 * Bytes stay on this host; the caller receives JPEG data URLs.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";

import { executeMediaCommand, type FfmpegContext } from "../video/WorkflowMetadata.js";

import type { AudioSegment } from "../audio/AudioRuntimeClient.js";
import type { TimedFrame } from "./videoEvidenceText.js";
export { formatVideoEvidence } from "./videoEvidenceText.js";

function decodeDataUrl(dataUrl: string): { bytes: Buffer; ext: string } | null {
  const match = /^data:([^;]+);base64,(.+)$/i.exec(dataUrl.trim());
  if (!match || !match[1] || !match[2]) return null;
  const mime = match[1].toLowerCase();
  const ext = mime.includes("webm")
    ? "webm"
    : mime.includes("mp4")
      ? "mp4"
      : mime.includes("quicktime")
        ? "mov"
        : "bin";
  try {
    if (!/^[a-z0-9+/]+={0,2}$/i.test(match[2]) || match[2].length % 4 === 1) return null;
    return { bytes: Buffer.from(match[2], "base64"), ext };
  } catch {
    return null;
  }
}

// Cues refer to the first word of the phrase, including across segment boundaries.
const cues = /^(?:this|here|there|it breaks|it fails|see this|watch|error|wrong|doesn't work|scratch that)\b/i;
export function selectVideoTimes(durationMs: number, scenes: number[], transcript: AudioSegment[], maxFrames: number) {
  const selected: Omit<TimedFrame,"dataUrl">[] = [];
  const add = (tMs: number, reason: TimedFrame["reason"]) => {
    if (selected.length < maxFrames && Number.isFinite(tMs) && tMs >= 0 && tMs < durationMs &&
        selected.every(f => Math.abs(f.tMs - tMs) >= 2000)) selected.push({ tMs, reason });
  };
  const words = transcript.flatMap(s => s.words);
  for (let i = 0; i < words.length && selected.length < Math.floor(maxFrames / 2); i++) {
    const phrase = words.slice(i,i+2).map(w => w.word.trim().replace(/\u2019/g,"'").replace(/^[^\w]+|[^\w]+$/g,"")).join(" ");
    if (cues.test(phrase)) add(words[i]!.startMs, "cue");
  }
  for (const t of scenes) add(t,"scene");
  const remaining = maxFrames - selected.length;
  for (let i = 0; i < remaining; i++) add(Math.round((i + 0.5) * durationMs / remaining), "spread");
  // Fill holes left by a cue or a scene near a spread position.
  for (let i = 0; i < durationMs && selected.length < maxFrames; i += 2000) add(i,"spread");
  return selected.sort((a,b) => a.tMs - b.tMs);
}

export interface EvidenceOptions {
  maxFrames?: number;
  transcribe?: (audioBase64: string) => Promise<{ segments?: AudioSegment[] }>;
}

export async function videoEvidence(dataUrl: string, ctx: FfmpegContext, opts: EvidenceOptions = {}) {
  const frames: TimedFrame[] = [];
  const notices: string[] = [];
  let transcript: AudioSegment[] = [];
  const result = () => ({ frames, transcript, notices });
  const decoded = decodeDataUrl(dataUrl);
  const invalid = "Video was not sent: the clip is not a usable data URL.";
  if (!decoded || !decoded.bytes.length || decoded.ext === "bin") { notices.push(invalid); return result(); }
  const root = await mkdtemp(path.join(os.tmpdir(),"nexus-vf-"));
  const input = path.join(root,"clip." + decoded.ext);
  // Restrict untrusted attachments to local container formats. No playlists or network inputs.
  const limits = ["-protocol_whitelist","file","-format_whitelist","mov,matroska,webm"];
  try {
    await writeFile(input,decoded.bytes);
    const probe = await executeMediaCommand(ctx,"ffprobe",["-v","error",...limits,"-show_entries","format=duration","-of","csv=p=0",input]);
    const seconds = Math.min(600, Number(probe.stdout.trim()));
    if (probe.code !== 0 || !Number.isFinite(seconds) || seconds <= 0) { notices.push(invalid); return result(); }
    const source = [...limits,"-i",input,"-t",String(seconds)];
    const scenes: number[] = [];
    try {
      const scan = await executeMediaCommand(ctx,"ffmpeg",["-nostats","-loglevel","info",...source,"-an","-vf","select='gt(scene,0.3)',showinfo","-f","null","-"],
        { timeoutMs: Math.ceil(Math.min(600000,Math.max(30000,seconds*2000))) });
      if (scan.code !== 0) throw new Error();
      for (const match of scan.stderr.matchAll(/\bpts_time:\s*([\d.]+)/g)) scenes.push(Math.round(Number(match[1])*1000));
    } catch { notices.push("Scene scan unavailable. Using evenly spaced frames."); }
    if (opts.transcribe) {
      const audio = path.join(root,"speech.wav");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        const extracted = await executeMediaCommand(ctx,"ffmpeg",["-v","error",...source,"-vn","-ac","1","-ar","16000",audio]);
        if (extracted.code !== 0) throw new Error();
        const reply = await Promise.race([
          opts.transcribe((await readFile(audio)).toString("base64")),
          new Promise<never>((_,reject) => { timer = setTimeout(() => reject(new Error()),120000); }),
        ]);
        if (!reply.segments) notices.push("No cue timing from this speech runtime.");
        transcript = (reply.segments ?? []).filter(s => Number.isFinite(s.startMs) && s.startMs >= 0 && s.startMs < seconds*1000 && typeof s.text === "string" && Array.isArray(s.words));
      } catch { transcript = []; }
      finally { clearTimeout(timer); }
    }
    if (!transcript.length) notices.push("Video has no transcript.");
    else if (!transcript.some(s => s.words.length)) notices.push("No cue timing from this speech runtime.");
    const times = selectVideoTimes(seconds*1000,scenes,transcript,Math.min(24,Math.max(1,opts.maxFrames ?? 8)));
    for (const time of times) {
      const file = path.join(root,"frame_"+time.tMs+".jpg");
      const frame = await executeMediaCommand(ctx,"ffmpeg",["-v","error","-ss",String(time.tMs/1000),...limits,"-i",input,"-frames:v","1","-vf","scale='min(1280,iw)':-2",file]);
      if (frame.code !== 0) continue;
      const bytes = await readFile(file).catch(() => null);
      if (bytes?.length) frames.push({ ...time, dataUrl:"data:image/jpeg;base64,"+bytes.toString("base64") });
    }
    if (!frames.length) notices.push(invalid);
    return result();
  } catch {
    notices.push("Video was not sent: ffmpeg is unavailable. Attach a still image instead.");
    return result();
  } finally { await rm(root,{recursive:true,force:true}); }
}
