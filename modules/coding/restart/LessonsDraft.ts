import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { lstat, mkdir, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { scanTranscript } from "../../../core/lifecycle/SessionReflectionHook.js";
import { redactSecrets } from "../../../core/observability/redactSecrets.js";
import { nexusHome } from "../../../core/storage/paths.js";
import { InboundClassifier } from "../security/InboundClassifier.js";

export interface RestartSessionInput {
  sessionId: string;
  userTurns: string[];
  assistantTurns: string[];
  toolEvents: { name: string; ok: boolean }[];
  filesWritten: string[];
  terminalCommandsRan: boolean;
  activityIncomplete?: boolean;
  haltGuard?: string;
}
type Summarize = (text: string) => Promise<string>;
type Screened = { text: string; removed: string[] };
function validate(id: string): void {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) throw new Error("Invalid session id");
}
function bounded(text: string): string {
  return redactSecrets(text).match(/(?:\s*\S+){1,400}/)?.[0].trim() ?? "";
}
export async function screenLessons(text: string): Promise<Screened> {
  const classifier = new InboundClassifier();
  const kept: string[] = [], removed: string[] = [];
  // The parent marker starts a block with no closing delimiter. A pasted
  // or model-generated seed must not carry a second generation of lessons.
  let inherited = false;
  for (const line of redactSecrets(text).split(/\r?\n/)) {
    if (/\[LESSONS from session/i.test(line)) inherited = true;
    if (inherited) { removed.push(line); continue; }
    ((await classifier.screen(line)).flagged ? removed : kept).push(line);
  }
  if ((await classifier.screen(kept.join(" "))).flagged) removed.push(...kept.splice(0));
  return { text: bounded(kept.join("\n")), removed };
}
export async function draftLessons(input: RestartSessionInput, summarize?: Summarize): Promise<Screened> {
  validate(input.sessionId);
  const fresh = (turn: string): boolean => !/\[LESSONS from session/i.test(turn);
  const users = input.userTurns.filter(fresh);
  const assistant = input.assistantTurns.filter(fresh);
  const findings = scanTranscript([...users,...assistant].join("\n\n"));
  const tools = input.toolEvents.slice(-20).map(t => t.name + (t.ok ? " succeeded" : " failed"));
  const draft = await screenLessons([
    "## Goal", users[0]?.slice(0,300) || "no recorded steps",
    "## What was tried", tools.join(", ") || assistant.at(-1)?.slice(0,300) || "no recorded steps",
    "## Why it failed", input.haltGuard || "Cause not recorded",
    "## Constraints learned", findings.map(f => f.description).slice(0,3).join(", ") || "No constraints recorded",
    "## Next approach", "Review the last failure and try a different approach.",
  ].join("\n"));
  if (!summarize || !users.length) return draft;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([summarize(draft.text), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("Timed out")), 30000);
    })]);
    const screened = await screenLessons(result);
    if (!["Goal","What was tried","Why it failed","Constraints learned","Next approach"].every(h => screened.text.includes("## "+h))) throw new Error("Incomplete summary");
    return { text: screened.text, removed: draft.removed.concat(screened.removed) };
  } catch {
    return { ...draft, text: bounded("Automatic summary unavailable. Using recorded steps.\n" + draft.text) };
  } finally { clearTimeout(timer); }
}

export function seedFromLessons(sessionId: string, text: string): { parentSessionId: string; firstUserMessage: string } {
  validate(sessionId);
  if (!text.trim()) throw new Error("Confirm a nonempty lesson first.");
  return { parentSessionId: sessionId, firstUserMessage: "[LESSONS from session " + sessionId + ", reviewed by the user]\n" + bounded(text) };
}

export async function writeLessons(sessionId: string, text: string): Promise<string> {
  validate(sessionId);
  const dir = join(nexusHome(), "lessons");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (!(await lstat(dir)).isDirectory()) throw new Error("Invalid lessons directory");
  const path = join(dir, sessionId + ".md");
  const tmp = join(dir, randomUUID() + ".tmp");
  await writeFile(tmp, "", { flag: "wx", mode: 0o600 });
  try {
    if (process.platform === "win32") {
      const run = promisify(execFile);
      const { stdout } = await run("whoami.exe", ["/user","/fo","csv","/nh"], { windowsHide: true });
      const sid = stdout.match(/S-1-[0-9-]+/)?.[0];
      if (!sid) throw new Error("Unable to establish private file ownership");
      await run("icacls.exe", [tmp, "/inheritance:r", "/grant:r", "*" + sid + ":F"], { windowsHide: true });
    }
    await writeFile(tmp, bounded(text));
    await rename(tmp,path);
  } finally { await rm(tmp, { force: true }); }
  const files = (await readdir(dir)).filter(name => /^[A-Za-z0-9_-]{8,64}\.md$/.test(name));
  const dated = await Promise.all(files.map(async name => ({ name, time: (await lstat(join(dir,name))).mtimeMs })));
  for (const file of dated.sort((a,b) => b.time-a.time).slice(50)) await rm(join(dir,file.name), { force:true });
  return path;
}

export type RestartRequest = { sessionId: string; key?: string; text?: string };
export type RestartResult = { sessionId: string; key?: string; text?: string; removed?: string[]; files?: string[]; terminal?: boolean; activityIncomplete?: boolean; created?: string; offer?: boolean; error?: string };
export class RestartService {
  private drafts = new Map<string, Promise<RestartResult>>();
  private confirmations = new Map<string, Promise<RestartResult>>();
  invalidate(id: string): void { this.drafts.delete(id); }
  async handle(req: RestartRequest, current: () => RestartSessionInput, create: (seed: ReturnType<typeof seedFromLessons>) => string, summarize?: Summarize): Promise<RestartResult> {
    const { sessionId, key, text } = req;
    validate(sessionId);
    if (key && this.confirmations.has(sessionId+":"+key)) return this.confirmations.get(sessionId+":"+key)!;
    const input = current();
    if (input.sessionId !== sessionId) throw new Error("Unknown session");
    const pending = this.drafts.get(sessionId);
    if (!key) {
      if (pending) return pending;
      const draft = draftLessons(input, summarize).then(result => ({
        ...result, sessionId, key: randomUUID(), files: input.filesWritten, terminal: input.terminalCommandsRan,
        activityIncomplete: input.activityIncomplete,
      }));
      this.drafts.set(sessionId,draft);
      return draft;
    }
    if (!pending || typeof text !== "string" || !text.trim() || text.length > 32000) throw new Error("Review lessons first.");
    const confirm = async (): Promise<RestartResult> => {
      const draft = await pending;
      if (draft.key !== key) throw new Error("Stale restart");
      const screened = await screenLessons(text);
      const check = (): void => {
        if (this.drafts.get(sessionId) !== pending || current().sessionId !== sessionId) throw new Error("Session changed. Request a new draft.");
      };
      check();
      if (screened.removed.length || screened.text !== text.trim()) {
        this.invalidate(sessionId);
        const revised = { ...draft, ...screened, key: randomUUID() };
        this.drafts.set(sessionId,Promise.resolve(revised));
        return revised;
      }
      const path = await writeLessons(sessionId,screened.text);
      try {
        check();
        const created = create(seedFromLessons(sessionId,screened.text));
        this.invalidate(sessionId);
        return { sessionId, created };
      } catch { throw new Error("Restart failed. Lessons saved at " + path); }
    };
    const result = confirm().catch(error => { this.confirmations.delete(sessionId+":"+key); throw error; });
    this.confirmations.set(sessionId+":"+key,result);
    return result;
  }
}
