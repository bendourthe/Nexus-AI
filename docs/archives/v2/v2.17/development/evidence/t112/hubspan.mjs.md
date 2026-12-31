# hubspan.mjs

Historical v2.17 test driver for review only. This source belongs to the retired browser debugging harness. Use the installed Studio QA runbook for current testing.

Original file at commit `1bf89bc22201e26018e17ee3b9fa1d6e65a21b0e` was `docs/releases/v2/v2.17/development/evidence/t112/hubspan.mjs`.

SHA-256 of the 1448 source bytes is `52f6a87e558af6ce331b707a441a07d85669035ce441f355e306f20851b38ee2`.

````javascript
// T112 Hub skill leg: run a Hub command and then a plain turn in one Agents session
// through the installed sidecar's real coding.session IPC, and record each
// tool call header's skill attribution (the "tool span" provenance).
// Usage: node hubspan.mjs <port> <workspacePath> <outFile> <skillPrompt> <plainPrompt>
import { writeFileSync } from "node:fs";
import { connect } from "../t118/desktop/cdp.mjs";

const [port, workspacePath, outFile, skillPrompt, plainPrompt] = process.argv.slice(2);
const cdp = await connect(Number(port));
const started = await cdp.ipc("coding.session.start", { modelId: "gemma-4-12b-it-gguf", workspacePath });
const sessionId = started.sessionId;
const turns = [];
for (const message of [skillPrompt, plainPrompt]) {
  const t0 = Date.now();
  const reply = await cdp.ipc("coding.session.sendMessage", { sessionId, message });
  const events = reply.events ?? [];
  turns.push({
    message,
    ms: Date.now() - t0,
    headers: events.filter((e) => e.kind === "toolCallHeader").map((e) => ({ name: e.name, skill: e.skill ?? null })),
    finish: events.filter((e) => e.kind === "done").map((e) => e.finishReason),
    replyChars: events.filter((e) => e.kind === "token").reduce((n, e) => n + e.text.length, 0),
  });
  process.stdout.write(JSON.stringify(turns.at(-1)) + "\n");
}
writeFileSync(outFile, JSON.stringify({ at: new Date().toISOString(), sessionId, workspacePath, turns }, null, 1));
cdp.close();
````
